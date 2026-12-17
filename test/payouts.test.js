process.env.NODE_ENV = 'test';
process.env.HOLD_DAYS = '7';
process.env.MINIMUM_PAYOUT = '1000';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');
const { createApp } = require('../src/app');
const { createTrolley } = require('../src/trolley');
const { Earning } = require('../src/models');
const { startTestDB, clearTestDB, stopTestDB } = require('./testdb');

const KEY = 'test-platform-key';
const WEBHOOK_SECRET = 'trolley-webhook-secret';

/** A fake Trolley API that records what it was asked. */
function fakeTrolleyApi() {
  const calls = [];
  let fail = false;
  let start = 'ok'; // or 'timeout' (starts, but the answer is lost), 'no_funds' (refused, stays open)
  let batchSeq = 0;
  const batches = new Map(); // id -> status
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path, body, headers: init.headers });
    if (fail) return new Response(JSON.stringify({ ok: false, errors: [{ message: 'Insufficient funds' }] }), { status: 400 });
    if (path === '/v1/recipients') return Response.json({ ok: true, recipient: { id: `R-${body.referenceId.slice(-6)}`, status: 'incomplete' } });
    if (path === '/v1/batches') {
      batchSeq += 1;
      batches.set(`B-${batchSeq}`, 'open');
      return Response.json({ ok: true, batch: { id: `B-${batchSeq}`, payments: { payments: body.payments.map((p, i) => ({ id: `P-${batchSeq}-${i}`, externalId: p.externalId })) } } });
    }
    const id = path.split('/')[3];
    if (!batches.has(id)) return new Response(JSON.stringify({ ok: false, errors: [{ code: 'not_found', message: 'Object not found' }] }), { status: 404 });
    if (path.endsWith('/start-processing')) {
      if (batches.get(id) !== 'open') return new Response(JSON.stringify({ ok: false, errors: [{ message: 'Invalid status' }] }), { status: 409 });
      if (start === 'no_funds') return new Response(JSON.stringify({ ok: false, errors: [{ message: 'Insufficient funds' }] }), { status: 400 });
      batches.set(id, 'processing');
      if (start === 'timeout') throw new DOMException('The operation timed out', 'TimeoutError');
    }
    return Response.json({ ok: true, batch: { id, status: batches.get(id) } });
  };
  const count = (method, path) => calls.filter((x) => x.method === method && x.path === path).length;
  return { fetch, calls, batches, count, setFail: (v) => (fail = v), setStart: (v) => (start = v) };
}

let app;
let api;
before(startTestDB);
after(stopTestDB);
beforeEach(async () => {
  await clearTestDB();
  api = fakeTrolleyApi();
  const trolley = createTrolley({ accessKey: 'ACCESS', secretKey: 'SECRET', webhookSecret: WEBHOOK_SECRET, baseUrl: 'https://api.trolley.test', widgetUrl: 'https://widget.trolley.test', fetch: api.fetch });
  app = createApp({ trolley });
});

const call = (method, path, body) => request(app)[method](`/api${path}`).set('x-api-key', KEY).send(body);

async function creator(name = 'Zainab Bello', email = 'zainab@example.com', { connect = true } = {}) {
  const c = (await call('post', '/creators', { name, email })).body.creator;
  if (connect) await call('post', `/creators/${c._id}/connect`);
  return c;
}
const earn = (c, externalId, amount) => call('post', '/earnings', { creatorId: c._id, externalId, amount, source: 'course sale' });
const ageEarnings = () => Earning.updateMany({}, { $set: { availableAt: new Date(Date.now() - 1000) } });
const balance = async (c) => (await call('get', `/creators/${c._id}/balance`)).body.balance;

