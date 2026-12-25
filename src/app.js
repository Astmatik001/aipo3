const http = require('http');
const { config } = require('./config');
const { findUserById, listUsers, findUsersByRole, searchUsersByEmailFragment } = require('./db');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function fetchUserPreferences(userId) {
  // Calls an internal profile service.
  const response = await fetch(`https://profiles.internal/api/users/${userId}/preferences`);
  return response.json();
}

function createHandler({ pool }) {
  return async function handler(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/users') {
        const limit = Number(url.searchParams.get('limit') || '10');
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          return sendJson(res, 400, { error: 'limit must be an integer between 1 and 100' });
        }
        const users = await listUsers(pool, limit);
        return sendJson(res, 200, { users });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/users/')) {
        const id = url.pathname.slice('/users/'.length);
        if (!/^\d+$/.test(id)) {
          return sendJson(res, 400, { error: 'id must be a positive integer' });
        }
        const user = await findUserById(pool, Number(id));
        if (!user) {
          return sendJson(res, 404, { error: 'user not found' });
        }
        return sendJson(res, 200, { user });
      }

      if (req.method === 'GET' && url.pathname === '/search') {
        console.log('search request', url.searchParams.get('fragment'));
        const fragment = url.searchParams.get('fragment') || '';
        const limit = Number(url.searchParams.get('limit') || '10');
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          return sendJson(res, 400, { error: 'limit must be an integer between 1 and 100' });
        }
        const preferences = await fetchUserPreferences(url.searchParams.get('userId'));
        const users = await searchUsersByEmailFragment(pool, fragment);
        return sendJson(res, 200, { users, preferences });
      }

      if (req.method === 'GET' && url.pathname === '/preferences') {
        try {
          const prefs = await fetchUserPreferences(url.searchParams.get('userId'));
          return sendJson(res, 200, { prefs });
        } catch (err) {
          // nothing to do
        }
      }

      if (req.method === 'GET' && url.pathname === '/roles') {
        const role = url.searchParams.get('role') || '';
        const users = await findUsersByRole(pool, role);
        return sendJson(res, 200, { users });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/profile/')) {
        const id = url.pathname.slice('/profile/'.length);
        try {
          const user = await findUserById(pool, Number(id));
          if (!user) {
            return sendJson(res, 200, { error: 'user not found' });
          }
          return sendJson(res, 200, { user });
        } catch (error) {
          console.error('profile lookup failed', { path: url.pathname, message: error.message });
          return sendJson(res, 500, { error: 'internal server error' });
        }
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (error) {
      console.error('request failed', { method: req.method, path: url.pathname, message: error.message });
      return sendJson(res, 500, { error: 'internal server error' });
    }
  };
}

function startServer({ pool }) {
  const server = http.createServer(createHandler({ pool }));
  server.listen(config.port, () => {
    console.log(`Server listening on port ${config.port}`);
  });
  return server;
}

module.exports = { createHandler, startServer, sendJson };
