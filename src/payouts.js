const config = require('./config');
const { Creator, Earning, Payout } = require('./models');
const { HttpError, conflict, notFound } = require('./errors');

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

/**
 * Pays every creator whose available balance is at least the minimum, in one Trolley batch.
 * Earnings are claimed one document at a time with a status condition, so two runs at once
 * can never put the same earning in two payouts.
 */
async function runPayouts(trolley, now = new Date()) {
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
      const claimed = await Earning.findOneAndUpdate({ _id, status: 'unpaid' }, { $set: { status: 'in_payout', payout: payout._id } }, { new: true });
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

  if (!prepared.length) return { payouts: [], skipped };

  try {
    const batch = await trolley.payBatch({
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
    // Nothing was sent: put every claimed earning back so the next run can pay it.
    const ids = prepared.map(({ payout }) => payout._id);
    await Earning.updateMany({ payout: { $in: ids } }, { $set: { status: 'unpaid', payout: null } });
    await Payout.updateMany({ _id: { $in: ids } }, { $set: { status: 'failed', failureReason: err.message } });
    throw err;
  }

  const payouts = await Payout.find({ _id: { $in: prepared.map((p) => p.payout._id) } });
  return { payouts, skipped };
}

const PAID = ['processed', 'completed', 'paid'];
const FAILED = ['failed', 'returned', 'cancelled', 'canceled'];

/** Trolley says a payment changed. Paid: the earnings are done. Failed: they go back to the balance. */
async function paymentUpdated(payment) {
  const status = String(payment.status || '').toLowerCase();
  const payout = (payment.externalId && (await Payout.findById(payment.externalId).catch(() => null))) || (await Payout.findOne({ trolleyPaymentId: payment.id }));
  if (!payout) return 'unknown_payment';

  if (PAID.includes(status)) {
    const done = await Payout.findOneAndUpdate({ _id: payout._id, status: 'processing' }, { $set: { status: 'paid', paidAt: new Date() } }, { new: true });
    if (done) await Earning.updateMany({ payout: payout._id, status: 'in_payout' }, { $set: { status: 'paid' } });
    return done ? 'paid' : 'already_final';
  }
  if (FAILED.includes(status)) {
    const failed = await Payout.findOneAndUpdate(
      { _id: payout._id, status: 'processing' },
      { $set: { status: 'failed', failureReason: String(payment.returnedReason || payment.failureReason || status).slice(0, 200) } },
      { new: true }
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
