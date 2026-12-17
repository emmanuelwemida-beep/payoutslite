const config = require('./config');
const { logger } = require('./logger');
const { connectDB, disconnectDB } = require('./db');
const { createApp } = require('./app');

// Fail fast with a clear message instead of crashing later on a missing setting.
const REQUIRED = ["MONGODB_URI", "PLATFORM_API_KEY"];

async function main() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}. Copy .env.example to .env and fill them in.`);

  await connectDB(config.mongoUri);
  logger.info('Connected to MongoDB');
  const server = createApp().listen(config.port, () => logger.info({ port: config.port }, 'PayoutsLite listening'));

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Shutting down');
    server.close();
    await disconnectDB();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  logger.fatal({ err }, 'Could not start');
  process.exit(1);
});
