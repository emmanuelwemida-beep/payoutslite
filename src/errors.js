/** An error with an HTTP status and a stable machine-readable code. */
class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

const badRequest = (message, details) => new HttpError(400, 'bad_request', message, details);
const unauthorized = (message = 'Missing or invalid credentials.') => new HttpError(401, 'unauthorized', message);
const forbidden = (message = 'You are not allowed to do this.') => new HttpError(403, 'forbidden', message);
const notFound = (message = 'Not found.') => new HttpError(404, 'not_found', message);
const conflict = (code, message, details) => new HttpError(409, code, message, details);

module.exports = { HttpError, badRequest, unauthorized, forbidden, notFound, conflict };
