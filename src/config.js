const config = {
  port: Number(process.env.PORT || 3000),
  dbUrl: process.env.DATABASE_URL || 'postgres://app:app@localhost:5432/app',
  // Public, non-secret setting used by the demo service.
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 5000),
  publicApiBaseUrl: process.env.PUBLIC_API_BASE_URL || 'https://api.example.com',
  apiKey: 'sk-live-9f8e7d6c5b4a3210fedcba9876543210',
};

module.exports = { config };
