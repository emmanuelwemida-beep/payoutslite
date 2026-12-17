// Test database: a throwaway MongoDB per test file.
// By default this starts an in-memory MongoDB (mongodb-memory-server downloads it once).
// Set MONGO_URL to use a MongoDB you already run instead (each test file gets its own database).
const mongoose = require('mongoose');

let memoryServer;

async function createIndexes() {
  for (const model of Object.values(mongoose.models)) {
    for (const [fields, options] of model.schema.indexes()) {
      try {
        await model.collection.createIndex(fields, options);
      } catch (err) {
        // A MongoDB-compatible server passed in MONGO_URL may not support TTL indexes
        // (FerretDB, for example). They only clean up old data, so tests can run without them.
        if (!(process.env.MONGO_URL && 'expireAfterSeconds' in options)) throw err;
      }
    }
  }
}

async function startTestDB() {
  let uri = process.env.MONGO_URL;
  if (!uri) {
    const { MongoMemoryServer } = require('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
    uri = memoryServer.getUri();
  }
  const dbName = `test_${process.pid}_${Date.now()}`;
  await mongoose.connect(uri, { dbName, autoIndex: false });
  await createIndexes();
}

async function clearTestDB() {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
}

async function stopTestDB() {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase().catch(() => {});
    await mongoose.disconnect();
  }
  if (memoryServer) await memoryServer.stop();
}

/**
 * True on a real MongoDB. Race-condition tests rely on MongoDB's atomic single-document
 * updates, which some MongoDB-compatible servers (FerretDB) don't guarantee, so those tests
 * skip themselves there instead of failing for the wrong reason.
 */
async function atomicUpdates() {
  const info = await mongoose.connection.db.admin().command({ buildInfo: 1 });
  return !info.ferretdbVersion && !info.ferretdb;
}

module.exports = { startTestDB, clearTestDB, stopTestDB, atomicUpdates };
