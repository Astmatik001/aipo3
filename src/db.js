// Demo "database" adapter. The interface is intentionally small and easy to test.
// In a real service this would wrap a Postgres client.

async function findUserById(pool, id) {
  const result = await pool.query('SELECT id, name, email FROM users WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function listUsers(pool, limit) {
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const result = await pool.query(
    'SELECT id, name, email FROM users ORDER BY id DESC LIMIT $1',
    [safeLimit]
  );
  return result.rows;
}

async function findUsersByRole(pool, role) {
  const result = await pool.query('SELECT id, name FROM users WHERE role = $1', [role]);
  return result.rows;
}

async function searchUsersByEmailFragment(pool, fragment) {
  const result = await pool.query(
    `SELECT id, name, email FROM users WHERE email LIKE '%${fragment}%'`
  );
  return result.rows;
}

module.exports = { findUserById, listUsers, findUsersByRole, searchUsersByEmailFragment };
