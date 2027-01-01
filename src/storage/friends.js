'use strict';
// Friends, mutes and blocks (RJ 496, migrations/0012_friends.sql; Wobble Planet specs/friends.md, 2.1-2.5): the
// writes behind /v1/friends and /v1/blocks, the reads behind GET /v1/me/social and /v1/me/blocks, the checks behind
// the in-app invite and join_user {friend}, and the game server's mute list.
//
// - One friendships row per pair (user_lo < user_hi). Every write that can create or accept one locks both users rows
//   first (SELECT ... FOR UPDATE, in user_id order, so two writes never deadlock on each other), which serialises every
//   friend change of either account: the caps cannot be raced past, and two requests crossing at the same moment meet
//   (the second sees the first's row and accepts it).
// - The caps (spec 2.1): FRIEND_LIMIT accepted friends on either side, OUTGOING_LIMIT pending requests out (gap-fill).
//   Incoming requests are not capped: each sender is held by their own cap and the request rate limit.
// - A guest (users.is_guest) cannot be friended or befriend (USER_NOT_FOUND / ACCOUNT_REQUIRED at the routes); a guest
//   can mute and block, and be muted and blocked.
// - Blocks: one row per (user_id, other_id); a block deletes the pair's friendship row (accepted or pending) in the
//   same transaction. Its effect is both ways: blockedEitherWay() and mutedUserIds() read both directions.
// - Times are UTC from the caller's clock in ms, written 'YYYY-MM-DD HH:MM:SS.mmm' and read back with CAST(... AS
//   CHAR), as storage/invites.js does. `at` in a view is unix seconds.

const { getDB } = require('../db');

const FRIEND_LIMIT = 100;
const OUTGOING_LIMIT = 50;
const KINDS = Object.freeze(['mute', 'block']);
const DEADLOCK_TRIES = 3;

function sqlTime(ms) {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

function secFromSql(s) {
  return Math.floor(Date.parse(`${String(s).replace(' ', 'T')}Z`) / 1000);
}

function pair(a, b) {
  return a < b ? [a, b] : [b, a];
}

// Runs fn(connection) in a transaction; a deadlock (another account's write locking the same rows the other way
// round) is retried. fn's return value is the result; anything it throws rolls back.
async function inTransaction(db, fn) {
  for (let attempt = 1; ; attempt++) {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      const r = await fn(connection);
      await connection.commit();
      return r;
    } catch (error) {
      await connection.rollback().catch(() => {});
      if (error && error.code === 'ER_LOCK_DEADLOCK' && attempt < DEADLOCK_TRIES) continue;
      throw error;
    } finally {
      connection.release();
    }
  }
}

// Locks the users rows of a and b; returns uid -> {user_id, username, guest} for those that exist.
async function lockUsers(connection, a, b) {
  const [rows] = await connection.execute(
    'SELECT user_id, username, is_guest FROM users WHERE user_id IN (?, ?) ORDER BY user_id FOR UPDATE', [a, b]);
  const out = new Map();
  for (const r of rows) out.set(Number(r.user_id), { user_id: Number(r.user_id), username: String(r.username), guest: Number(r.is_guest) === 1 });
  return out;
}

async function countFriends(connection, uid) {
  const [rows] = await connection.execute(
    `SELECT (SELECT COUNT(*) FROM friendships WHERE user_lo = ? AND status = 'accepted')
          + (SELECT COUNT(*) FROM friendships WHERE user_hi = ? AND status = 'accepted') AS n`, [uid, uid]);
  return Number(rows[0].n);
}

async function countOutgoing(connection, uid) {
  const [rows] = await connection.execute(
    "SELECT COUNT(*) AS n FROM friendships WHERE requester_id = ? AND status = 'pending'", [uid]);
  return Number(rows[0].n);
}

async function hasBlockEitherWay(db, a, b) {
  const [rows] = await db.execute(
    "SELECT 1 AS x FROM user_blocks WHERE ((user_id = ? AND other_id = ?) OR (user_id = ? AND other_id = ?)) AND kind = 'block' LIMIT 1",
    [a, b, b, a]);
  return rows.length > 0;
}

