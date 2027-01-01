'use strict';
// RJ 497 against a real database built from migrations/ (Wobble Planet specs/push.md, 2.1, 2.5): 0014's columns; an
// address kept on a live credential only, in place of its old one and off any other; a revoke, an off and an account's
// delete each leaving none (a revoke racing registrations too); a dead address dropped, unless it was registered
// since; what the social view reads of them; the two routes over the real store; and no address in an error or a log
// line. Runs only with RJ_TEST_DB set (see migrate.db.test.js); this file uses its own database, <name>_push.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { migrate } = require('../src/migrate');
const { initDB, getDB } = require('../src/db');
const { createPublicApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const { issueCredential, revokeCredential } = require('../src/auth/credentials');
const { createSocialHub } = require('../src/social/hub');
const { createPush } = require('../src/push');
const push = require('../src/storage/push');
const friends = require('../src/storage/friends');
const { deleteUser } = require('../src/storage/users');
const { SESSION_KEY, FP_A, ENV, makeRegistry, quietLogger } = require('./match_fixture');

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
  const name = `${base}_push`;
  const auth = {
    host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  ctx.admin = await mysql.createConnection({ ...auth, multipleStatements: true });
  await ctx.admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  // latin1, as the box's databases are.
  await ctx.admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET latin1`);
  ctx.conn = await mysql.createConnection({ ...auth, database: name, multipleStatements: true });
  const r = await migrate(ctx.conn, { log: () => {} });
  assert.ok(r.applied.includes('0014_push.sql'), r.applied.join(', '));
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
  Object.assign(ctx.m.view.flags, { friends: true, push: true });
  const remote = createRemoteConfig({ env: 'dev', url: null, log: { info() {}, warn() {}, error() {} } });
  remote._set(ctx.m.view);
  const sender = { send: async () => ({ outcome: 'sent' }) };
  ctx.push = createPush({ config: () => remote.current(), senders: { fcm: sender }, tagOf: () => 'tag', now: () => ctx.m.clock.t });
  ctx.social = createSocialHub({
    presenceOf: ctx.m.reg.presenceOf, now: () => ctx.m.clock.t, logger: quietLogger(), epoch: 'db', push: ctx.push,
  });
  ctx.pub = await new Promise((resolve) => {
    const app = createPublicApp(null, { v1: {
      env: { ...ENV, SESSION_KEY }, remote, now: () => ctx.m.clock.t, match: ctx.m.reg, social: ctx.social, push: ctx.push,
    } });
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
});

test.after(async () => {
  if (skip) return;
  for (const r of ctx.restore) r();
  ctx.pub.close();
  await getDB().end();
  await ctx.conn.end();
  await ctx.admin.query(`DROP DATABASE IF EXISTS \`${ctx.name}\``);
  await ctx.admin.end();
});

async function user() {
  const n = `push_${++seq}`;
  const [r] = await ctx.conn.query('INSERT INTO users (username, email, password) VALUES (?, ?, ?)', [n, `${n}@example.test`, 'x']);
  return Number(r.insertId);
}

// A new device of <userId>'s: {userId, token}.
async function device(userId) {
  const c = await issueCredential(getDB(), { userId, platform: 'android', installId: `install-${++seq}` });
  return { userId, token: c.token };
}

const address = () => `fid_${++seq}-:${'x'.repeat(20)}`;
const rowsOf = async (userId) => (await ctx.conn.query(
  `SELECT push_provider AS provider, push_address AS address, CAST(push_at AS CHAR) AS at, revoked_at IS NOT NULL AS revoked
     FROM user_credentials WHERE user_id = ? ORDER BY id`, [userId]))[0];
const addresses = async (userId) => (await rowsOf(userId)).map((r) => r.address);
const NONE = { provider: null, address: null, at: null };

