const express = require('express');
const { httpLogger } = require('./logger');
const helmet = require('helmet');
const cors = require('cors');
const { z } = require('zod');
const config = require('./config');
const { Creator, Earning, Payout } = require('./models');
const payouts = require('./payouts');
const { createTrolley } = require('./trolley');
const { safeEqual } = require('./crypto');
const { validate, notFoundHandler, errorHandler } = require('./middleware');
const { unauthorized, notFound, badRequest, HttpError } = require('./errors');

const schemas = {
  creator: z.object({ name: z.string().trim().min(2).max(80), email: z.email() }),
  earning: z.object({
    creatorId: z.string().regex(/^[0-9a-f]{24}$/, 'Unknown creator'),
    externalId: z.string().trim().min(1).max(100),
    amount: z.number().int('Send cents as a whole number').positive(),
    source: z.string().trim().max(50).optional(),
  }),
};

/** This API is called by your platform's backend, never by browsers: x-api-key header. */
function requireKey(req, res, next) {
  if (!config.apiKey) return next(new HttpError(503, 'not_configured', 'Set PLATFORM_API_KEY.'));
  if (!safeEqual(req.get('x-api-key'), config.apiKey)) return next(unauthorized('Send your platform key in the x-api-key header.'));
  return next();
}

function createApp({ trolley = createTrolley(config.trolley) } = {}) {
  const app = express();
  app.use(httpLogger);
  app.disable('x-powered-by');
  app.use(helmet());
  app.use(cors());

  // Trolley signs the raw body: read it before the JSON parser.
  app.post('/webhooks/trolley', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    const raw = req.body.toString('utf8');
    if (!trolley.verifyWebhook(raw, req.get('x-paymentrails-signature') || req.get('trolley-signature'))) throw unauthorized('Invalid webhook signature.');
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      throw badRequest('The webhook body is not valid JSON.');
    }
    let outcome = 'ignored';
    if (String(event.model).toLowerCase() === 'payment') outcome = await payouts.paymentUpdated(event.body?.payment || event.body || {});
    res.json({ received: true, outcome });
  });

  app.use(express.json({ limit: '20kb' }));
  app.get('/health', (req, res) => res.json({ ok: true }));

  const r = express.Router();
  r.use(requireKey);

  r.post('/creators', validate(schemas.creator), async (req, res) => {
    const creator = await Creator.create(req.body);
    res.status(201).json({ creator });
  });

  r.post('/creators/:id/connect', async (req, res) => {
    const creator = await Creator.findById(req.params.id);
    if (!creator) throw notFound('No such creator.');
    await payouts.connectCreator(creator, trolley);
    res.json({ creator, onboardingUrl: trolley.widgetLink({ email: creator.email, referenceId: creator.id }) });
  });

  r.get('/creators/:id/balance', async (req, res) => {
    res.json({ balance: await payouts.balance(req.params.id) });
  });

  r.get('/creators/:id/earnings', async (req, res) => {
    const list = await Earning.find({ creator: req.params.id }).sort({ createdAt: -1 }).limit(100);
    res.json({ earnings: list });
  });

  r.post('/earnings', validate(schemas.earning), async (req, res) => {
    const { earning, created } = await payouts.recordEarning(req.body);
    res.status(created ? 201 : 200).json({ earning, created });
  });

  r.post('/payouts/run', async (req, res) => {
    res.json(await payouts.runPayouts(trolley));
  });

  r.get('/payouts', async (req, res) => {
    const filter = req.query.status ? { status: String(req.query.status) } : {};
    res.json({ payouts: await Payout.find(filter).sort({ createdAt: -1 }).limit(100) });
  });

  app.use('/api', r);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