async function friendshipRow(db, a, b, { lock = false } = {}) {
  const [lo, hi] = pair(a, b);
  const [rows] = await db.execute(
    `SELECT requester_id, status FROM friendships WHERE user_lo = ? AND user_hi = ?${lock ? ' FOR UPDATE' : ''}`, [lo, hi]);
  return rows[0] ? { requester_id: Number(rows[0].requester_id), status: String(rows[0].status) } : null;
}

async function bothUnderCap(connection, a, b) {
  return (await countFriends(connection, a)) < FRIEND_LIMIT && (await countFriends(connection, b)) < FRIEND_LIMIT;
}

async function acceptRow(connection, a, b, now) {
  const [lo, hi] = pair(a, b);
  await connection.execute(
    "UPDATE friendships SET status = 'accepted', accepted_at = ? WHERE user_lo = ? AND user_hi = ?", [sqlTime(now), lo, hi]);
}

// --- lookups -------------------------------------------------------------------------------------------------------

// The account named <username> (the users table's collation: case-insensitive), or null.
async function findUserByName(username, { db = getDB() } = {}) {
  if (typeof username !== 'string' || username.trim() === '') return null;
  const [rows] = await db.execute('SELECT user_id, username, is_guest FROM users WHERE username = ? LIMIT 1', [username.trim()]);
  return rows[0] ? { user_id: Number(rows[0].user_id), username: String(rows[0].username), guest: Number(rows[0].is_guest) === 1 } : null;
}

// --- requests ------------------------------------------------------------------------------------------------------

// fromId asks toId. Returns {status: 'pending' | 'accepted'} or {error}: 'gone' (fromId has no account), 'guest' (fromId
// is a guest), 'not_found' (no such account, or a guest), 'self', 'already_friends', 'already_asked', 'blocked' (a
// block either way), 'limit' (either side at FRIEND_LIMIT, or fromId at OUTGOING_LIMIT requests out). When toId had
// already asked fromId, the two requests meet: the row is accepted (the friend cap still applies).
async function sendFriendRequest(fromId, toId, { db = getDB(), now = Date.now() } = {}) {
  if (fromId === toId) return { error: 'self' };
  return inTransaction(db, async (c) => {
    const users = await lockUsers(c, fromId, toId);
    const me = users.get(fromId);
    const them = users.get(toId);
    if (!me) return { error: 'gone' };
    if (me.guest) return { error: 'guest' };
    if (!them || them.guest) return { error: 'not_found' };
    if (await hasBlockEitherWay(c, fromId, toId)) return { error: 'blocked' };
    const row = await friendshipRow(c, fromId, toId, { lock: true });
    if (row && row.status === 'accepted') return { error: 'already_friends' };
    if (row && row.requester_id === fromId) return { error: 'already_asked' };
    if (row) {
      if (!(await bothUnderCap(c, fromId, toId))) return { error: 'limit' };
      await acceptRow(c, fromId, toId, now);
      return { status: 'accepted' };
    }
    if (!(await bothUnderCap(c, fromId, toId)) || (await countOutgoing(c, fromId)) >= OUTGOING_LIMIT) return { error: 'limit' };
    const [lo, hi] = pair(fromId, toId);
    await c.execute(
      "INSERT INTO friendships (user_lo, user_hi, requester_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
      [lo, hi, fromId, sqlTime(now)]);
    return { status: 'pending' };
  });
}

// uid accepts fromId's request. Returns {status: 'accepted'} or {error}: 'gone', 'guest', 'no_request' (no pending
// request from fromId), 'limit' (either side at FRIEND_LIMIT).
async function acceptFriendRequest(uid, fromId, { db = getDB(), now = Date.now() } = {}) {
  if (uid === fromId) return { error: 'no_request' };
  return inTransaction(db, async (c) => {
    const users = await lockUsers(c, uid, fromId);
    const me = users.get(uid);
    if (!me) return { error: 'gone' };
    if (me.guest) return { error: 'guest' };
    const row = await friendshipRow(c, uid, fromId, { lock: true });
    if (!row || row.status !== 'pending' || row.requester_id !== fromId) return { error: 'no_request' };
    if (!(await bothUnderCap(c, uid, fromId))) return { error: 'limit' };
    await acceptRow(c, uid, fromId, now);
    return { status: 'accepted' };
  });
}