test('0014: three columns, NULL by default, the address unique and matched exactly; running it again changes nothing', { skip }, async () => {
  const cols = async () => (await ctx.conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLLATION_NAME AS coll
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'user_credentials' AND COLUMN_NAME LIKE 'push%'
      ORDER BY ORDINAL_POSITION`, [ctx.name]))[0].map((r) => [r.name, r.type, r.nullable, r.dflt === 'NULL' ? null : r.dflt, r.coll]);
  const want = [
    ['push_provider', "enum('fcm','apns')", 'YES', null, 'ascii_bin'],
    ['push_address', 'varchar(512)', 'YES', null, 'ascii_bin'],
    ['push_at', 'datetime(3)', 'YES', null, null],
  ];
  assert.deepEqual(await cols(), want);
  const index = async () => (await ctx.conn.query("SHOW INDEX FROM user_credentials WHERE Column_name = 'push_address'"))[0]
    .map((r) => [r.Key_name, Number(r.Non_unique)]);
  assert.deepEqual(await index(), [['uq_user_credentials_push_address', 0]]);
  await ctx.conn.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0014_push.sql'), 'utf8'));
  assert.deepEqual(await cols(), want);
  assert.deepEqual(await index(), [['uq_user_credentials_push_address', 0]]);
});

test('an address is kept on its credential, with the clock, in place of the one it had', { skip }, async () => {
  const uid = await user();
  const d = await device(uid);
  assert.deepEqual(await rowsOf(uid), [{ ...NONE, revoked: 0 }]);
  const at = Date.UTC(2026, 11, 31, 10, 20, 30, 456);
  const [a, b] = [address(), 'F'.repeat(512)];
  assert.deepEqual(await push.setPushAddress({ ...d, provider: 'fcm', address: a }, { now: at }), { changed: [uid] });
  assert.deepEqual(await rowsOf(uid), [{ provider: 'fcm', address: a, at: '2026-12-31 10:20:30.456', revoked: 0 }]);
  assert.deepEqual(await push.setPushAddress({ ...d, provider: 'fcm', address: a }, { now: at }), { changed: [] }, 'the same again, in the same ms');
  assert.deepEqual(await push.setPushAddress({ ...d, provider: 'fcm', address: b }, { now: at + 1000 }), { changed: [] }, 'a new address of the same kind');
  assert.deepEqual(await rowsOf(uid), [{ provider: 'fcm', address: b, at: '2026-12-31 10:20:31.456', revoked: 0 }]);
  assert.deepEqual(await push.setPushAddress({ ...d, provider: 'apns', address: 'ab01' }, { now: at }), { changed: [uid] });
  assert.deepEqual(await push.pushProviders(uid), ['apns']);
});

test('one address on two credentials: the newer takes it, on one account or across two; addresses match by case', { skip }, async () => {
  const [u1, u2] = [await user(), await user()];
  const [d1, d1b, d2] = [await device(u1), await device(u1), await device(u2)];
  const a = address();
  await push.setPushAddress({ ...d1, provider: 'fcm', address: a });
  assert.deepEqual(await push.setPushAddress({ ...d1b, provider: 'fcm', address: a }), { changed: [u1] });
  assert.deepEqual(await addresses(u1), [null, a]);
  const moved = await push.setPushAddress({ ...d2, provider: 'fcm', address: a });
  assert.deepEqual(moved.changed.sort((x, y) => x - y), [u1, u2]);
  assert.deepEqual([await addresses(u1), await addresses(u2)], [[null, null], [a]]);
  assert.deepEqual((await rowsOf(u1))[1], { ...NONE, revoked: 0 }, 'all three columns go');
  await push.setPushAddress({ ...d1, provider: 'fcm', address: a.toUpperCase() });
  assert.deepEqual([await addresses(u1), await addresses(u2)], [[a.toUpperCase(), null], [a]], 'another case is another address');

  // Two phones swapping, and many claiming one, at the same moment: each settles, and the address is on one row.
  const b = address();
  await push.setPushAddress({ ...d1b, provider: 'fcm', address: b });
  await Promise.all([d1, d1b, d2, d1, d1b, d2].map((d) => push.setPushAddress({ ...d, provider: 'fcm', address: b })));
  const [held] = await ctx.conn.query('SELECT COUNT(*) AS n FROM user_credentials WHERE push_address = ?', [b]);
  assert.equal(Number(held[0].n), 1);
});

test('only a live credential of that account: anything else changes nothing, and leaves the address where it was', { skip }, async () => {
  const [u1, u2] = [await user(), await user()];
  const [d1, d2, gone] = [await device(u1), await device(u2), await device(u2)];
  const a = address();
  await push.setPushAddress({ ...d1, provider: 'fcm', address: a });
  await revokeCredential(getDB(), gone);
  for (const bad of [gone, { userId: u2, token: d1.token }, { userId: u2, token: 'never-issued-token' }]) {
    assert.equal(await push.setPushAddress({ ...bad, provider: 'fcm', address: a }), null);
  }
  assert.deepEqual([await addresses(u1), await addresses(u2)], [[a], [null, null]]);
  assert.equal(await push.clearPushAddress({ userId: u2, token: d1.token }), false, "another account's credential");
  assert.deepEqual(await addresses(u1), [a]);
  assert.ok(d2);
});

test('a revoke, an off and an account\'s delete each leave no address', { skip }, async () => {
  const uid = await user();
  const [d1, d2, d3] = [await device(uid), await device(uid), await device(uid)];
  for (const d of [d1, d2, d3]) await push.setPushAddress({ ...d, provider: 'fcm', address: address() });
  assert.equal(await push.clearPushAddress(d1), true);
  assert.equal(await push.clearPushAddress(d1), false, 'a second time');
  assert.equal(await revokeCredential(getDB(), d2), true);
  const rows = await rowsOf(uid);
  assert.deepEqual(rows.slice(0, 2), [{ ...NONE, revoked: 0 }, { ...NONE, revoked: 1 }]);
  assert.notEqual(rows[2].address, null);
  assert.equal(await deleteUser(uid), true);
  const [left] = await ctx.conn.query('SELECT COUNT(*) AS n FROM user_credentials WHERE user_id = ? OR push_address = ?', [uid, rows[2].address]);
  assert.equal(Number(left[0].n), 0);
});

test('a registration never outlasts a logout it raced', { skip }, async () => {
  const uid = await user();
  for (let i = 0; i < 25; i++) {
    const d = await device(uid);
    const reg = () => push.setPushAddress({ ...d, provider: 'fcm', address: address() });
    await Promise.all([reg(), revokeCredential(getDB(), d), reg()]);
  }
  const rows = await rowsOf(uid);
  assert.equal(rows.length, 25);
  for (const r of rows) assert.deepEqual(r, { ...NONE, revoked: 1 });
});

test('a dead address goes only while that credential still has it; a newer registration survives an older 410', { skip }, async () => {
  const uid = await user();
  const other = await user();
  const d = await device(uid);
  const at = Date.UTC(2026, 11, 31, 12, 0, 0, 500);
  await push.setPushAddress({ ...d, provider: 'apns', address: 'aa11' }, { now: at });
  const phone = async () => (await push.pushPhones(uid, other)).phones[0];
  const p = await phone();
  assert.deepEqual([p.provider, p.address], ['apns', 'aa11']);
  assert.equal(await push.dropPushAddress({ ...p, address: 'bb22' }), false, 'another address');
  assert.equal(await push.dropPushAddress({ ...p, provider: 'fcm' }), false, 'another provider');
  assert.equal(await push.dropPushAddress({ ...p, deadAt: at - 1 }), false, 'dead 1 ms before it was registered');
  assert.deepEqual(await phone(), p);
  assert.equal(await push.dropPushAddress({ ...p, deadAt: at }), true);
  assert.deepEqual(await rowsOf(uid), [{ ...NONE, revoked: 0 }]);
  await push.setPushAddress({ ...d, provider: 'fcm', address: 'cc33' }, { now: at });
  assert.equal(await push.dropPushAddress(await phone()), true, 'FCM gives no time');
});

test('what a push and a view read: the phones, the mute, the providers of accepted friends, whose friends they are', { skip }, async () => {
  const [a, b, c] = [await user(), await user(), await user()];
  const [b1, b2, b3] = [await device(b), await device(b), await device(b)];
  await friends.sendFriendRequest(a, b);
  await push.setPushAddress({ ...b1, provider: 'fcm', address: address() });
  assert.deepEqual((await friends.socialRows(b)).incoming.map((r) => Object.keys(r)), [['user_id', 'username', 'at']]);
  assert.deepEqual((await friends.socialRows(a)).outgoing.map((r) => Object.keys(r)), [['user_id', 'username', 'at']], 'a request says nothing');
  await friends.acceptFriendRequest(b, a);
  await friends.sendFriendRequest(c, b);
  await friends.acceptFriendRequest(b, c);
  await push.setPushAddress({ ...b2, provider: 'fcm', address: address() });
  await push.setPushAddress({ ...b3, provider: 'apns', address: 'dd44' });
  const seen = async (x, y) => (await friends.socialRows(x)).friends.find((f) => f.user_id === y);
  assert.deepEqual((await seen(a, b)).push, ['apns', 'fcm']);
  assert.deepEqual((await seen(c, b)).push, ['apns', 'fcm'], 'from the other side of the pair too');
  assert.equal('push' in await seen(b, a), false);
  assert.deepEqual((await friends.friendIds(b)).sort((x, y) => x - y), [a, c]);
  assert.deepEqual(await friends.friendIds(a), [b]);

  const r = await push.pushPhones(b, a);
  assert.equal(r.muted, false);
  assert.deepEqual(r.phones.map((p) => p.provider), ['fcm', 'fcm', 'apns']);
  await friends.setBlock(b, a, 'mute');
  assert.equal((await push.pushPhones(b, a)).muted, true);
  assert.equal((await push.pushPhones(b, c)).muted, false);
  assert.equal((await push.pushPhones(a, b)).muted, false, 'the muter still pushes the muted');

  await revokeCredential(getDB(), b3);
  await push.clearPushAddress(b1);
  assert.deepEqual((await seen(a, b)).push, ['fcm']);
  await push.clearPushAddress(b2);
  assert.equal('push' in await seen(a, b), false);
  assert.deepEqual([await push.pushProviders(b), (await push.pushPhones(b, a)).phones], [[], []]);
});

test('a failed write names no address: neither the error thrown nor its cause', { skip }, async () => {
  const uid = await user();
  const d = await device(uid);
  const secret = 'secret-address-1';
  const failing = {
    async getConnection() {
      const c = await getDB().getConnection();
      return {
        beginTransaction: () => c.beginTransaction(), commit: () => c.commit(), rollback: () => c.rollback(), release: () => c.release(),
        execute: async (sql, args) => {
          if (/SET push_provider = \?/.test(sql)) throw Object.assign(new Error(`Duplicate entry '${secret}' for key`), { code: 'ER_DUP_ENTRY' });
          return c.execute(sql, args);
        },
      };
    },
  };
  await assert.rejects(push.setPushAddress({ ...d, provider: 'fcm', address: secret }, { db: failing }), (e) => {
    assert.doesNotMatch(`${e.message}${e.stack}${JSON.stringify(e)}${e.cause || ''}`, /secret-address/);
    assert.match(e.message, /ER_DUP_ENTRY/);
    return true;
  });
});

test('the routes over the real store: register, off, revoke; friends see notify come and go; no address is logged', { skip }, async () => {
  const [a, b] = [await user(), await user()];
  await friends.sendFriendRequest(a, b);
  await friends.acceptFriendRequest(b, a);
  const d = await device(b);
  const cred = { user_id: b, token: d.token };
  const call = async (method, p, { uid, body } = {}) => {
    const headers = {
      'X-RJ-Api': '1', 'X-RJ-Build': '29612345', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
      'X-RJ-Platform': 'android', 'X-RJ-Install': `install-${uid || 0}`, 'Content-Type': 'application/json',
    };
    if (uid) headers.Authorization = `Bearer ${signSession({ uid, env: 'dev', nowSec: Math.floor(ctx.m.clock.t / 1000), keyHex: SESSION_KEY }).token}`;
    const r = await fetch(`http://127.0.0.1:${ctx.pub.address().port}${p}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return r.json();
  };
  const notify = async () => (await call('GET', '/v1/me/social', { uid: a })).data.friends[0];
  assert.equal('notify' in await notify(), false);
  const addr = address();
  const register = () => call('POST', '/v1/me/push', { uid: b, body: { credential: cred, provider: 'fcm', address: addr } });
  assert.deepEqual(await register(), { result: 'ok', data: {} });
  assert.deepEqual(await notify(), { user_id: b, username: (await notify()).username, presence: 'offline', notify: true });
  assert.deepEqual(await call('POST', '/v1/me/push/off', { body: { credential: cred } }), { result: 'ok', data: {} });
  assert.equal('notify' in await notify(), false);
  await register();
  assert.equal((await notify()).notify, true);
  assert.deepEqual(await call('POST', '/v1/session/revoke', { body: { credential: cred } }), { result: 'ok', data: {} });
  assert.equal('notify' in await notify(), false);
  assert.equal((await register()).error.code, 'AUTH_INVALID', 'the credential is no longer live');
  assert.deepEqual(await addresses(b), [null]);
  assert.ok(ctx.lines.length > 0);
  for (const l of ctx.lines) assert.ok(!l.includes(addr) && !l.includes(d.token), l);
});
