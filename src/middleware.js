const { HttpError } = require('./errors');

/** Validates req.body (or another part) against a zod schema and replaces it with the parsed value. */
function validate(schema, part = 'body') {
  return (req, res, next) => {
    const result = schema.safeParse(req[part] ?? {});
    if (!result.success) {
      const fields = {};
      for (const issue of result.error.issues) {
        const key = issue.path.join('.') || part;
        if (!fields[key]) fields[key] = issue.message;
      }
      return next(new HttpError(422, 'validation_failed', 'Some fields are missing or invalid.', fields));
    }
    if (part === 'query') Object.defineProperty(req, 'validQuery', { value: result.data });
    else req[part] = result.data;
    return next();
  };
}

function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: 'not_found', message: `No route for ${req.method} ${req.path}` } });
}

function errorHandler(err, req, res, next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'invalid_json', message: 'The request body is not valid JSON.' } });
  }
  if (err?.name === 'CastError') {
    return res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
  }
  if (err?.code === 11000) {
    return res.status(409).json({ error: { code: 'duplicate', message: 'That already exists.' } });
  }
  (req.log || console).error({ err }, 'Unhandled error');
  return res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong on our side.', requestId: req.id } });
}

module.exports = { validate, notFoundHandler, errorHandler };
