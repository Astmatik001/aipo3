const config = {
  port: Number(process.env.PORT || 3000),
  dbUrl: process.env.DATABASE_URL || 'postgres://app:app@localhost:5432/app',
  // Public, non-secret setting used by the demo service.
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 5000),
};

module.exports = { config };
