const test = require('node:test');
const assert = require('node:assert/strict');
const { createHandler } = require('../src/app');

function createMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
    },
  };
}

test('GET /health returns ok', async () => {
  const handler = createHandler({ pool: { query: async () => ({ rows: [] }) } });
  const req = { method: 'GET', url: '/health', headers: { host: 'localhost' } };
  const res = createMockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true });
});

test('GET /users validates limit', async () => {
  const handler = createHandler({ pool: { query: async () => ({ rows: [] }) } });
  const req = { method: 'GET', url: '/users?limit=0', headers: { host: 'localhost' } };
  const res = createMockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(JSON.parse(res.body).error, 'limit must be an integer between 1 and 100');
});

test('GET /users/:id validates numeric id', async () => {
  const handler = createHandler({ pool: { query: async () => ({ rows: [] }) } });
  const req = { method: 'GET', url: '/users/abc', headers: { host: 'localhost' } };
  const res = createMockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(JSON.parse(res.body).error, 'id must be a positive integer');
});

test('GET /users/:id returns 404 for missing user', async () => {
  const handler = createHandler({ pool: { query: async () => ({ rows: [] }) } });
  const req = { method: 'GET', url: '/users/42', headers: { host: 'localhost' } };
  const res = createMockRes();

  await handler(req, res);

  assert.equal(res.statusCode, 404);
  assert.equal(JSON.parse(res.body).error, 'user not found');
});
