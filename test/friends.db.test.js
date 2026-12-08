'use strict';
// RJ 496 against a real database built from migrations/ (Wobble Planet specs/friends.md, 2.4): 0012's two tables, their
// keys, foreign keys and checks; the pair rows; two requests meeting (in parallel too); the caps; a block ending the
// friendship; the mute list; the cascade on an account's delete (by every user column), on a raw delete and on the
// guest cull; and the routes end to end over the real store. Runs only with RJ_TEST_DB set (see migrate.db.test.js);
// this file uses its own database, <name>_friends. The dev scrub's handling of the tables is graded by
// ops/db/test/scrub_snapshot.sh.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { migrate } = require('../src/migrate');
const { initDB, getDB } = require('../src/db');
const { createPublicApp, createInternalApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const friends = require('../src/storage/friends');
const { deleteUser, USER_TABLES } = require('../src/storage/users');
const { createGuestCull } = require('../src/guests/cull');
const { createSocialHub } = require('../src/social/hub');
const { SESSION_KEY, LOBBY_MASTER_KEY, FP_A, ENV, makeRegistry, quietLogger, lobbyKey } = require('./match_fixture');

const URL_ENV = process.env.RJ_TEST_DB;
const skip = URL_ENV ? false : 'RJ_TEST_DB is not set';
const ctx = {};
let seq = 0;

test.before(async () => {
  if (skip) return;
  const mysql = require('mysql2/promise');
  const url = new URL(URL_ENV);
  const base = decodeURIComponent(url.pathname.replace(/^\//, ''));
  assert.match(base, /test/, 'RJ_TEST_DB must name a database containing "test": it is dropped');
  const name = `${base}_friends`;
  const auth = { host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  const admin = await mysql.createConnection({ ...auth, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  // latin1, as the box's databases are: the two new tables are utf8mb4 beside them.
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET latin1`);
  const c = await mysql.createConnection({ ...auth, database: name, multipleStatements: true });
  const r = await migrate(c, { log: () => {} });
  assert.ok(r.applied.includes('0012_friends.sql'), r.applied.join(', '));
  ctx.conn = c;
  ctx.admin = admin;
  ctx.name = name;
  initDB({ ...auth, database: name });

  ctx.lines = [];
  ctx.restore = [];
  for (const m of ['log', 'warn', 'error']) {
    const orig = console[m];
    console[m] = (...a) => ctx.lines.push(a.join(' '));
    ctx.restore.push(() => { console[m] = orig; });
  }
  ctx.m = makeRegistry({ logger: quietLogger() });
  ctx.view = ctx.m.view;
  const remote = createRemoteConfig({ env: 'dev', url: null, log: { info() {}, warn() {}, error() {} } });
  remote._set(ctx.view);
  ctx.social = createSocialHub({ presenceOf: ctx.m.reg.presenceOf, now: () => ctx.m.clock.t, logger: quietLogger(), epoch: 'db' });
  ctx.m.reg.onPresence(ctx.social.presenceChanged);
  ctx.pub = await new Promise((resolve) => {
    const app = createPublicApp(null, { v1: { env: { ...ENV, SESSION_KEY }, remote, now: () => ctx.m.clock.t, match: ctx.m.reg, social: ctx.social } });
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  ctx.int = await new Promise((resolve) => {
    const app = createInternalApp({ env: { LOBBY_MASTER_KEY }, match: ctx.m.reg });
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
});

test.after(async () => {
  if (skip) return;
  for (const r of ctx.restore) r();
  ctx.pub.close();
  ctx.int.close();
  await getDB().end();
  await ctx.conn.end();
  await ctx.admin.query(`DROP DATABASE IF EXISTS \`${ctx.name}\``);
  await ctx.admin.end();
});

async function q(sql, params = []) {
  const [rows] = await getDB().query(sql, params);
  return rows;
}

// A new account (or guest) straight into users. Resolves its id.
async function user(prefix = 'pilot', { guest = false } = {}) {
  const n = ++seq;
  const name = `${prefix}_${n}`;
  const [r] = await getDB().query('INSERT INTO users (username, email, password, is_guest) VALUES (?, ?, ?, ?)',
    [name, guest ? null : `${name.toLowerCase()}@example.test`, guest ? null : 'x', guest ? 1 : 0]);
  return r.insertId;
}

async function users(prefix, count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(await user(prefix));
  return out;
}

const rowOf = async (a, b) => (await q(
  'SELECT user_lo, user_hi, requester_id, status, accepted_at IS NOT NULL AS acc FROM friendships WHERE user_lo = ? AND user_hi = ?',
  a < b ? [a, b] : [b, a]))[0] || null;
const count = async (table) => Number((await q(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);

function headers(uid) {
  const h = {
    'X-RJ-Api': '1', 'X-RJ-Build': '1', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
    'X-RJ-Platform': 'android', 'X-RJ-Install': `install-${uid}`,
  };
  h.Authorization = `Bearer ${signSession({ uid, env: 'dev', nowSec: Math.floor(ctx.m.clock.t / 1000), keyHex: SESSION_KEY }).token}`;
  return h;
}

async function call(method, urlPath, uid, body) {
  const init = { method, headers: headers(uid) };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(`http://127.0.0.1:${ctx.pub.address().port}${urlPath}`, init);
  return { status: r.status, body: await r.json() };
}

const code = (r) => (r.body.result === 'error' ? r.body.error.code : r.body.result);

test('0012: friendships and user_blocks with users.user_id\'s exact type, their keys, cascading foreign keys and checks; and it runs again cleanly', { skip }, async () => {
  const [[u]] = await ctx.conn.query(
    "SELECT COLUMN_TYPE AS t FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'user_id'");
  const cols = async (t) => (await ctx.conn.query(
    `SELECT COLUMN_NAME AS c, COLUMN_TYPE AS t, IS_NULLABLE AS n FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [t]))[0].map((x) => [x.c, x.t, x.n]);
  assert.deepEqual(await cols('friendships'), [
    ['user_lo', u.t, 'NO'], ['user_hi', u.t, 'NO'], ['requester_id', u.t, 'NO'], ['status', "enum('pending','accepted')", 'NO'],
    ['created_at', 'datetime(3)', 'NO'], ['accepted_at', 'datetime(3)', 'YES'],
  ]);
  assert.deepEqual(await cols('user_blocks'), [
    ['user_id', u.t, 'NO'], ['other_id', u.t, 'NO'], ['kind', "enum('mute','block')", 'NO'], ['created_at', 'datetime(3)', 'NO'],
  ]);
  const keys = async (t) => (await ctx.conn.query(
    `SELECT INDEX_NAME AS k, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? GROUP BY INDEX_NAME ORDER BY INDEX_NAME`, [t]))[0].map((x) => [x.k, x.cols]);
  assert.deepEqual(await keys('friendships'), [
    ['ix_friendships_requester_id', 'requester_id'], ['ix_friendships_user_hi', 'user_hi'], ['PRIMARY', 'user_lo,user_hi'],
  ]);
  assert.deepEqual(await keys('user_blocks'), [['ix_user_blocks_other_id', 'other_id'], ['PRIMARY', 'user_id,other_id']]);
  const [fks] = await ctx.conn.query(
    `SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS c, REFERENCED_TABLE_NAME AS r, DELETE_RULE AS d FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME IN ('friendships', 'user_blocks') ORDER BY CONSTRAINT_NAME`);
  assert.deepEqual(fks.map((x) => [x.t, x.c, x.r, x.d]), [
    ['friendships', 'fk_friendships_requester_id', 'users', 'CASCADE'],
    ['friendships', 'fk_friendships_user_hi', 'users', 'CASCADE'],
    ['friendships', 'fk_friendships_user_lo', 'users', 'CASCADE'],
    ['user_blocks', 'fk_user_blocks_other_id', 'users', 'CASCADE'],
    ['user_blocks', 'fk_user_blocks_user_id', 'users', 'CASCADE'],
  ]);
  const [[cs]] = await ctx.conn.query(
    "SELECT CHARACTER_SET_NAME AS cs FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'friendships' AND COLUMN_NAME = 'status'");
  assert.equal(cs.cs, 'utf8mb4');

  const [a, b, c] = [await user('ck'), await user('ck'), await user('ck')];
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const refused = async (sql, params) => {
    await assert.rejects(ctx.conn.query(sql, params), /CONSTRAINT|constraint/, sql);
  };
  const ins = "INSERT INTO friendships (user_lo, user_hi, requester_id, status, created_at) VALUES (?, ?, ?, 'pending', NOW(3))";
  await refused(ins, [hi, lo, lo]);
  await refused(ins, [lo, lo, lo]);
  await refused(ins, [lo, hi, c]);
  await refused("INSERT INTO user_blocks (user_id, other_id, kind, created_at) VALUES (?, ?, 'mute', NOW(3))", [a, a]);
  await assert.rejects(ctx.conn.query(ins, [lo, 99999999, lo]), /foreign key/i);
  await ctx.conn.query(ins, [lo, hi, hi]);
  await ctx.conn.query('DELETE FROM friendships WHERE user_lo = ?', [lo]);

  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0012_friends.sql'), 'utf8');
  await ctx.conn.query(sql);
  assert.equal((await cols('friendships')).length, 6);
  assert.equal((await cols('user_blocks')).length, 4);
});

test('requests: one row per pair (lo < hi), pending; asking again is refused; asking back meets it (accepted, accepted_at)', { skip }, async () => {
  const [a, b] = [await user('rq'), await user('rq')];
  assert.deepEqual(await friends.sendFriendRequest(b, a), { status: 'pending' });
  assert.deepEqual(await rowOf(a, b), { user_lo: Math.min(a, b), user_hi: Math.max(a, b), requester_id: b, status: 'pending', acc: 0 });
  assert.deepEqual(await friends.sendFriendRequest(b, a), { error: 'already_asked' });
  assert.deepEqual(await friends.acceptFriendRequest(b, a), { error: 'no_request' }, 'not their own');
  assert.deepEqual(await friends.sendFriendRequest(a, b), { status: 'accepted' });
  assert.deepEqual(await rowOf(a, b), { user_lo: Math.min(a, b), user_hi: Math.max(a, b), requester_id: b, status: 'accepted', acc: 1 });
  assert.deepEqual(await friends.sendFriendRequest(a, b), { error: 'already_friends' });
  assert.deepEqual(await friends.sendFriendRequest(a, a), { error: 'self' });
  assert.deepEqual(await friends.sendFriendRequest(a, 99999999), { error: 'not_found' });
  assert.deepEqual(await friends.sendFriendRequest(99999999, a), { error: 'gone' });
  const g = await user('rqg', { guest: true });
  assert.deepEqual(await friends.sendFriendRequest(a, g), { error: 'not_found' });
  assert.deepEqual(await friends.sendFriendRequest(g, a), { error: 'guest' });

  const [c, d] = [await user('rq'), await user('rq')];
  await friends.sendFriendRequest(c, d);
  assert.deepEqual(await friends.acceptFriendRequest(d, c), { status: 'accepted' });
  assert.equal((await rowOf(c, d)).acc, 1);
  assert.deepEqual(await friends.acceptFriendRequest(d, c), { error: 'no_request' });
  assert.equal(await friends.removeFriend(c, d), true);
  assert.equal(await friends.removeFriend(c, d), false);
  await friends.sendFriendRequest(c, d);
  assert.equal(await friends.removeFriend(d, c), false, 'the asked cannot cancel: they decline');
  assert.equal(await friends.declineFriendRequest(c, d), false, 'the asker cannot decline');
  assert.equal(await friends.declineFriendRequest(d, c), true);
  assert.equal(await rowOf(c, d), null);
});

test('requests crossing in parallel: one pending, one accepted, one row, every time', { skip }, async () => {
  for (let i = 0; i < 8; i++) {
    const [a, b] = [await user('par'), await user('par')];
    const r = await Promise.all([friends.sendFriendRequest(a, b), friends.sendFriendRequest(b, a)]);
    assert.deepEqual(r.map((x) => x.status).sort(), ['accepted', 'pending'], JSON.stringify(r));
    assert.equal((await rowOf(a, b)).status, 'accepted');
    assert.equal(Number((await q('SELECT COUNT(*) AS n FROM friendships WHERE user_lo = ? AND user_hi = ?', [Math.min(a, b), Math.max(a, b)]))[0].n), 1);
  }
});

test('caps: 100 friends either side refuses a request, the meeting and the accept; 50 requests out refuses the 51st', { skip }, async () => {
  const full = await user('full');
  const many = await users('many', 100);
  await q(`INSERT INTO friendships (user_lo, user_hi, requester_id, status, created_at, accepted_at) VALUES ${many.map(() => "(?, ?, ?, 'accepted', NOW(3), NOW(3))").join(', ')}`,
    many.flatMap((m) => [Math.min(full, m), Math.max(full, m), m]));
  const x = await user('cap');
  assert.deepEqual(await friends.sendFriendRequest(x, full), { error: 'limit' });
  assert.deepEqual(await friends.sendFriendRequest(full, x), { error: 'limit' });
  await friends.removeFriend(full, many[0]);
  assert.deepEqual(await friends.sendFriendRequest(x, full), { status: 'pending' }, 'at 99, room');
  await friends.sendFriendRequest(full, many[0]);
  assert.deepEqual(await friends.acceptFriendRequest(many[0], full), { status: 'accepted' }, 'back at 100');
  assert.deepEqual(await friends.acceptFriendRequest(full, x), { error: 'limit' });
  assert.deepEqual(await friends.sendFriendRequest(full, x), { error: 'limit' }, 'the requests would meet, but full is full');
  assert.equal((await rowOf(full, x)).status, 'pending');

  const asker = await user('asker');
  const targets = await users('tgt', 51);
  for (const t of targets.slice(0, 50)) assert.equal((await friends.sendFriendRequest(asker, t)).status, 'pending');
  assert.deepEqual(await friends.sendFriendRequest(asker, targets[50]), { error: 'limit' });
  assert.equal((await friends.sendFriendRequest(targets[50], asker)).status, 'pending', 'requests in do not count');
  assert.equal((await friends.sendFriendRequest(asker, targets[50])).status, 'accepted', 'meeting one is no new request out');
});

test('mutes and blocks: a block ends the friendship or a request either way, a mute does not; a new kind replaces; the mute list both ways', { skip }, async () => {
  const [a, b, c, d] = [await user('blk'), await user('blk'), await user('blk'), await user('blk')];
  await friends.sendFriendRequest(a, b);
  await friends.sendFriendRequest(b, a);
  await friends.sendFriendRequest(c, a);
  assert.deepEqual(await friends.setBlock(a, b, 'mute'), { ok: true, endedFriendship: false });
  assert.equal((await rowOf(a, b)).status, 'accepted');
  assert.deepEqual(await friends.friendRelation(a, b), { friends: true, blocked: false, username: (await q('SELECT username FROM users WHERE user_id = ?', [b]))[0].username });
  assert.deepEqual(await friends.setBlock(a, b, 'block'), { ok: true, endedFriendship: true });
  assert.equal(await rowOf(a, b), null);
  assert.deepEqual((await q('SELECT kind FROM user_blocks WHERE user_id = ? AND other_id = ?', [a, b])).map((r) => r.kind), ['block']);
  assert.equal(await friends.blockedEitherWay(b, a), true);
  assert.equal((await friends.friendRelation(b, a)).blocked, true);
  assert.deepEqual(await friends.sendFriendRequest(b, a), { error: 'blocked' });
  assert.deepEqual(await friends.setBlock(c, a, 'block'), { ok: true, endedFriendship: true }, 'the blocker\'s own request');
  assert.deepEqual(await friends.setBlock(a, a, 'block'), { error: 'self' });
  assert.deepEqual(await friends.setBlock(a, 99999999, 'block'), { error: 'not_found' });
  assert.deepEqual(await friends.setBlock(99999999, a, 'mute'), { error: 'gone' });
  await friends.setBlock(d, a, 'mute');
  assert.deepEqual(await friends.mutedUserIds(a), [b, c, d].sort((x, y) => x - y));
  assert.deepEqual(await friends.mutedUserIds(d), [a]);
  assert.equal(await friends.removeBlock(a, b), true);
  assert.equal(await friends.removeBlock(a, b), false);
  assert.equal(await friends.blockedEitherWay(a, b), false);
  assert.deepEqual(await friends.mutedUserIds(b), []);
});

test('socialRows: friends and blocked by username (any case) then id; requests in and out oldest first, in unix seconds', { skip }, async () => {
  const me = await user('me');
  const ids = [];
  for (const n of ['zeta', 'Alpha', 'beta']) {
    const [r] = await getDB().query('INSERT INTO users (username, email, password) VALUES (?, ?, ?)', [`${n}_${++seq}`, `${n}_${seq}@example.test`, 'x']);
    ids.push(r.insertId);
  }
  const [zeta, alpha, beta] = ids;
  for (const f of [zeta, alpha]) {
    await friends.sendFriendRequest(me, f);
    await friends.acceptFriendRequest(f, me);
  }
  const t0 = Date.UTC(2026, 11, 7, 12, 0, 0);
  await friends.sendFriendRequest(me, beta, { now: t0 + 5000 });
  const [in1, in2] = [await user('in'), await user('in')];
  await friends.sendFriendRequest(in2, me, { now: t0 + 1000 });
  await friends.sendFriendRequest(in1, me, { now: t0 + 2000 });
  await friends.setBlock(me, in1, 'mute');
  await friends.setBlock(me, zeta, 'mute');
  const rows = await friends.socialRows(me);
  const name = (id) => (rows.friends.concat(rows.incoming, rows.outgoing, rows.blocked).find((x) => x.user_id === id) || {}).username;
  assert.deepEqual(rows.friends.map((f) => f.user_id), [alpha, zeta]);
  assert.deepEqual(rows.outgoing, [{ user_id: beta, username: name(beta), at: t0 / 1000 + 5 }]);
  assert.deepEqual(rows.incoming, [{ user_id: in2, username: name(in2), at: t0 / 1000 + 1 }, { user_id: in1, username: name(in1), at: t0 / 1000 + 2 }]);
  assert.deepEqual(rows.blocked.map((x) => [x.user_id, x.kind]), [[in1, 'mute'], [zeta, 'mute']]);
  assert.deepEqual(await friends.blockedRows(me), rows.blocked);
  assert.equal((await friends.findUserByName(name(alpha).toUpperCase())).user_id, alpha);
  assert.equal(await friends.findUserByName('  '), null);
});

test('the cascade: deleteUser takes every row naming the account in any user column; a raw delete and the guest cull do too', { skip }, async () => {
  assert.deepEqual(USER_TABLES.filter((t) => ['friendships', 'user_blocks'].includes(t.table)).map((t) => [t.table, t.columns]), [
    ['user_blocks', ['user_id', 'other_id']], ['friendships', ['user_lo', 'user_hi']],
  ]);
  const [lo, mid, hi, keep] = [await user('cas'), await user('cas'), await user('cas'), await user('cas')];
  await friends.sendFriendRequest(lo, mid);
  await friends.acceptFriendRequest(mid, lo);
  await friends.sendFriendRequest(hi, mid);
  await friends.sendFriendRequest(lo, keep);
  await friends.acceptFriendRequest(keep, lo);
  await friends.setBlock(mid, keep, 'mute');
  await friends.setBlock(keep, mid, 'block');
  await friends.setBlock(lo, keep, 'mute');
  const naming = async (uid) => Number((await q(
    'SELECT (SELECT COUNT(*) FROM friendships WHERE user_lo = ? OR user_hi = ? OR requester_id = ?) + (SELECT COUNT(*) FROM user_blocks WHERE user_id = ? OR other_id = ?) AS n',
    [uid, uid, uid, uid, uid]))[0].n);
  assert.equal(await naming(mid), 4, 'the measurement: mid is user_hi of one pair, user_lo or hi of another, and in two block rows');
  assert.equal(await deleteUser(mid), true);
  assert.equal(await naming(mid), 0);
  assert.equal(await naming(lo), 2, 'lo keeps its friendship with keep and its mute');

  // A raw delete of the users row: the foreign keys.
  await q('DELETE FROM users WHERE user_id = ?', [keep]);
  assert.equal(await naming(keep), 0);
  assert.equal(await naming(lo), 0);

  // The cull: an idle guest who muted an account and was blocked by another.
  const g = await user('cullg', { guest: true });
  const [x, y] = [await user('cull'), await user('cull')];
  await friends.setBlock(g, x, 'mute');
  await friends.setBlock(y, g, 'block');
  assert.equal(await naming(g), 2);
  await q('UPDATE users SET last_login = NOW() - INTERVAL 30 DAY, created_date = NOW() - INTERVAL 30 DAY WHERE is_guest = 1');
  const told = [];
  const cull = createGuestCull({ config: () => ctx.view, match: ctx.m.reg, social: { userDeleted: (uid) => told.push(uid) }, logger: quietLogger(), batch: 1000 });
  const r = await cull.sweep();
  assert.ok(r.culled >= 1);
  assert.equal(await naming(g), 0);
  assert.ok(told.includes(g), 'the hub is told');
  assert.deepEqual(await friends.mutedUserIds(y), []);
});

test('end to end over the real store: a request by name, the poll woken by the accept, an invite, join_user {friend}, a block, the mute list', { skip }, async () => {
  const a = await user('E2e');
  const b = await user('E2e');
  const bName = (await q('SELECT username FROM users WHERE user_id = ?', [b]))[0].username;
  const aName = (await q('SELECT username FROM users WHERE user_id = ?', [a]))[0].username;
  assert.deepEqual((await call('POST', '/v1/friends/requests', a, { username: bName.toLowerCase() })).body, { result: 'ok', data: { status: 'pending' } });
  assert.equal(code(await call('POST', '/v1/friends/requests', a, { username: 'no_such_pilot' })), 'USER_NOT_FOUND');
  const first = (await call('GET', '/v1/me/social', a)).body.data;
  assert.deepEqual(first.outgoing.map((x) => x.user_id), [b]);
  const held = call('GET', `/v1/me/social?since=${encodeURIComponent(first.version)}&wait=25`, a);
  for (let i = 0; i < 100 && !ctx.social.held.has(a); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctx.social.held.has(a), true, 'the measurement: held');
  assert.equal(code(await call('POST', `/v1/friends/requests/${a}/accept`, b, {})), 'ok');
  const woke = (await held).body.data;
  assert.deepEqual(woke.friends, [{ user_id: b, username: bName, presence: 'offline' }]);
  assert.deepEqual(woke.outgoing, []);

  const inv = (await call('POST', `/v1/friends/${b}/invite`, a, {})).body.data.invite;
  assert.equal(inv.expires_in, 60);
  const bView = (await call('GET', '/v1/me/social', b)).body.data;
  assert.deepEqual(bView.invites, [{ id: inv.id, from: { user_id: a, username: aName }, expires_in: 60 }]);
  assert.deepEqual(bView.friends, [{ user_id: a, username: aName, presence: 'online' }], 'a polled just now');

  const f = await call('POST', '/v1/match/join', b, { mode: 'join_user', friend: a });
  assert.equal(f.status, 202, JSON.stringify(f.body));
  assert.equal(f.body.queued.kind, 'follow');
  assert.deepEqual((await call('GET', '/v1/me/social', b)).body.data.invites, [], 'following dropped the invite');

  assert.equal(code(await call('POST', '/v1/blocks', a, { user_id: b, kind: 'block' })), 'ok');
  assert.equal(await rowOf(a, b), null);
  assert.equal(code(await call('GET', `/v1/queue/${f.body.queued.ticket}`, b)), 'QUEUE_TICKET_INVALID');
  assert.equal(code(await call('POST', '/v1/match/join', b, { mode: 'join_user', friend: a })), 'NOT_FRIENDS');
  assert.deepEqual((await call('GET', '/v1/me/blocks', a)).body.data, { blocked: [{ user_id: b, username: bName, kind: 'block' }] });

  const id = 'b'.repeat(24);
  const r = await fetch(`http://127.0.0.1:${ctx.int.address().port}/internal/v1/users/${b}/mutes`, {
    headers: { 'X-RJ-Lobby': id, 'X-RJ-Lobby-Key': lobbyKey(id), 'X-RJ-Wire': '17' },
  });
  assert.deepEqual(await r.json(), { result: 'ok', data: { user_id: b, muted_user_ids: [a] } });

  const g = await user('E2eg', { guest: true });
  assert.equal(code(await call('GET', '/v1/me/social', g)), 'ACCOUNT_REQUIRED');
  assert.equal(code(await call('POST', '/v1/blocks', g, { user_id: a, kind: 'mute' })), 'ok', 'a guest mutes');
  assert.deepEqual((await call('GET', '/v1/me/blocks', g)).body.data.blocked.map((x) => x.user_id), [a]);
});
