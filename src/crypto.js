const crypto = require('crypto');

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const randomId = (prefix, bytes = 12) => `${prefix}${crypto.randomBytes(bytes).toString('hex')}`;

/** Compares two strings in constant time, so a signature can't be guessed byte by byte. */
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

const hmac = (algorithm, secret, payload) => crypto.createHmac(algorithm, secret).update(payload).digest('hex');

module.exports = { sha256, randomId, safeEqual, hmac };
