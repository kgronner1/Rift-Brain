'use strict';
// Phones' addresses for push notifications (RJ 497, migrations/0014_push.sql; Wobble Planet specs/push.md, 2.1, 2.5):
// three columns of the phone's user_credentials row. What reads and clears them elsewhere: auth/credentials.js (a revoke
// clears them in its own statement) and storage/friends.js socialRows (which friends can be notified).
//
// - Every write that names a credential takes {userId, token}, as the restore and the revoke do, and an address is set
//   only by an UPDATE whose WHERE still finds the credential live: a registration that lost a race with a logout
//   changes nothing.
// - An address is a secret of sorts (whoever holds it and the key can reach that phone) and a duplicate key's error
//   message quotes it, so nothing thrown here carries the database's own message.
// - A write of one statement runs again when a registration's transaction made it a deadlock's victim (db.js executeAgain).
// - Times as storage/friends.js: UTC from the caller's clock, 'YYYY-MM-DD HH:MM:SS.mmm'.

const { getDB, executeAgain } = require('../db');
const { hashCredentialToken } = require('../auth/credentials');

const PROVIDERS = Object.freeze(['fcm', 'apns']);
const TRIES = 5;

function sqlTime(ms) {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

function cleanError(what, error) {
  const code = error && error.code ? String(error.code) : 'unknown error';
  return Object.assign(new Error(`${what} failed (${code})`), { code });
}

// Runs fn(connection) in a transaction, again after a deadlock or a duplicate address (another phone's registration of
// the same address, or a swap of two, landing at the same moment).
async function inTransaction(db, what, fn) {
  for (let attempt = 1; ; attempt++) {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      const r = await fn(connection);
      await connection.commit();
      return r;
    } catch (error) {
      await connection.rollback().catch(() => {});
      const raced = error && (error.code === 'ER_LOCK_DEADLOCK' || error.code === 'ER_DUP_ENTRY');
      if (raced && attempt < TRIES) continue;
      throw cleanError(what, error);
    } finally {
      connection.release();
    }
  }
}

const CLEARED = 'push_provider = NULL, push_address = NULL, push_at = NULL';

// Keeps the address on the credential, in place of any it had, and takes it off any other. Returns null when the
// credential is not live (nothing is written: the address stays where it was), else {changed}: the accounts whose
// phones changed (the credential's, unless it already had an address of this provider; and the one it was taken from).
async function setPushAddress({ userId, token, provider, address }, { db = getDB(), now = Date.now() } = {}) {
  const hash = hashCredentialToken(token);
  return inTransaction(db, 'keeping a push address', async (c) => {
    const [mine] = await c.execute(
      'SELECT id, push_provider FROM user_credentials WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL FOR UPDATE',
      [hash, userId]);
    if (!mine[0]) return null;
    const changed = new Set();
    if (mine[0].push_provider !== provider) changed.add(userId);
    // Not FOR UPDATE: for an address nobody has, that would lock a gap of the index, which every revoke writes to. A
    // holder that appears after this read is a duplicate below, and the whole runs again.
    const [holder] = await c.execute(
      'SELECT id, user_id FROM user_credentials WHERE push_address = ? AND id <> ?', [address, mine[0].id]);
    if (holder[0]) {
      await c.execute(`UPDATE user_credentials SET ${CLEARED} WHERE id = ? AND push_address = ?`, [holder[0].id, address]);
      changed.add(Number(holder[0].user_id));
    }
    const [r] = await c.execute(
      `UPDATE user_credentials SET push_provider = ?, push_address = ?, push_at = ?
        WHERE id = ? AND token_hash = ? AND user_id = ? AND revoked_at IS NULL`,
      [provider, address, sqlTime(now), mine[0].id, hash, userId]);
    if (Number(r.affectedRows) !== 1) throw Object.assign(new Error('the credential went'), { code: 'CREDENTIAL_GONE' });
    return { changed: [...changed] };
  });
}

// Notifications off on that credential's phone. Returns whether it had an address.
async function clearPushAddress({ userId, token }, { db = getDB() } = {}) {
  const [r] = await executeAgain(db,
    `UPDATE user_credentials SET ${CLEARED} WHERE token_hash = ? AND user_id = ? AND push_address IS NOT NULL`,
    [hashCredentialToken(token), userId]);
  return Number(r.affectedRows) === 1;
}

// The providers <uid>'s phones are registered with: [] when none can be notified.
async function pushProviders(uid, { db = getDB() } = {}) {
  const [rows] = await db.execute(
    'SELECT DISTINCT push_provider FROM user_credentials WHERE user_id = ? AND push_address IS NOT NULL AND revoked_at IS NULL',
    [uid]);
  return rows.map((r) => String(r.push_provider)).sort();
}

// What a push from <fromUid> to <uid> needs: {muted, phones: [{credential, provider, address}]}. muted: <uid> has muted
// or blocked <fromUid>.
async function pushPhones(uid, fromUid, { db = getDB() } = {}) {
  const [phones] = await db.execute(
    `SELECT id, push_provider, push_address FROM user_credentials
      WHERE user_id = ? AND push_address IS NOT NULL AND revoked_at IS NULL ORDER BY id`, [uid]);
  const [blocks] = await db.execute('SELECT 1 AS x FROM user_blocks WHERE user_id = ? AND other_id = ? LIMIT 1', [uid, fromUid]);
  return {
    muted: blocks.length > 0,
    phones: phones.map((p) => ({ credential: Number(p.id), provider: String(p.push_provider), address: String(p.push_address) })),
  };
}

// Google or Apple says the address is dead: it goes, if that credential still has it. deadAt (ms, Apple's 410): not
// when it was registered after that. Returns whether it went.
async function dropPushAddress({ credential, provider, address, deadAt = null }, { db = getDB() } = {}) {
  const args = [credential, provider, address];
  if (deadAt !== null) args.push(sqlTime(deadAt));
  const [r] = await executeAgain(db,
    `UPDATE user_credentials SET ${CLEARED}
      WHERE id = ? AND push_provider = ? AND push_address = ?${deadAt !== null ? ' AND push_at <= ?' : ''}`, args);
  return Number(r.affectedRows) === 1;
}

module.exports = {
  PUSH_PROVIDERS: PROVIDERS, setPushAddress, clearPushAddress, pushProviders, pushPhones, dropPushAddress,
};