function trolleyWebhook(payment) {
  const raw = JSON.stringify({ model: 'payment', action: 'updated', body: { payment } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}${raw}`).digest('hex');
  return request(app).post('/webhooks/trolley').set('content-type', 'application/json').set('X-PaymentRails-Signature', `t=${t},v1=${v1}`).send(raw);
}

test('the API needs the platform key', async () => {
  assert.equal((await request(app).post('/api/creators').send({ name: 'X', email: 'x@example.com' })).status, 401);
});

test('connecting a creator creates a Trolley recipient and a signed onboarding link', async () => {
  const c = (await call('post', '/creators', { name: 'Zainab Bello', email: 'zainab@example.com' })).body.creator;
  const res = await call('post', `/creators/${c._id}/connect`);
  assert.equal(res.status, 200);
  assert.match(res.body.creator.trolleyRecipientId, /^R-/);
  const link = new URL(res.body.onboardingUrl);
  assert.equal(link.searchParams.get('refid'), c._id);
  assert.match(link.searchParams.get('sign'), /^[0-9a-f]{64}$/);

  const sent = api.calls.find((x) => x.path === '/v1/recipients');
  assert.deepEqual([sent.body.firstName, sent.body.lastName], ['Zainab', 'Bello']);
  assert.match(sent.headers.Authorization, /^prsign ACCESS:[0-9a-f]{64}$/);
  assert.ok(sent.headers['X-PR-Timestamp']);
});

test('earnings are idempotent by externalId and wait out the refund window', async () => {
  const c = await creator();
  assert.equal((await earn(c, 'order-1', 2500)).status, 201);
  const again = await earn(c, 'order-1', 2500);
  assert.equal(again.status, 200);
  assert.equal(again.body.created, false);
  assert.equal((await earn(c, 'order-1', 9999)).body.error.code, 'external_id_reused');

  assert.deepEqual(await balance(c), { currency: 'USD', pending: 2500, available: 0, inPayout: 0, paid: 0 });
  await ageEarnings();
  assert.equal((await balance(c)).available, 2500);
});

test('a payout run pays everyone above the minimum in one Trolley batch', async () => {
  const zainab = await creator();
  const kemi = await creator('Kemi Adewale', 'kemi@example.com');
  const tiny = await creator('Tiny Balance', 'tiny@example.com');
  const unconnected = await creator('Not Connected', 'nc@example.com', { connect: false });
  await earn(zainab, 'z1', 1500);
  await earn(zainab, 'z2', 3500);
  await earn(kemi, 'k1', 12000);
  await earn(tiny, 't1', 400);
  await earn(unconnected, 'n1', 5000);
  await ageEarnings();

  const res = await call('post', '/payouts/run');
  assert.equal(res.status, 200);
  assert.equal(res.body.payouts.length, 2);
  assert.deepEqual(res.body.payouts.map((p) => p.amount).sort((a, b) => a - b), [5000, 12000]);
  assert.deepEqual(res.body.skipped.map((s) => s.reason).sort(), ['below_minimum', 'no_trolley_recipient']);

  const batches = api.calls.filter((x) => x.path === '/v1/batches');
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].body.payments.map((p) => p.sourceAmount).sort(), ['120.00', '50.00']);
  assert.ok(api.calls.some((x) => x.path === '/v1/batches/B-1/start-processing'));

  assert.deepEqual(await balance(zainab), { currency: 'USD', pending: 0, available: 0, inPayout: 5000, paid: 0 });
  const second = await call('post', '/payouts/run');
  assert.equal(second.body.payouts.length, 0, 'nothing is paid twice');
});

test('Trolley webhooks settle payouts: paid stays paid, failed goes back to the balance', async () => {
  const zainab = await creator();
  const kemi = await creator('Kemi Adewale', 'kemi@example.com');
  await earn(zainab, 'z1', 5000);
  await earn(kemi, 'k1', 7000);
  await ageEarnings();
  const { payouts } = (await call('post', '/payouts/run')).body;
  const pz = payouts.find((p) => p.amount === 5000);
  const pk = payouts.find((p) => p.amount === 7000);

  const paid = await trolleyWebhook({ id: pz.trolleyPaymentId, externalId: pz._id, status: 'processed' });
  assert.equal(paid.body.outcome, 'paid');
  assert.deepEqual(await balance(zainab), { currency: 'USD', pending: 0, available: 0, inPayout: 0, paid: 5000 });

  const failed = await trolleyWebhook({ id: pk.trolleyPaymentId, externalId: pk._id, status: 'returned', returnedReason: 'Account closed' });
  assert.equal(failed.body.outcome, 'failed');
  assert.deepEqual(await balance(kemi), { currency: 'USD', pending: 0, available: 7000, inPayout: 0, paid: 0 });
  const list = await call('get', '/payouts?status=failed');
  assert.equal(list.body.payouts[0].failureReason, 'Account closed');

  const replay = await trolleyWebhook({ id: pz.trolleyPaymentId, externalId: pz._id, status: 'processed' });
  assert.equal(replay.body.outcome, 'already_final');
});

test('forged Trolley webhooks are refused', async () => {
  const res = await request(app).post('/webhooks/trolley').set('X-PaymentRails-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`).send('{"model":"payment"}');
  assert.equal(res.status, 401);
});

