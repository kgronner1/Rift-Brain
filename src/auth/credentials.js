'use strict';
// The long-lived device credential {user_id, token} (spec 4.8): token is 32 random bytes, base64url; the database
// keeps only SHA-256(token), one user_credentials row per device, revocable (migrations/0002_hardening.sql).

const crypto = require('crypto');
const { executeAgain } = require('../db');

const PLATFORM_MAX = 16;
const INSTALL_MAX = 64;
const TOKEN_MAX = 256;

function newCredentialToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function hashCredentialToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function isPlausibleToken(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= TOKEN_MAX;
}

// The columns are NOT NULL and short; a header is whatever the client sent.
function cleanPlatform(p) {
  const s = typeof p === 'string' ? p.trim().toLowerCase() : '';
  return (s || 'unknown').slice(0, PLATFORM_MAX);
}

function cleanInstall(i) {
  return (typeof i === 'string' ? i.trim() : '').slice(0, INSTALL_MAX);
}

// conn: a pool or a connection inside a transaction. Returns the new credential, token in the clear (once).
async function issueCredential(conn, { userId, platform, installId }) {
  const token = newCredentialToken();
  await conn.execute(
    'INSERT INTO user_credentials (user_id, token_hash, platform, install_id, created_at, last_used_at) VALUES (?, ?, ?, ?, NOW(), NOW())',
    [userId, hashCredentialToken(token), cleanPlatform(platform), cleanInstall(installId)],
  );
  return { user_id: userId, token };
}

// The user behind a non-revoked credential ({user_id, username, guest}), or null. Touches last_used_at, which is
// a guest's activity for the cull (RJ 493).
async function findUserByCredential(db, { userId, token }) {
  const [rows] = await db.execute(
    `SELECT c.id AS credential_id, u.user_id, u.username, u.is_guest
     FROM user_credentials c JOIN users u ON u.user_id = c.user_id
     WHERE c.token_hash = ? AND c.user_id = ? AND c.revoked_at IS NULL
     LIMIT 1`,
    [hashCredentialToken(token), userId],
  );
  if (!rows[0]) return null;
  await db.execute('UPDATE user_credentials SET last_used_at = NOW() WHERE id = ?', [rows[0].credential_id]);
  return { user_id: Number(rows[0].user_id), username: rows[0].username, guest: Number(rows[0].is_guest) === 1 };
}

// Logging out (RJ 506): sets revoked_at on the credential whose token and user both match, if it is still live, and in
// the same statement forgets its phone's push address (RJ 497, storage/push.js), so a revoked row never keeps one.
// Returns whether a row changed; the route answers the same either way. A registration moving addresses between the same
// rows can deadlock with it, so it runs again if it was the one that lost.
async function revokeCredential(db, { userId, token }) {
  const [r] = await executeAgain(db,
    `UPDATE user_credentials SET revoked_at = NOW(), push_provider = NULL, push_address = NULL, push_at = NULL
      WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL`,
    [hashCredentialToken(token), userId],
  );
  return Number(r.affectedRows) === 1;
}

module.exports = {
  newCredentialToken,
  hashCredentialToken,
  isPlausibleToken,
  cleanPlatform,
  cleanInstall,
  issueCredential,
  findUserByCredential,
  revokeCredential,
};
