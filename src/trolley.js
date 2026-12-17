// Trolley (trolley.com) client: recipients, payment batches, the onboarding widget and webhook
// signatures. Requests are signed with HMAC-SHA256 as Trolley's API expects; bank details and
// tax forms are entered by creators in Trolley's own widget and never touch this server.
// Check each call in Trolley's sandbox before going live.
const { hmac, safeEqual } = require('./crypto');
const { HttpError } = require('./errors');

function createTrolley({ accessKey, secretKey, webhookSecret, baseUrl, widgetUrl, fetch = globalThis.fetch }) {
  const configured = Boolean(accessKey && secretKey);

  async function call(method, path, body) {
    if (!configured) throw new HttpError(503, 'trolley_not_configured', 'Set TROLLEY_ACCESS_KEY and TROLLEY_SECRET_KEY.');
    const ts = Math.floor(Date.now() / 1000);
    const raw = body === undefined ? '' : JSON.stringify(body);
    const signature = hmac('sha256', secretKey, `${ts}\n${method}\n${path}\n${raw}\n`);
    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `prsign ${accessKey}:${signature}`, 'X-PR-Timestamp': String(ts), 'Content-Type': 'application/json' },
        body: raw || undefined,
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      throw new HttpError(502, 'trolley_unreachable', `Trolley is unreachable: ${err.message}`);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok === false) {
      throw new HttpError(502, 'trolley_error', data?.errors?.[0]?.message || `Trolley answered ${res.status}`);
    }
    return data || {};
  }

  return {
    configured,

    async createRecipient({ referenceId, email, firstName, lastName }) {
      const d = await call('POST', '/v1/recipients', { type: 'individual', referenceId: String(referenceId), email, firstName, lastName });
      return d.recipient || d;
    },

    /** Creates one batch with one payment per creator. No money moves until startBatch. */
    async createBatch({ payments, description }) {
      const created = await call('POST', '/v1/batches', {
        description,
        payments: payments.map((p) => ({
          recipient: { id: p.recipientId },
          sourceAmount: (p.amount / 100).toFixed(2),
          sourceCurrency: p.currency,
          memo: p.memo,
          externalId: p.externalId,
        })),
      });
      const batch = created.batch || created;
      if (!batch.id) throw new HttpError(502, 'trolley_error', 'Trolley did not return a batch id.');
      const list = batch.payments?.payments || batch.payments || [];
      return { batchId: batch.id, payments: list.map((p) => ({ id: p.id, externalId: p.externalId })) };
    },

    /** Starts a batch and returns its status. An error does not prove that the batch didn't start. */
    async startBatch(batchId) {
      const d = await call('POST', `/v1/batches/${encodeURIComponent(batchId)}/start-processing`);
      return d.batch?.status || 'processing';
    },

    async batchStatus(batchId) {
      const d = await call('GET', `/v1/batches/${encodeURIComponent(batchId)}`);
      const status = (d.batch || d).status;
      if (!status) throw new HttpError(502, 'trolley_error', 'Trolley did not return a batch status.');
      return status;
    },

    /** A signed link to Trolley's widget, where a creator adds their payout method and tax form. */
    widgetLink({ email, referenceId }) {
      if (!configured) throw new HttpError(503, 'trolley_not_configured', 'Set TROLLEY_ACCESS_KEY and TROLLEY_SECRET_KEY.');
      const query = new URLSearchParams({ ts: String(Math.floor(Date.now() / 1000)), key: accessKey, email, refid: String(referenceId), products: 'pay,tax' }).toString();
      return `${widgetUrl}?${query}&sign=${hmac('sha256', secretKey, query)}`;
    },

    /** Header "t=<time>,v1=<HMAC-SHA256 of time + raw body>", accepted within 15 minutes. */
    verifyWebhook(rawBody, header) {
      if (!webhookSecret || !header) return false;
      const parts = Object.fromEntries(String(header).split(',').map((p) => p.trim().split('=')));
      if (!parts.t || !parts.v1) return false;
      if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 15 * 60) return false;
      return safeEqual(hmac('sha256', webhookSecret, `${parts.t}${rawBody}`), parts.v1);
    },
  };
}

module.exports = { createTrolley };