test('if Trolley refuses the batch, every earning goes back to available', async () => {
  const c = await creator();
  await earn(c, 'z1', 5000);
  await ageEarnings();
  api.setFail(true);
  const res = await call('post', '/payouts/run');
  assert.equal(res.status, 502);
  assert.deepEqual(await balance(c), { currency: 'USD', pending: 0, available: 5000, inPayout: 0, paid: 0 });
});

test("if Trolley starts the batch but its answer is lost, nobody is paid twice", async () => {
  const c = await creator();
  await earn(c, 'z1', 5000);
  await ageEarnings();
  api.setStart('timeout');
  const res = await call('post', '/payouts/run');
  assert.equal(res.status, 502);
  assert.equal(res.body.error.code, 'batch_unconfirmed');
  assert.equal((await balance(c)).inPayout, 5000, 'the earning stays claimed');

  api.setStart('ok');
  const next = await call('post', '/payouts/run');
  assert.equal(next.status, 200);
  assert.deepEqual([next.body.payouts, next.body.unconfirmedBatches], [[], []]);
  assert.equal(api.count('POST', '/v1/batches'), 1, 'no second batch');
  assert.equal(api.count('POST', '/v1/batches/B-1/start-processing'), 1, 'a running batch is not started again');

  const [payout] = (await call('get', '/payouts')).body.payouts;
  assert.equal((await trolleyWebhook({ id: payout.trolleyPaymentId, externalId: payout._id, status: 'processed' })).body.outcome, 'paid');
  assert.equal((await balance(c)).paid, 5000);
});

test('if the account is short of funds, the next run starts the same batch', async () => {
  const c = await creator();
  await earn(c, 'z1', 5000);
  await ageEarnings();
  api.setStart('no_funds');
  assert.equal((await call('post', '/payouts/run')).body.error.code, 'batch_unconfirmed');
  const stillShort = await call('post', '/payouts/run');
  assert.deepEqual(stillShort.body.unconfirmedBatches, [{ batchId: 'B-1', reason: 'Insufficient funds' }]);

  api.setStart('ok');
  assert.deepEqual((await call('post', '/payouts/run')).body.unconfirmedBatches, []);
  assert.equal(api.batches.get('B-1'), 'processing');
  assert.equal(api.count('POST', '/v1/batches'), 1, 'no second batch');
  assert.equal((await balance(c)).inPayout, 5000);
});

test("a batch Trolley can't find is reported and its earnings stay held", async () => {
  const c = await creator();
  await earn(c, 'z1', 5000);
  await ageEarnings();
  api.setStart('no_funds');
  await call('post', '/payouts/run');
  api.batches.clear();
  const res = await call('post', '/payouts/run');
  assert.deepEqual(res.body.unconfirmedBatches, [{ batchId: 'B-1', reason: 'Object not found' }]);
  assert.equal((await balance(c)).inPayout, 5000);
});
