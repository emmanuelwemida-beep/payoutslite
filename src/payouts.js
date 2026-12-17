const config = require('./config');
const { Creator, Earning, Payout } = require('./models');
const { HttpError, conflict, notFound } = require('./errors');
const { logger } = require('./logger');

async function recordEarning({ creatorId, externalId, amount, source }) {
  const creator = await Creator.findById(creatorId);
  if (!creator) throw notFound('No such creator.');
  try {
    const earning = await Earning.create({
      creator: creator._id,
      externalId,
      amount,
      currency: config.currency,
      source,
      availableAt: new Date(Date.now() + config.holdDays * 86400000),
    });
    return { earning, created: true };
  } catch (err) {
    if (err.code !== 11000) throw err;
    const existing = await Earning.findOne({ externalId });
    if (!existing.creator.equals(creator._id) || existing.amount !== amount) {
      throw conflict('external_id_reused', `externalId "${externalId}" was already recorded with different details.`);
    }
    return { earning: existing, created: false };
  }
}

async function sum(filter) {
  const [row] = await Earning.aggregate([{ $match: filter }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
  return row?.total || 0;
}

/** pending (still in the refund window), available, in a payout, and paid out. */
async function balance(creatorId) {
  const now = new Date();
  const creator = await Creator.findById(creatorId);
  if (!creator) throw notFound('No such creator.');
  const [pending, available, inPayout, paid] = await Promise.all([
    sum({ creator: creator._id, status: 'unpaid', availableAt: { $gt: now } }),
    sum({ creator: creator._id, status: 'unpaid', availableAt: { $lte: now } }),
    sum({ creator: creator._id, status: 'in_payout' }),
    sum({ creator: creator._id, status: 'paid' }),
  ]);
  return { currency: config.currency, pending, available, inPayout, paid };
}

/** Starts a saved batch. Returns false if Trolley left it open, for example while the account is short of funds. */
async function startBatch(trolley, batchId) {
  if ((await trolley.startBatch(batchId)) === 'open') return false;
  await Payout.updateMany({ trolleyBatchId: batchId }, { $set: { batchStartedAt: new Date() } });
  return true;
}

/**
 * Checks batches that an earlier run created but couldn't confirm as started, and starts any still open.
 * Their earnings stay claimed until a webhook settles them: releasing them here could pay a creator twice.
 */
async function recheckBatches(trolley) {
  const batchIds = await Payout.distinct('trolleyBatchId', { status: 'processing', trolleyBatchId: { $ne: null }, batchStartedAt: null });
  const unconfirmed = [];
  for (const batchId of batchIds) {
    try {
      if ((await trolley.batchStatus(batchId)) !== 'open') {
        await Payout.updateMany({ trolleyBatchId: batchId }, { $set: { batchStartedAt: new Date() } });
      } else if (!(await startBatch(trolley, batchId))) {
        unconfirmed.push({ batchId, reason: 'Trolley left the batch open.' });
      }
    } catch (err) {
      logger.warn({ err, batchId }, 'Could not confirm a Trolley batch');
      unconfirmed.push({ batchId, reason: err.message });
    }
  }
  return unconfirmed;
}

/**
 * Pays every creator whose available balance is at least the minimum, in one Trolley batch.
 * Earnings are claimed one document at a time with a status condition, so two runs at once
 * can never put the same earning in two payouts.
 */
async function runPayouts(trolley, now = new Date()) {
  const unconfirmedBatches = await recheckBatches(trolley);
  const due = await Earning.distinct('creator', { status: 'unpaid', availableAt: { $lte: now } });
  const prepared = [];
  const skipped = [];

  for (const creatorId of due) {
    const creator = await Creator.findById(creatorId);
    if (!creator?.trolleyRecipientId) {
      skipped.push({ creator: String(creatorId), reason: 'no_trolley_recipient' });
      continue;
    }
    const available = await sum({ creator: creatorId, status: 'unpaid', availableAt: { $lte: now } });
    if (available < config.minimumPayout) {
      skipped.push({ creator: String(creatorId), reason: 'below_minimum', available });
      continue;
    }
    const payout = await Payout.create({ creator: creatorId, amount: 0, currency: config.currency, earnings: 0 });
    const candidates = await Earning.find({ creator: creatorId, status: 'unpaid', availableAt: { $lte: now } }).select('_id');
    let amount = 0;
    let count = 0;
    for (const { _id } of candidates) {
      const claimed = await Earning.findOneAndUpdate({ _id, status: 'unpaid' }, { $set: { status: 'in_payout', payout: payout._id } }, { returnDocument: 'after' });
      if (claimed) {
        amount += claimed.amount;
        count += 1;
      }
    }
    if (count === 0 || amount < config.minimumPayout) {
      await Earning.updateMany({ payout: payout._id, status: 'in_payout' }, { $set: { status: 'unpaid', payout: null } });
      await Payout.deleteOne({ _id: payout._id });
      skipped.push({ creator: String(creatorId), reason: 'claimed_elsewhere' });
      continue;
    }
    payout.amount = amount;
    payout.earnings = count;
    await payout.save();
    prepared.push({ payout, creator });
  }

  if (!prepared.length) return { payouts: [], skipped, unconfirmedBatches };

  let batch;
  try {
    batch = await trolley.createBatch({
      description: `Creator payouts ${now.toISOString().slice(0, 10)}`,
      payments: prepared.map(({ payout, creator }) => ({
        recipientId: creator.trolleyRecipientId,
        amount: payout.amount,
        currency: payout.currency,
        memo: `Earnings payout (${payout.earnings} items)`,
        externalId: payout.id,
      })),
    });
    for (const { payout } of prepared) {
      const payment = batch.payments.find((p) => p.externalId === payout.id);
      await Payout.updateOne({ _id: payout._id }, { $set: { trolleyBatchId: batch.batchId, trolleyPaymentId: payment?.id || null } });
    }
  } catch (err) {
    // The batch was never started, so no money moved: put every claimed earning back for the next run.
    // Payouts are closed first, so recheckBatches can't start a batch whose earnings were released.
    const ids = prepared.map(({ payout }) => payout._id);
    await Payout.updateMany({ _id: { $in: ids } }, { $set: { status: 'failed', failureReason: err.message } });
    await Earning.updateMany({ payout: { $in: ids } }, { $set: { status: 'unpaid', payout: null } });
    throw err;
  }

  // From here the batch may be paid even if Trolley's answer is an error or never arrives.
  let problem = 'Trolley left the batch open.';
  const started = await startBatch(trolley, batch.batchId).catch((err) => {
    problem = err.message;
    return false;
  });
  if (!started) {
    throw new HttpError(502, 'batch_unconfirmed', `Trolley did not confirm that batch ${batch.batchId} started: ${problem} Its earnings stay in the payout, and the next run checks it again.`);
  }

  const payouts = await Payout.find({ _id: { $in: prepared.map((p) => p.payout._id) } });
  return { payouts, skipped, unconfirmedBatches };
}

const PAID = ['processed', 'completed', 'paid'];
const FAILED = ['failed', 'returned', 'cancelled', 'canceled'];

/** Trolley says a payment changed. Paid: the earnings are done. Failed: they go back to the balance. */
async function paymentUpdated(payment) {
  const status = String(payment.status || '').toLowerCase();
  const payout = (payment.externalId && (await Payout.findById(payment.externalId).catch(() => null))) || (await Payout.findOne({ trolleyPaymentId: payment.id }));
  if (!payout) return 'unknown_payment';

  if (PAID.includes(status)) {
    const done = await Payout.findOneAndUpdate({ _id: payout._id, status: 'processing' }, { $set: { status: 'paid', paidAt: new Date() } }, { returnDocument: 'after' });
    if (done) await Earning.updateMany({ payout: payout._id, status: 'in_payout' }, { $set: { status: 'paid' } });
    return done ? 'paid' : 'already_final';
  }
  if (FAILED.includes(status)) {
    const failed = await Payout.findOneAndUpdate(
      { _id: payout._id, status: 'processing' },
      { $set: { status: 'failed', failureReason: String(payment.returnedReason || payment.failureReason || status).slice(0, 200) } },
      { returnDocument: 'after' }
    );
    if (failed) await Earning.updateMany({ payout: payout._id, status: 'in_payout' }, { $set: { status: 'unpaid', payout: null } });
    return failed ? 'failed' : 'already_final';
  }
  return 'ignored';
}

async function connectCreator(creator, trolley) {
  if (creator.trolleyRecipientId) return creator;
  const [firstName, ...rest] = creator.name.split(' ');
  const recipient = await trolley.createRecipient({ referenceId: creator.id, email: creator.email, firstName, lastName: rest.join(' ') || firstName });
  if (!recipient?.id) throw new HttpError(502, 'trolley_error', 'Trolley did not return a recipient id.');
  creator.trolleyRecipientId = recipient.id;
  await creator.save();
  return creator;
}

module.exports = { recordEarning, balance, runPayouts, paymentUpdated, connectCreator };