// uid declines fromId's request: the row goes, if there is one. Idempotent. Returns whether a row went.
async function declineFriendRequest(uid, fromId, { db = getDB() } = {}) {
  if (uid === fromId) return false;
  const [lo, hi] = pair(uid, fromId);
  const [r] = await db.execute(
    "DELETE FROM friendships WHERE user_lo = ? AND user_hi = ? AND status = 'pending' AND requester_id = ?", [lo, hi, fromId]);
  return r.affectedRows > 0;
}

// uid ends a friendship with otherId, or cancels uid's own request to them. Idempotent; a request from otherId stays
// (declining it is the other route). Returns whether a row went.
async function removeFriend(uid, otherId, { db = getDB() } = {}) {
  if (uid === otherId) return false;
  const [lo, hi] = pair(uid, otherId);
  const [r] = await db.execute(
    "DELETE FROM friendships WHERE user_lo = ? AND user_hi = ? AND (status = 'accepted' OR requester_id = ?)", [lo, hi, uid]);
  return r.affectedRows > 0;
}

// --- mutes and blocks ----------------------------------------------------------------------------------------------

// uid mutes or blocks otherId: uid's row for them, replacing any earlier kind. A block also deletes the pair's
// friendship row. Returns {ok: true, endedFriendship} or {error}: 'gone' (uid has no account), 'not_found' (otherId has
// none), 'self'.
async function setBlock(uid, otherId, kind, { db = getDB(), now = Date.now() } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
  if (uid === otherId) return { error: 'self' };
  return inTransaction(db, async (c) => {
    const users = await lockUsers(c, uid, otherId);
    if (!users.has(uid)) return { error: 'gone' };
    if (!users.has(otherId)) return { error: 'not_found' };
    await c.execute(
      `INSERT INTO user_blocks (user_id, other_id, kind, created_at) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE kind = VALUES(kind), created_at = VALUES(created_at)`,
      [uid, otherId, kind, sqlTime(now)]);
    let endedFriendship = false;
    if (kind === 'block') {
      const [lo, hi] = pair(uid, otherId);
      const [r] = await c.execute('DELETE FROM friendships WHERE user_lo = ? AND user_hi = ?', [lo, hi]);
      endedFriendship = r.affectedRows > 0;
    }
    return { ok: true, endedFriendship };
  });
}

// uid's row for otherId goes (unmute or unblock). Idempotent. Returns whether a row went.
async function removeBlock(uid, otherId, { db = getDB() } = {}) {
  const [r] = await db.execute('DELETE FROM user_blocks WHERE user_id = ? AND other_id = ?', [uid, otherId]);
  return r.affectedRows > 0;
}

// Whether a and b are accepted friends with no block either way, with b's username: {friends, blocked, username}.
// username is null when b has no account.
async function friendRelation(a, b, { db = getDB() } = {}) {
  const [rows] = await db.execute('SELECT username FROM users WHERE user_id = ? LIMIT 1', [b]);
  const username = rows[0] ? String(rows[0].username) : null;
  if (!username || a === b) return { friends: false, blocked: false, username };
  const row = await friendshipRow(db, a, b);
  return { friends: !!row && row.status === 'accepted', blocked: await hasBlockEitherWay(db, a, b), username };
}

// Whether a block (not a mute) stands between a and b, either way.
async function blockedEitherWay(a, b, { db = getDB() } = {}) {
  return hasBlockEitherWay(db, a, b);
}

// Every account with a user_blocks row either way with uid, mute or block (the game server's emote filter, spec
// 2.5), ascending. A deleted account has none (the rows cascade).
async function mutedUserIds(uid, { db = getDB() } = {}) {
  const [rows] = await db.execute(
    'SELECT other_id AS id FROM user_blocks WHERE user_id = ? UNION SELECT user_id AS id FROM user_blocks WHERE other_id = ?',
    [uid, uid]);
  return [...new Set(rows.map((r) => Number(r.id)))].sort((x, y) => x - y);
}

// uid's own mute and block rows: [{user_id, username, kind}], by username then id.
async function blockedRows(uid, { db = getDB() } = {}) {
  const [rows] = await db.execute(
    `SELECT b.other_id, u.username, b.kind FROM user_blocks b JOIN users u ON u.user_id = b.other_id
      WHERE b.user_id = ?`, [uid]);
  return rows.map((r) => ({ user_id: Number(r.other_id), username: String(r.username), kind: String(r.kind) }))
    .sort(byName);
}

function byName(x, y) {
  const a = x.username.toLowerCase();
  const b = y.username.toLowerCase();
  if (a !== b) return a < b ? -1 : 1;
  return x.user_id - y.user_id;
}

function byAt(x, y) {
  return x.at - y.at || x.user_id - y.user_id;
}

// uid's accepted friends, the ids: whose views show uid as a friend.
async function friendIds(uid, { db = getDB() } = {}) {
  const [rows] = await db.execute(
    `SELECT user_hi AS id FROM friendships WHERE user_lo = ? AND status = 'accepted'
     UNION ALL SELECT user_lo AS id FROM friendships WHERE user_hi = ? AND status = 'accepted'`, [uid, uid]);
  return rows.map((r) => Number(r.id));
}

// The database half of uid's social view (spec 2.2): {friends: [{user_id, username, push?}], incoming: [{user_id,
// username, at}], outgoing: [...], blocked: [{user_id, username, kind}]}. Friends and blocked by username; requests
// oldest first. push (RJ 497): the push providers that friend's phones are registered with (storage/push.js), left out
// for a friend with none; the social hub (src/social/hub.js) makes `notify` of it, and adds presence and invites.
async function socialRows(uid, { db = getDB() } = {}) {
  const phones = (friend) => `(SELECT GROUP_CONCAT(DISTINCT c.push_provider) FROM user_credentials c
        WHERE f.status = 'accepted' AND c.user_id = ${friend} AND c.push_address IS NOT NULL AND c.revoked_at IS NULL)`;
  const [rows] = await db.execute(
    `SELECT f.user_hi AS other, f.requester_id, f.status, CAST(f.created_at AS CHAR) AS created_at, u.username,
            ${phones('f.user_hi')} AS push
       FROM friendships f JOIN users u ON u.user_id = f.user_hi WHERE f.user_lo = ?
     UNION ALL
     SELECT f.user_lo AS other, f.requester_id, f.status, CAST(f.created_at AS CHAR) AS created_at, u.username,
            ${phones('f.user_lo')} AS push
       FROM friendships f JOIN users u ON u.user_id = f.user_lo WHERE f.user_hi = ?`,
    [uid, uid]);
  const friends = [];
  const incoming = [];
  const outgoing = [];
  for (const r of rows) {
    const entry = { user_id: Number(r.other), username: String(r.username) };
    if (r.status === 'accepted') friends.push(r.push ? { ...entry, push: String(r.push).split(',').sort() } : entry);
    else if (Number(r.requester_id) === uid) outgoing.push({ ...entry, at: secFromSql(r.created_at) });
    else incoming.push({ ...entry, at: secFromSql(r.created_at) });
  }
  return {
    friends: friends.sort(byName),
    incoming: incoming.sort(byAt),
    outgoing: outgoing.sort(byAt),
    blocked: await blockedRows(uid, { db }),
  };
}

module.exports = {
  FRIEND_LIMIT, OUTGOING_LIMIT, BLOCK_KINDS: KINDS,
  findUserByName, sendFriendRequest, acceptFriendRequest, declineFriendRequest, removeFriend,
  setBlock, removeBlock, friendRelation, blockedEitherWay, mutedUserIds, blockedRows, friendIds, socialRows,
};
