'use strict';
// RJ 601, the shop, against a real database built from migrations/ (Wobble Planet specs/shop.md): 0013's tables and
// their keys; every catalog accolade_key a column of both accolade tables; a purchase's three rows and nothing else;
// each refusal writing nothing; step 1's reconcile, its failure, the ledger-row repair; the races, each held open at the
// moment that matters (one item bought five times at once, two items with the balance for one, a purchase and a credit,
// a delete landing during a purchase and an equip); the unlock on first earn by both accolade routes and the shop read,
// never revoked; the loadout, its refusals and its read-time validation; the read's states and fields; the boot check
// of the catalog's keys; a carry after purchases measured against the balance plus the spending; and every balance its
// opening balance plus its ledger. Runs only with RJ_TEST_DB set (see
// migrate.db.test.js); this file uses its own database, <name>_shop.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { migrate } = require('../src/migrate');
const { initDB, getDB } = require('../src/db');
const { createPublicApp, createInternalApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { verify } = require('../src/auth/tokens');
const { openCatalog } = require('../src/contract/shop');
const { deleteUser } = require('../src/storage/users');
const shop = require('../src/storage/shop');
const { SESSION_KEY, JOIN_KEY, LOBBY_MASTER_KEY, FP_A, ENV, makeRegistry, beat, lobbyKey, quietLogger } = require('./match_fixture');

const URL_ENV = process.env.RJ_TEST_DB;
const skip = URL_ENV ? false : 'RJ_TEST_DB is not set';
const PASSWORD = 'shop pilot password';
const CATALOG = openCatalog();
const ctx = { opening: new Map() };
const EMPTY = {
  ship_decor: '', ship_vfx: '', ship_sfx: '', card_frame: '', menu_star: '', menu_background: '', menu_planets: '', menu_dressing: '',
};
let seq = 0;

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

test.before(async () => {
  if (skip) return;
  const mysql = require('mysql2/promise');
  const url = new URL(URL_ENV);
  const base = decodeURIComponent(url.pathname.replace(/^\//, ''));
  assert.match(base, /test/, 'RJ_TEST_DB must name a database containing "test": it is dropped');
  const name = `${base}_shop`;
  const auth = { host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  const admin = await mysql.createConnection({ ...auth, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET latin1`);
  const c = await mysql.createConnection({ ...auth, database: name, multipleStatements: true });
  const r = await migrate(c, { log: () => {} });
  assert.ok(r.applied.includes('0013_rj601_shop.sql'), r.applied.join(', '));
  Object.assign(ctx, { conn: c, admin, name });
  initDB({ ...auth, database: name });

  ctx.lines = [];
  ctx.restore = [];
  for (const m of ['log', 'warn', 'error']) {
    const orig = console[m];
    console[m] = (...a) => ctx.lines.push(a.join(' '));
    ctx.restore.push(() => { console[m] = orig; });
  }
  ctx.m = makeRegistry({ logger: quietLogger() });
  ctx.m.view.server.rate_limits = { ...ctx.m.view.server.rate_limits, login_per_min_ip: 1000 };
  const remote = createRemoteConfig({ env: 'dev', url: null, log: { info() {}, warn() {}, error() {} } });
  remote._set(ctx.m.view);
  const now = () => ctx.m.clock.t;
  ctx.pub = await listen(createPublicApp(null, { v1: { env: { ...ENV, SESSION_KEY }, remote, now, match: ctx.m.reg, catalog: CATALOG } }));
  ctx.int = await listen(createInternalApp({ env: { LOBBY_MASTER_KEY }, match: ctx.m.reg, catalog: CATALOG }));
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

function headers(install, token) {
  const h = {
    'X-RJ-Api': '1', 'X-RJ-Build': '1', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
    'X-RJ-Platform': 'android', 'X-RJ-Install': install,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

async function http(server, method, p, { headers: h = {}, body } = {}) {
  const init = { method, headers: { ...h } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, init);
  return { status: r.status, body: await r.json() };
}

function code(r) {
  return r.body.result === 'error' ? r.body.error.code : r.body.result;
}

async function q(sql, params = []) {
  const [rows] = await getDB().query(sql, params);
  return rows;
}

async function signUp(username) {
  const install = `6f1c2b8e-0000-4000-8601-${String(++seq).padStart(12, '0')}`;
  const r = await http(ctx.pub, 'POST', '/v1/accounts', {
    headers: headers(install), body: { username, email: `${username.toLowerCase()}@example.test`, password: PASSWORD },
  });
  assert.equal(code(r), 'ok', JSON.stringify(r.body));
  const p = { id: r.body.data.user.id, username, install, session: r.body.data.session.token };
  const [row] = await q('SELECT COALESCE(currency_amount, 0) AS a, COALESCE(currency_earned_alltime, 0) AS e FROM user_stats WHERE user_id = ?', [p.id]);
  ctx.opening.set(p.id, { amount: Number(row.a), earned: Number(row.e) });
  return p;
}

const run = (id, amount) => ({ ref: `run:${id}`, source: 'sp_run', amount });

async function credit(p, entries) {
  const r = await http(ctx.pub, 'POST', '/v1/me/payload/credit', { headers: headers(p.install, p.session), body: { entries } });
  assert.equal(code(r), 'ok', JSON.stringify(r.body));
  return r.body.data;
}

// Credits p up to `amount` more, in one sp_run entry (its ref unique).
let runSeq = 0;
async function fund(p, amount) {
  return credit(p, [run(`shop-fund-${String(++runSeq).padStart(6, '0')}`, amount)]);
}

function buy(p, itemId, price) {
  return http(ctx.pub, 'POST', '/v1/shop/purchase', { headers: headers(p.install, p.session), body: { item_id: itemId, price } });
}

function equip(p, slot, itemId) {
  return http(ctx.pub, 'PUT', '/v1/me/loadout', { headers: headers(p.install, p.session), body: { slot, item_id: itemId } });
}

async function readShop(p) {
  const r = await http(ctx.pub, 'GET', '/v1/shop', { headers: headers(p.install, p.session) });
  assert.equal(code(r), 'ok', JSON.stringify(r.body));
  return r.body.data;
}

function itemIn(view, id) {
  return view.items.find((i) => i.id === id);
}

let stampSec = Math.floor(Date.now() / 1000) + 3600;
async function syncAccolades(p, accolades) {
  const r = await http(ctx.pub, 'POST', '/v1/me/accolades/sync', { headers: headers(p.install, p.session), body: { accolades: { _last_updated: ++stampSec, ...accolades } } });
  assert.equal(code(r), 'ok', JSON.stringify(r.body));
  return r.body.data;
}

async function oldSync(p, stats, stamp = ++stampSec) {
  const r = await http(ctx.pub, 'POST', '/v1/me/sp-stats/sync', { headers: headers(p.install, p.session), body: { stats: { _last_updated: stamp, ...stats } } });
  assert.equal(code(r), 'ok', JSON.stringify(r.body));
  return r.body.data;
}

async function totals(uid) {
  const [row] = await q('SELECT currency_amount AS amount, currency_earned_alltime AS earned, _last_updated AS stamp FROM user_stats WHERE user_id = ?', [uid]);
  return { amount: Number(row.amount), earned: Number(row.earned), stamp: row.stamp.getTime() };
}

async function ledger(uid) {
  return q('SELECT ref, source, amount, balance_after FROM payload_ledger WHERE user_id = ? ORDER BY id', [uid]);
}

async function owned(uid) {
  return q('SELECT item_id, price_paid, ledger_ref FROM user_items WHERE user_id = ? ORDER BY item_id', [uid]);
}

async function unlocks(uid) {
  return (await q('SELECT item_id FROM user_item_unlocks WHERE user_id = ? ORDER BY item_id', [uid])).map((r) => r.item_id);
}

async function loadoutRows(uid) {
  return q('SELECT slot, item_id FROM user_loadout WHERE user_id = ? ORDER BY slot', [uid]);
}

// Everything a refusal must leave as it was.
async function snapshot(uid) {
  return { totals: await totals(uid), ledger: await ledger(uid), owned: await owned(uid), unlocks: await unlocks(uid), loadout: await loadoutRows(uid) };
}

function linesSince(n) {
  return ctx.lines.slice(n);
}

// A pool stand-in for one call (as payload.db.test.js's): right after the first statement matching `re` returns on one
// of its connections, `during` starts (another request, on the real pool) and the call is held until `during` settles
// or holdMs pass. With the rows locked, `during` is still waiting when the call goes on (state.doneInHold false).
function interleaved(re, during, holdMs = 500) {
  const pool = getDB();
  const state = { fired: false, done: false, doneInHold: null, during: null };
  const db = {
    execute: (sql, params) => pool.execute(sql, params),
    query: (sql, params) => pool.query(sql, params),
    async getConnection() {
      const c = await pool.getConnection();
      const execute = async (sql, params) => {
        const r = await c.execute(sql, params);
        if (!state.fired && re.test(sql)) {
          state.fired = true;
          state.during = Promise.resolve().then(during);
          state.during.then(() => { state.done = true; }, () => { state.done = true; });
          await Promise.race([state.during.catch(() => {}), new Promise((resolve) => setTimeout(resolve, holdMs))]);
          state.doneInHold = state.done;
        }
        return r;
      };
      return new Proxy(c, {
        get(target, key) {
          if (key === 'execute') return execute;
          const v = target[key];
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    },
  };
  return { db, state };
}

// A delete that lands after the route's checks and before storage's transaction: the next getConnection() on the
// pool deletes the account first.
async function deletedAtTransaction(uid, call) {
  const pool = getDB();
  const orig = pool.getConnection;
  let fired = false;
  pool.getConnection = async function hooked(...a) {
    if (!fired) {
      fired = true;
      assert.equal(await deleteUser(uid, { db: { getConnection: () => orig.apply(pool, a) } }), true);
    }
    return orig.apply(pool, a);
  };
  try {
    return { r: await call(), fired };
  } finally {
    pool.getConnection = orig;
  }
}

// A player joins quickplay and takes the seat its token reserved (player-joined), as the game server reports.
async function seat(p) {
  const { reg } = ctx.m;
  let r = await http(ctx.pub, 'POST', '/v1/match/join', { headers: headers(p.install, p.session), body: { mode: 'quickplay' } });
  const lobby = [...reg.lobbies.values()][0];
  if (r.body.result === 'queued') {
    if (lobby.state === 'BOOTING') await reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
    r = await http(ctx.pub, 'GET', `/v1/queue/${r.body.queued.ticket}`, { headers: headers(p.install, p.session) });
  }
  assert.equal(code(r), 'ok', JSON.stringify(r.body));
  const tok = verify(r.body.data.join_token, { keyHex: JOIN_KEY, typ: 'j', env: 'dev', nowSec: Math.floor(ctx.m.clock.t / 1000) });
  ctx.lh = { 'X-RJ-Lobby': lobby.id, 'X-RJ-Lobby-Key': lobbyKey(lobby.id), 'X-RJ-Wire': '17' };
  const joined = await http(ctx.int, 'POST', '/internal/v1/lobby/player-joined', { headers: ctx.lh, body: { user_id: p.id, seat: tok.payload.seat } });
  assert.equal(joined.status, 200);
}

// --- the schema --------------------------------------------------------------------------------------------------

test('0013 makes the three tables: users.user_id\'s type, ascii_bin ids, their keys and cascades; a second run changes nothing', { skip }, async () => {
  const cols = async () => Object.fromEntries((await ctx.conn.query(
    `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c, CONCAT_WS(' ', COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, NULLIF(EXTRA, ''), COLLATION_NAME) AS t
     FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('user_item_unlocks', 'user_items', 'user_loadout')
     ORDER BY TABLE_NAME, ORDINAL_POSITION`))[0].map((r) => [r.c, r.t]));
  const before = await cols();
  const [[{ t: uidType }]] = await ctx.conn.query(
    "SELECT COLUMN_TYPE AS t FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'user_id'");
  assert.equal(uidType, 'int(11)', 'the control: the baseline\'s type');
  assert.deepEqual(before, {
    'user_item_unlocks.user_id': `${uidType} NO`,
    'user_item_unlocks.item_id': 'varchar(40) NO ascii_bin',
    'user_item_unlocks.accolade_key': 'varchar(64) NO ascii_bin',
    'user_item_unlocks.unlocked_at': 'timestamp NO current_timestamp()',
    'user_items.user_id': `${uidType} NO`,
    'user_items.item_id': 'varchar(40) NO ascii_bin',
    'user_items.price_paid': 'int(11) NO',
    'user_items.ledger_ref': 'varchar(64) NO ascii_bin',
    'user_items.acquired_at': 'timestamp NO current_timestamp()',
    'user_loadout.user_id': `${uidType} NO`,
    'user_loadout.slot': 'varchar(32) NO ascii_bin',
    'user_loadout.item_id': 'varchar(40) NO ascii_bin',
    'user_loadout.updated_at': 'timestamp NO current_timestamp() on update current_timestamp()',
  });
  const [keys] = await ctx.conn.query(
    `SELECT TABLE_NAME AS t, INDEX_NAME AS k, NON_UNIQUE AS nu, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS c FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('user_item_unlocks', 'user_items', 'user_loadout') GROUP BY TABLE_NAME, INDEX_NAME, NON_UNIQUE`);
  assert.deepEqual(keys.map((k) => `${k.t} ${k.k} ${k.nu} ${k.c}`).sort(), [
    'user_item_unlocks PRIMARY 0 user_id,item_id',
    'user_items PRIMARY 0 user_id,item_id',
    'user_items uq_user_items_user_ledger_ref 0 user_id,ledger_ref',
    'user_loadout PRIMARY 0 user_id,slot',
    'user_loadout ix_user_loadout_user_item 1 user_id,item_id',
  ]);
  const [fks] = await ctx.conn.query(
    `SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS n, REFERENCED_TABLE_NAME AS r, DELETE_RULE AS d FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME IN ('user_item_unlocks', 'user_items', 'user_loadout')`);
  assert.deepEqual(fks.map((f) => `${f.t} ${f.n} ${f.r} ${f.d}`).sort(), [
    'user_item_unlocks fk_user_item_unlocks_user_id users CASCADE',
    'user_items fk_user_items_ledger payload_ledger CASCADE',
    'user_items fk_user_items_user_id users CASCADE',
    'user_loadout fk_user_loadout_item user_items CASCADE',
    'user_loadout fk_user_loadout_user_id users CASCADE',
  ]);

  await ctx.conn.query(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0013_rj601_shop.sql'), 'utf8'));
  assert.deepEqual(await cols(), before);
});

test('every catalog accolade_key is a column of both user_accolades and user_accolades_time_earned', { skip }, async () => {
  const columns = async (table) => new Set((await q(
    'SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table])).map((r) => r.c));
  const counts = await columns('user_accolades');
  const times = await columns('user_accolades_time_earned');
  assert.ok(counts.has('Ghost') && times.has('Ghost') && !counts.has('NotAnAccolade'), 'the control');
  assert.equal(CATALOG.accoladeItems.length, 7);
  for (const it of CATALOG.accoladeItems) {
    assert.ok(counts.has(it.accolade_key), `${it.id}: ${it.accolade_key} is no user_accolades column`);
    assert.ok(times.has(it.accolade_key), `${it.id}: ${it.accolade_key} is no user_accolades_time_earned column`);
  }
  assert.deepEqual(await shop.checkCatalogSources(CATALOG), [], 'the boot check names none');
});

test('checkCatalogSources: an item whose key is no column is named at error level and stays locked; nothing closes', { skip }, async () => {
  const n = ctx.lines.length;
  const odd = openCatalog({ schema: 1, items: [
    { id: 'frame_brass', category: 'card_frame', source: 'shop', price: 200 },
    { id: 'frame_ghost', category: 'card_frame', source: 'accolade', accolade_key: 'Ghost', price: 300 },
    { id: 'frame_nope', category: 'card_frame', source: 'accolade', accolade_key: 'NotAnAccolade', price: 300 },
  ] });
  assert.deepEqual(await shop.checkCatalogSources(odd), ['frame_nope']);
  assert.deepEqual(linesSince(n), ['[shop] item frame_nope: its accolade_key NotAnAccolade is not a column of user_accolades and user_accolades_time_earned; it stays locked']);
  assert.equal(await shop.checkCatalogSources(openCatalog({ schema: 9 })), null, 'a closed catalog is not checked');
  assert.equal(odd.open, true);
});

// --- purchases ---------------------------------------------------------------------------------------------------

test('setup: pilots', { skip }, async () => {
  for (const name of ['Ann', 'Bo', 'Cy', 'Di', 'Es', 'Fe', 'Gi', 'Hy', 'Io', 'Jo', 'Ka', 'Lu', 'Mi', 'No', 'Ot', 'Pi', 'Qu', 'Ra']) {
    ctx[name.toLowerCase()] = await signUp(`Shop_${name}`);
  }
  assert.deepEqual(ctx.opening.get(ctx.ann.id), { amount: 0, earned: 0 }, 'a new account opens at 0');
});

test('a purchase writes exactly its ledger row, its user_items row and the balance; all-time and _last_updated as they were', { skip }, async () => {
  const ann = ctx.ann;
  await fund(ann, 500);
  await q("UPDATE user_stats SET _last_updated = '2026-01-02 03:04:05' WHERE user_id = ?", [ann.id]);
  const before = await snapshot(ann.id);
  const n = ctx.lines.length;
  const r = await buy(ann, 'frame_brass', 200);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const item = r.body.data.item;
  assert.deepEqual(Object.keys(r.body.data), ['item', 'status', 'balance', 'earned_alltime']);
  assert.deepEqual([r.body.data.status, r.body.data.balance, r.body.data.earned_alltime], ['purchased', 300, 500]);
  assert.deepEqual(Object.keys(item), ['id', 'category', 'price', 'source', 'state', 'acquired_at', 'price_paid']);
  assert.deepEqual([item.id, item.category, item.price, item.source, item.state, item.price_paid], ['frame_brass', 'card_frame', 200, 'shop', 'owned', 200]);
  assert.ok(Number.isInteger(item.acquired_at) && Math.abs(item.acquired_at - Date.now() / 1000) < 120, String(item.acquired_at));

  const after = await snapshot(ann.id);
  assert.deepEqual(after.ledger, [...before.ledger, { ref: 'purchase:frame_brass', source: 'purchase', amount: -200, balance_after: 300 }]);
  assert.deepEqual(after.owned, [{ item_id: 'frame_brass', price_paid: 200, ledger_ref: 'purchase:frame_brass' }]);
  assert.deepEqual([after.totals.amount, after.totals.earned], [300, 500], 'all-time stays the positive rows\' sum');
  assert.equal(after.totals.stamp, before.totals.stamp, '_last_updated as it was');
  assert.deepEqual([after.unlocks, after.loadout], [[], []]);
  assert.equal(after.totals.amount, ctx.opening.get(ann.id).amount + after.ledger.reduce((s, x) => s + x.amount, 0));
  assert.deepEqual(linesSince(n).filter((l) => l.startsWith('[shop]')), [`[shop] user ${ann.id} bought frame_brass for 200; balance 300`]);

  // The retry after a lost answer, at any price: owned, the balance as it stands, nothing written.
  for (const price of [200, 1, 99999]) {
    const again = await buy(ann, 'frame_brass', price);
    assert.deepEqual([code(again), again.body.data.status, again.body.data.balance], ['ok', 'owned', 300], `price ${price}`);
    assert.deepEqual(again.body.data.item, item);
  }
  assert.deepEqual(await snapshot(ann.id), after, 'no second row');
  assert.ok(ctx.lines.includes(`[shop] user ${ann.id}: frame_brass already owned; balance 300`));
  // A single-player save stamped after the row's stamp still wins its sync: the purchase did not restamp.
  assert.equal((await oldSync(ann, { sp_most_jumps_in_a_run: 42 }, Math.floor(before.totals.stamp / 1000) + 60)).user_stats.sp_most_jumps_in_a_run, 42);
});

test('the refusals write nothing: ITEM_LOCKED, PRICE_CHANGED, INSUFFICIENT_PAYLOAD (one short), and a balance exactly the price buys', { skip }, async () => {
  const bo = ctx.bo;
  await fund(bo, 299);
  const before = await snapshot(bo.id);
  const n = ctx.lines.length;

  const locked = await buy(bo, 'frame_arena', 300);
  assert.deepEqual([locked.status, code(locked), locked.body.error.details], [403, 'ITEM_LOCKED', { accolade_key: 'StepInTheArena' }]);
  const low = await buy(bo, 'decor_pennant', 299);
  assert.deepEqual([low.status, code(low), low.body.error.details], [409, 'PRICE_CHANGED', { price: 300 }]);
  const high = await buy(bo, 'decor_pennant', 301);
  assert.deepEqual([code(high), high.body.error.details], ['PRICE_CHANGED', { price: 300 }]);
  const short = await buy(bo, 'decor_pennant', 300);
  assert.deepEqual([short.status, code(short), short.body.error.details], [409, 'INSUFFICIENT_PAYLOAD', { balance: 299, price: 300 }]);
  assert.deepEqual(await snapshot(bo.id), before, 'nothing written by any');
  assert.deepEqual(linesSince(n).filter((l) => l.startsWith('[shop]')), [
    `[shop] user ${bo.id}: purchase of frame_arena refused ITEM_LOCKED (accolade_key=StepInTheArena)`,
    `[shop] user ${bo.id}: purchase of decor_pennant refused PRICE_CHANGED (price=300)`,
    `[shop] user ${bo.id}: purchase of decor_pennant refused PRICE_CHANGED (price=300)`,
    `[shop] user ${bo.id}: purchase of decor_pennant refused INSUFFICIENT_PAYLOAD (balance=299, price=300)`,
  ]);

  await fund(bo, 1);
  const exact = await buy(bo, 'decor_pennant', 300);
  assert.deepEqual([code(exact), exact.body.data.status, exact.body.data.balance], ['ok', 'purchased', 0]);
  assert.equal((await totals(bo.id)).amount, 0);
  // NULL reads as 0: no balance at all is short, not an error.
  await q('UPDATE user_stats SET currency_amount = NULL WHERE user_id = ?', [ctx.cy.id]);
  const none = await buy(ctx.cy, 'frame_brass', 200);
  assert.deepEqual([code(none), none.body.error.details], ['INSUFFICIENT_PAYLOAD', { balance: 0, price: 200 }]);
  await q('UPDATE user_stats SET currency_amount = 0 WHERE user_id = ?', [ctx.cy.id]);
});

test('step 1: an accolade recorded by SQL, then bought with no shop read; an accolade item reads unlocked_at', { skip }, async () => {
  const di = ctx.di;
  await q('UPDATE user_accolades SET StepInTheArena = 1 WHERE user_id = ?', [di.id]);
  await fund(di, 300);
  const n = ctx.lines.length;
  const r = await buy(di, 'frame_arena', 300);
  assert.deepEqual([code(r), r.body.data.status, r.body.data.balance], ['ok', 'purchased', 0], JSON.stringify(r.body));
  assert.deepEqual(Object.keys(r.body.data.item), ['id', 'category', 'price', 'source', 'accolade_key', 'state', 'unlocked_at', 'acquired_at', 'price_paid']);
  assert.deepEqual([r.body.data.item.accolade_key, r.body.data.item.state], ['StepInTheArena', 'owned']);
  assert.ok(Number.isInteger(r.body.data.item.unlocked_at));
  assert.deepEqual(await unlocks(di.id), ['frame_arena']);
  assert.deepEqual(linesSince(n).filter((l) => l.startsWith('[shop]')), [
    `[shop] user ${di.id}: unlocked frame_arena (purchase)`, `[shop] user ${di.id} bought frame_arena for 300; balance 0`,
  ]);
});

test('step 1 failing (a stand-in) does not stop the purchase: steps 2-8 answer, locked without an unlock row, bought with one', { skip }, async () => {
  const es = ctx.es;
  await q('UPDATE user_accolades SET Ghost = 1 WHERE user_id = ?', [es.id]);
  await fund(es, 600);
  const pool = getDB();
  const failing = {
    execute: () => Promise.reject(new Error('reconcile down')),
    query: () => Promise.reject(new Error('reconcile down')),
    getConnection: () => pool.getConnection(),
  };
  const n = ctx.lines.length;
  const locked = await shop.purchaseItem(es.id, 'decor_ghost_veil', 600, { catalog: CATALOG, db: failing });
  assert.deepEqual([locked.status, locked.code, locked.details], ['locked', 'ITEM_LOCKED', { accolade_key: 'Ghost' }], 'no unlock row: step 5');
  assert.deepEqual(linesSince(n), [
    `[shop] user ${es.id}: the unlock reconcile (purchase) failed: reconcile down`,
    `[shop] user ${es.id}: purchase of decor_ghost_veil refused ITEM_LOCKED (accolade_key=Ghost)`,
  ]);
  assert.deepEqual(await shop.reconcileUnlocks(es.id, { catalog: CATALOG, via: 'test' }), ['decor_ghost_veil']);
  const bought = await shop.purchaseItem(es.id, 'decor_ghost_veil', 600, { catalog: CATALOG, db: failing });
  assert.deepEqual([bought.status, bought.balance, bought.item.state], ['purchased', 0, 'owned'], 'an unlock already held: bought');
  // A shop item never reconciles: the failing pool is never asked.
  await fund(es, 300);
  const quiet = ctx.lines.length;
  assert.equal((await shop.purchaseItem(es.id, 'dressing_satellites', 300, { catalog: CATALOG, db: failing })).status, 'purchased');
  assert.deepEqual(linesSince(quiet), [`[shop] user ${es.id} bought dressing_satellites for 300; balance 0`]);
});

test('a ledger row with no ownership (a hand edit) is repaired from the row and not charged; owned without an unlock row reads and buys owned', { skip }, async () => {
  const fe = ctx.fe;
  await fund(fe, 1000);
  assert.equal(code(await buy(fe, 'vfx_ion_trail', 400)), 'ok');
  await q("DELETE FROM user_items WHERE user_id = ? AND item_id = 'vfx_ion_trail'", [fe.id]);
  const before = await snapshot(fe.id);
  const n = ctx.lines.length;
  const r = await buy(fe, 'vfx_ion_trail', 400);
  assert.deepEqual([code(r), r.body.data.status, r.body.data.balance, r.body.data.item.price_paid], ['ok', 'owned', 600, 400]);
  const after = await snapshot(fe.id);
  assert.deepEqual([after.totals, after.ledger], [before.totals, before.ledger], 'nothing charged, no ledger row');
  assert.deepEqual(after.owned, [{ item_id: 'vfx_ion_trail', price_paid: 400, ledger_ref: 'purchase:vfx_ion_trail' }]);
  assert.deepEqual(linesSince(n).filter((l) => l.startsWith('[shop]')), [`[shop] user ${fe.id}: ownership of vfx_ion_trail restored from its ledger row purchase:vfx_ion_trail`]);

  // Ownership wins over the unlock: an accolade item owned with its unlock row gone and its accolade cleared.
  await q('UPDATE user_accolades SET RiftJumper = 1 WHERE user_id = ?', [fe.id]);
  await fund(fe, 300);
  assert.equal((await buy(fe, 'vfx_rift_wake', 900)).body.data.status, 'purchased');
  await q("DELETE FROM user_item_unlocks WHERE user_id = ? AND item_id = 'vfx_rift_wake'", [fe.id]);
  await q('UPDATE user_accolades SET RiftJumper = 0 WHERE user_id = ?', [fe.id]);
  await q('UPDATE user_accolades_time_earned SET RiftJumper = NULL WHERE user_id = ?', [fe.id]);
  const view = await readShop(fe);
  const wake = itemIn(view, 'vfx_rift_wake');
  assert.deepEqual([wake.state, 'unlocked_at' in wake, wake.price_paid], ['owned', false, 900]);
  const again = await buy(fe, 'vfx_rift_wake', 900);
  assert.deepEqual([code(again), again.body.data.status], ['ok', 'owned']);
  assert.deepEqual(await unlocks(fe.id), [], 'still no unlock row: not earned');
});

test('no user_stats row: INTERNAL, nothing written; the foreign keys refuse a hand-made grant and an unowned equip', { skip }, async () => {
  const gi = ctx.gi;
  await fund(gi, 500);
  await q('DELETE FROM user_stats WHERE user_id = ?', [gi.id]);
  const r = await buy(gi, 'frame_brass', 200);
  assert.deepEqual([code(r), r.status], ['INTERNAL', 500]);
  assert.deepEqual([await owned(gi.id), (await ledger(gi.id)).filter((x) => x.source === 'purchase')], [[], []]);
  assert.equal(code(await http(ctx.pub, 'GET', '/v1/shop', { headers: headers(gi.install, gi.session) })), 'INTERNAL', 'the read too');
  await q('INSERT INTO user_stats (user_id, currency_amount, currency_earned_alltime) VALUES (?, 500, 500)', [gi.id]);

  await assert.rejects(q("INSERT INTO user_items (user_id, item_id, price_paid, ledger_ref) VALUES (?, 'frame_brass', 0, 'purchase:frame_brass')", [gi.id]),
    (e) => e.code === 'ER_NO_REFERENCED_ROW_2', 'no item owned without the ledger row that paid for it');
  await assert.rejects(q("INSERT INTO user_loadout (user_id, slot, item_id) VALUES (?, 'card_frame', 'frame_brass')", [gi.id]),
    (e) => e.code === 'ER_NO_REFERENCED_ROW_2', 'nothing unowned is equipped');
});

// --- races -------------------------------------------------------------------------------------------------------

const TOTALS_LOCK = /FROM user_stats WHERE user_id = \? FOR UPDATE/;

test('the same item bought five times at once: one purchased, four owned, never INTERNAL; one row, one charge', { skip }, async () => {
  const hy = ctx.hy;
  await fund(hy, 1000);
  // Held open: a second purchase waits on the first's user_stats lock, then reads its row.
  const { db, state } = interleaved(TOTALS_LOCK, () => buy(hy, 'sfx_retro_jump', 250));
  const first = await shop.purchaseItem(hy.id, 'sfx_retro_jump', 250, { catalog: CATALOG, db });
  const second = await state.during;
  assert.equal(state.fired, true, 'the hook found the lock (the measurement works)');
  assert.equal(state.doneInHold, false, 'the second waited on the first\'s lock');
  assert.equal(first.status, 'purchased');
  assert.deepEqual([code(second), second.body.data.status, second.body.data.balance], ['ok', 'owned', 750]);

  const answers = await Promise.all(Array.from({ length: 5 }, () => buy(hy, 'background_nebula', 500)));
  assert.deepEqual(answers.map(code), Array(5).fill('ok'), JSON.stringify(answers.map((a) => a.body)));
  assert.deepEqual(answers.map((a) => a.body.data.status).sort(), ['owned', 'owned', 'owned', 'owned', 'purchased']);
  assert.deepEqual(new Set(answers.map((a) => a.body.data.balance)), new Set([250]));
  const rows = (await ledger(hy.id)).filter((x) => x.source === 'purchase');
  assert.deepEqual(rows.map((x) => [x.ref, x.amount]), [['purchase:sfx_retro_jump', -250], ['purchase:background_nebula', -500]]);
  assert.equal((await totals(hy.id)).amount, 250);

  // The hostile table's twenty at once, past the pool's ten connections.
  await fund(hy, 500);
  const twenty = await Promise.all(Array.from({ length: 20 }, () => buy(hy, 'star_blue_giant', 500)));
  assert.deepEqual(twenty.map(code), Array(20).fill('ok'));
  assert.equal(twenty.filter((a) => a.body.data.status === 'purchased').length, 1);
  assert.equal((await totals(hy.id)).amount, 250);
});

test('two items at once with the balance for one: one purchased, one INSUFFICIENT_PAYLOAD', { skip }, async () => {
  const io = ctx.io;
  await fund(io, 400);
  const { db, state } = interleaved(TOTALS_LOCK, () => buy(io, 'planets_ringed', 400));
  const first = await shop.purchaseItem(io.id, 'vfx_ion_trail', 400, { catalog: CATALOG, db });
  const second = await state.during;
  assert.deepEqual([state.fired, state.doneInHold, first.status], [true, false, 'purchased']);
  assert.deepEqual([code(second), second.body.error.details], ['INSUFFICIENT_PAYLOAD', { balance: 0, price: 400 }]);

  await fund(io, 300);
  const both = await Promise.all([buy(io, 'decor_pennant', 300), buy(io, 'dressing_satellites', 300)]);
  assert.deepEqual(both.map(code).sort(), ['INSUFFICIENT_PAYLOAD', 'ok']);
  assert.equal((await totals(io.id)).amount, 0);
  assert.equal((await owned(io.id)).length, 2);
});

test('two fresh accounts buying at once, one held open after its ownership read: neither waits on the other or deadlocks', { skip }, async () => {
  // The two newest accounts own nothing, so their user_items reads fall in one gap of the primary key. At REPEATABLE READ
  // each locking read of the missing row would take that gap, and each insert would wait on the other's: a deadlock.
  // The purchase runs READ COMMITTED, which takes no gap locks; this is the test that holds that setting.
  const one = await signUp('Shop_Gap_One');
  const two = await signUp('Shop_Gap_Two');
  await fund(one, 300);
  await fund(two, 300);
  const { db, state } = interleaved(/FROM user_items\s+WHERE user_id = \? AND item_id = \? LOCK IN SHARE MODE/, () => buy(two, 'frame_brass', 200));
  const first = await shop.purchaseItem(one.id, 'frame_brass', 200, { catalog: CATALOG, db });
  const second = await state.during;
  assert.equal(state.fired, true, 'the hook found the ownership read (the measurement works)');
  assert.equal(state.doneInHold, true, 'the other account\'s purchase did not wait on this one');
  assert.deepEqual([first.status, first.balance], ['purchased', 100]);
  assert.deepEqual([code(second), second.body.data && second.body.data.status, second.body.data && second.body.data.balance], ['ok', 'purchased', 100], JSON.stringify(second.body));
  for (const p of [one, two]) assert.deepEqual(await owned(p.id), [{ item_id: 'frame_brass', price_paid: 200, ledger_ref: 'purchase:frame_brass' }]);
});

test('a purchase and a credit at once: both land, in order, and the balance is the ledger\'s sum', { skip }, async () => {
  const jo = ctx.jo;
  await fund(jo, 300);
  const { db, state } = interleaved(TOTALS_LOCK, () => credit(jo, [run('jo-race-0001', 100)]));
  const bought = await shop.purchaseItem(jo.id, 'decor_pennant', 300, { catalog: CATALOG, db });
  const paid = await state.during;
  assert.deepEqual([state.fired, state.doneInHold, bought.status, bought.balance], [true, false, 'purchased', 0]);
  assert.deepEqual([paid.balance, paid.entries], [100, [{ ref: 'run:jo-race-0001', status: 'applied', credited: 100 }]]);
  const rows = await ledger(jo.id);
  assert.deepEqual(rows.slice(-2), [
    { ref: 'purchase:decor_pennant', source: 'purchase', amount: -300, balance_after: 0 },
    { ref: 'run:jo-race-0001', source: 'sp_run', amount: 100, balance_after: 100 },
  ]);
  const t = await totals(jo.id);
  assert.deepEqual([t.amount, t.earned], [100, 400]);
  assert.equal(t.amount, ctx.opening.get(jo.id).amount + rows.reduce((s, x) => s + x.amount, 0));
  // The same from the routes, many times over.
  for (let i = 0; i < 5; i++) {
    await fund(jo, 50);
    const id = ['frame_brass', 'sfx_retro_jump', 'planets_ringed', 'dressing_lanterns', 'star_blue_giant'][i];
    const price = CATALOG.byId.get(id).price;
    await fund(jo, price);
    await Promise.all([buy(jo, id, price), credit(jo, [run(`jo-race-loop-${i}`, 7)])]);
    const r = await ledger(jo.id);
    assert.equal((await totals(jo.id)).amount, ctx.opening.get(jo.id).amount + r.reduce((s, x) => s + x.amount, 0), `round ${i}`);
  }
});

test('a delete landing during a purchase or an equip: AUTH_INVALID, or done before the delete -- never an error', { skip }, async () => {
  // After the route's checks, before the transaction: AUTH_INVALID, nothing written.
  const ka = ctx.ka;
  await fund(ka, 500);
  const early = await deletedAtTransaction(ka.id, () => buy(ka, 'frame_brass', 200));
  assert.equal(early.fired, true, 'the delete landed (the measurement works)');
  assert.deepEqual([code(early.r), early.r.status, early.r.body.error.scope], ['AUTH_INVALID', 401, 'account']);
  assert.deepEqual(await q('SELECT COUNT(*) AS n FROM payload_ledger WHERE user_id = ?', [ka.id]), [{ n: 0 }]);
  const lu = ctx.lu;
  const earlyEquip = await deletedAtTransaction(lu.id, () => equip(lu, 'card_frame', ''));
  assert.deepEqual([earlyEquip.fired, code(earlyEquip.r), earlyEquip.r.status], [true, 'AUTH_INVALID', 401]);
  assert.deepEqual(await loadoutRows(lu.id), []);

  // Inside the purchase's lock: the delete waits for it, then takes everything.
  const mi = ctx.mi;
  await fund(mi, 500);
  const { db, state } = interleaved(/FROM users WHERE user_id = \? LOCK IN SHARE MODE/, () => deleteUser(mi.id));
  const bought = await shop.purchaseItem(mi.id, 'frame_brass', 200, { catalog: CATALOG, db });
  assert.equal(await state.during, true);
  assert.deepEqual([state.fired, state.doneInHold, bought.status], [true, false, 'purchased']);
  assert.deepEqual([await owned(mi.id), await ledger(mi.id)], [[], []], 'the delete took it after');
  assert.equal(code(await buy(mi, 'frame_brass', 200)), 'AUTH_INVALID', 'a session outliving the account');

  // Inside the equip's lock, the same.
  const no = ctx.no;
  await fund(no, 500);
  assert.equal(code(await buy(no, 'frame_brass', 200)), 'ok');
  const eq = interleaved(/FROM users WHERE user_id = \? FOR UPDATE/, () => deleteUser(no.id));
  const equipped = await shop.equipItem(no.id, 'card_frame', 'frame_brass', { catalog: CATALOG, db: eq.db });
  assert.equal(await eq.state.during, true);
  assert.deepEqual([eq.state.fired, eq.state.doneInHold, equipped.loadout.card_frame], [true, false, 'frame_brass']);
  assert.deepEqual([await loadoutRows(no.id), await owned(no.id)], [[], []]);
  assert.equal(code(await equip(no, 'card_frame', '')), 'AUTH_INVALID');
  assert.deepEqual(await shop.equipItem(no.id, 'card_frame', '', { catalog: CATALOG }), { refused: 'gone' });
  assert.deepEqual(await shop.purchaseItem(no.id, 'frame_brass', 200, { catalog: CATALOG }), { status: 'gone', code: 'AUTH_INVALID', details: null });
});

// --- unlocks -----------------------------------------------------------------------------------------------------

test('a sync\'s first earn unlocks once and says so once; a later sync says []; a count lowered to 0 keeps it', { skip }, async () => {
  const ot = ctx.ot;
  const n = ctx.lines.length;
  const first = await syncAccolades(ot, { OneSmallStep: 1 });
  assert.deepEqual(first.unlocked_items, ['planets_first_steps']);
  assert.deepEqual(linesSince(n).filter((l) => l.startsWith('[shop]')), [`[shop] user ${ot.id}: unlocked planets_first_steps (accolade sync)`]);
  assert.deepEqual((await syncAccolades(ot, { OneSmallStep: 2 })).unlocked_items, []);
  const lowered = await syncAccolades(ot, { OneSmallStep: 0 });
  assert.deepEqual([lowered.user_accolades.OneSmallStep.earned, lowered.unlocked_items], [0, []]);
  const it = itemIn(await readShop(ot), 'planets_first_steps');
  assert.equal(it.state, 'available', 'never revoked');
  assert.ok(Number.isInteger(it.unlocked_at));
  assert.deepEqual(await unlocks(ot.id), ['planets_first_steps']);

  // A stale sync (an older stamp) writes nothing, and still reconciles: an accolade set since is found.
  await q('UPDATE user_accolades SET Globetrotter = 3 WHERE user_id = ?', [ot.id]);
  const r = await http(ctx.pub, 'POST', '/v1/me/accolades/sync', { headers: headers(ot.install, ot.session), body: { accolades: { _last_updated: 1000, Ghost: 9 } } });
  assert.deepEqual([r.body.data.user_accolades.Ghost.earned, r.body.data.unlocked_items], [0, ['background_atlas']]);
});

test('the pre-shop reconcile: a first-earned time with a count of 0 unlocks at the shop read; two reconciles at once report it once', { skip }, async () => {
  const pi = ctx.pi;
  await q("UPDATE user_accolades_time_earned SET Eureka = '2026-01-01 00:00:00' WHERE user_id = ?", [pi.id]);
  assert.equal((await q('SELECT Eureka FROM user_accolades WHERE user_id = ?', [pi.id]))[0].Eureka, 0, 'the count is 0');
  const n = ctx.lines.length;
  const view = await readShop(pi);
  const star = itemIn(view, 'star_eureka');
  assert.deepEqual([star.state, star.accolade_key, Number.isInteger(star.unlocked_at)], ['available', 'Eureka', true]);
  assert.ok(linesSince(n).includes(`[shop] user ${pi.id}: unlocked star_eureka (shop read)`), linesSince(n).join('\n'));
  assert.equal(linesSince(n).filter((l) => l.startsWith('[shop]')).length, 1);
  const quiet = ctx.lines.length;
  await readShop(pi);
  assert.deepEqual(linesSince(quiet).filter((l) => l.startsWith('[shop]')), [], 'nothing newly unlocked: no line');

  await q('UPDATE user_accolades SET Ghost = 1, BaitandSwitch = 2 WHERE user_id = ?', [pi.id]);
  const twice = await Promise.all([1, 2, 3].map(() => shop.reconcileUnlocks(pi.id, { catalog: CATALOG, via: 'race' })));
  assert.deepEqual(twice.flat().sort(), ['decor_ghost_veil', 'sfx_bait_chime']);
  for (const answer of twice) {
    assert.deepEqual(answer, CATALOG.items.map((i) => i.id).filter((id) => answer.includes(id)), 'each answer in catalog order');
  }
  assert.deepEqual(await unlocks(pi.id), ['decor_ghost_veil', 'sfx_bait_chime', 'star_eureka']);
});

test('the internal route unlocks for a seated player (match accolades); a deleted account\'s answer is []', { skip }, async () => {
  const ann = ctx.ann;
  await seat(ann);
  const n = ctx.lines.length;
  const r = await http(ctx.int, 'POST', '/internal/v1/match/accolades', { headers: ctx.lh, body: { user_id: ann.id, accolades: { _last_updated: ++stampSec, StepInTheArena: 1 } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.unlocked_items, ['frame_arena']);
  assert.equal(r.body.data.user_accolades.StepInTheArena.earned, 1);
  assert.ok(linesSince(n).includes(`[shop] user ${ann.id}: unlocked frame_arena (match accolades)`), linesSince(n).join('\n'));
  const again = await http(ctx.int, 'POST', '/internal/v1/match/accolades', { headers: ctx.lh, body: { user_id: ann.id, accolades: { _last_updated: ++stampSec, StepInTheArena: 2 } } });
  assert.deepEqual(again.body.data.unlocked_items, []);

  const gone = await signUp('Shop_Gone');
  await seat(gone);
  assert.equal(await deleteUser(gone.id), true);
  const dead = await http(ctx.int, 'POST', '/internal/v1/match/accolades', { headers: ctx.lh, body: { user_id: gone.id, accolades: { _last_updated: ++stampSec, StepInTheArena: 1 } } });
  assert.deepEqual(dead.body.data, { user_accolades: {}, ignored_keys: ['StepInTheArena'], unlocked_items: [] });
  assert.deepEqual(await shop.reconcileUnlocks(gone.id, { catalog: CATALOG }), []);
  assert.deepEqual(await unlocks(gone.id), []);
});

// --- the loadout and the read ------------------------------------------------------------------------------------

test('the loadout: equip an owned item, read it back three ways, clear it; each refusal writes nothing', { skip }, async () => {
  const ann = ctx.ann; // owns frame_brass
  const n = ctx.lines.length;
  const r = await equip(ann, 'card_frame', 'frame_brass');
  assert.deepEqual(r.body, { result: 'ok', data: { loadout: { ...EMPTY, card_frame: 'frame_brass' } } });
  assert.deepEqual(Object.keys(r.body.data.loadout), Object.keys(EMPTY), 'every slot, in order');
  assert.deepEqual((await http(ctx.pub, 'GET', `/v1/users/${ann.id}/loadout`, { headers: headers(ann.install) })).body.data,
    { user_id: ann.id, loadout: { ...EMPTY, card_frame: 'frame_brass' } });
  assert.deepEqual((await http(ctx.int, 'GET', `/internal/v1/users/${ann.id}/loadout`, { headers: ctx.lh })).body.data,
    { user_id: ann.id, loadout: { ...EMPTY, card_frame: 'frame_brass' } });
  assert.deepEqual((await readShop(ann)).loadout, { ...EMPTY, card_frame: 'frame_brass' });

  const before = await snapshot(ann.id);
  const refusals = [
    ['card_frame', 'frame_arena', 'not_owned'], // unlocked by the match above, not bought
    ['ship_decor', 'frame_brass', 'wrong_slot'],
    ['card_frame', 'frame_gold', 'unknown_item'],
  ];
  for (const [slot, item, why] of refusals) {
    const bad = await equip(ann, slot, item);
    assert.deepEqual([code(bad), bad.body.error.details], ['VALIDATION', { reason: why }], why);
  }
  const made = await equip(ann, 'hat', 'frame_brass');
  assert.deepEqual([code(made), made.body.error.details], ['VALIDATION', { reason: 'unknown_slot' }]);
  assert.deepEqual(await snapshot(ann.id), before, 'what was equipped stands');

  const cleared = await equip(ann, 'card_frame', '');
  assert.deepEqual(cleared.body.data.loadout, EMPTY);
  assert.deepEqual(await loadoutRows(ann.id), []);
  assert.deepEqual((await equip(ann, 'card_frame', '')).body.data.loadout, EMPTY, 'clearing an empty slot is fine');
  assert.deepEqual(linesSince(n).filter((l) => l.startsWith('[shop]')), [
    `[shop] user ${ann.id} equipped frame_brass in card_frame`, `[shop] user ${ann.id} cleared card_frame`, `[shop] user ${ann.id} cleared card_frame`,
  ]);

  const none = await http(ctx.pub, 'GET', '/v1/users/999999/loadout', { headers: headers(ann.install) });
  assert.deepEqual([none.status, code(none), none.body.error.details], [404, 'VALIDATION', { reason: 'unknown_user' }]);
  assert.deepEqual((await http(ctx.int, 'GET', '/internal/v1/users/999999/loadout', { headers: ctx.lh })).body.data, { user_id: 999999, loadout: EMPTY });
});

test('RJ 612: two equips of one account at once queue on its users row: the one that answers last answers the whole loadout', { skip }, async () => {
  const p = await signUp('EquipTwice');
  await fund(p, 1000);
  assert.equal(code(await buy(p, 'frame_brass', 200)), 'ok');
  assert.equal(code(await buy(p, 'vfx_ion_trail', 400)), 'ok');

  // The first is held after its own read of the loadout, before its commit; the second starts there.
  const answers = [];
  const note = (r) => { answers.push(r.loadout); return r; };
  const { db, state } = interleaved(/SELECT slot, item_id FROM user_loadout/,
    () => shop.equipItem(p.id, 'ship_vfx', 'vfx_ion_trail', { catalog: CATALOG }).then(note));
  await shop.equipItem(p.id, 'card_frame', 'frame_brass', { catalog: CATALOG, db }).then(note);
  await state.during;
  assert.deepEqual([state.fired, state.doneInHold], [true, false], 'the second waits for the first');
  const both = { ...EMPTY, card_frame: 'frame_brass', ship_vfx: 'vfx_ion_trail' };
  assert.deepEqual(answers, [{ ...EMPTY, card_frame: 'frame_brass' }, both]);
  assert.deepEqual(await shop.getLoadout(p.id, { catalog: CATALOG }), both);

  // Unforced: pairs of equips started together, on and off.
  for (let i = 0; i < 20; i++) {
    answers.length = 0;
    const off = i % 2 === 0;
    await Promise.all([['card_frame', off ? '' : 'frame_brass'], ['ship_vfx', off ? '' : 'vfx_ion_trail']]
      .map(([slot, item]) => shop.equipItem(p.id, slot, item, { catalog: CATALOG }).then(note)));
    assert.deepEqual(answers.at(-1), await shop.getLoadout(p.id, { catalog: CATALOG }), `pair ${i}`);
    assert.deepEqual(answers.at(-1), off ? EMPTY : both, `pair ${i}`);
  }
});

test('the loadout is validated at read time: an item gone from the catalog or moved reads "", a slot that is no slot is left out', { skip }, async () => {
  const hy = ctx.hy; // owns sfx_retro_jump, background_nebula, star_blue_giant
  assert.equal(code(await equip(hy, 'ship_sfx', 'sfx_retro_jump')), 'ok');
  assert.equal(code(await equip(hy, 'menu_background', 'background_nebula')), 'ok');
  await q("INSERT INTO user_loadout (user_id, slot, item_id) VALUES (?, 'hat', 'star_blue_giant')", [hy.id]);
  const shipped = await shop.getLoadout(hy.id, { catalog: CATALOG });
  assert.deepEqual(shipped, { ...EMPTY, ship_sfx: 'sfx_retro_jump', menu_background: 'background_nebula' });
  const later = openCatalog({ schema: 1, items: [
    { id: 'background_nebula', category: 'menu_star', source: 'shop', price: 500 },
    { id: 'frame_brass', category: 'card_frame', source: 'shop', price: 200 },
  ] });
  assert.deepEqual(await shop.getLoadout(hy.id, { catalog: later }), EMPTY, 'one gone, one moved');
  const view = await shop.getShopView(hy.id, { catalog: later });
  assert.deepEqual([view.loadout, view.items.map((i) => i.id)], [EMPTY, ['background_nebula', 'frame_brass']], 'an owned item the catalog no longer holds is not listed');
  assert.equal(itemIn(view, 'background_nebula').state, 'owned');
  assert.equal(await shop.getLoadout(999999, { catalog: CATALOG }), null);
});

test('the read: every item in file order with its state and fields, the slots, the loadout, the balance and all-time', { skip }, async () => {
  const di = ctx.di; // owns frame_arena; StepInTheArena unlocked
  await fund(di, 50);
  const view = await readShop(di);
  assert.deepEqual(Object.keys(view), ['items', 'slots', 'loadout', 'balance', 'earned_alltime']);
  assert.deepEqual(view.items.map((i) => i.id), CATALOG.items.map((i) => i.id));
  assert.deepEqual(view.slots, ['ship_decor', 'ship_vfx', 'ship_sfx', 'card_frame', 'menu_star', 'menu_background', 'menu_planets', 'menu_dressing']);
  assert.deepEqual(view.loadout, EMPTY);
  const t = await totals(di.id);
  assert.deepEqual([view.balance, view.earned_alltime], [t.amount, t.earned]);
  assert.deepEqual([view.balance, view.earned_alltime], [50, 350]);
  for (const it of view.items) {
    const c = CATALOG.byId.get(it.id);
    assert.deepEqual([it.category, it.price, it.source], [c.category, c.price, c.source], it.id);
    if (it.id === 'frame_arena') {
      assert.deepEqual(Object.keys(it), ['id', 'category', 'price', 'source', 'accolade_key', 'state', 'unlocked_at', 'acquired_at', 'price_paid']);
      assert.deepEqual([it.state, it.price_paid], ['owned', 300]);
    } else if (c.source === 'shop') {
      assert.deepEqual(Object.keys(it), ['id', 'category', 'price', 'source', 'state'], it.id);
      assert.equal(it.state, 'available');
    } else {
      assert.deepEqual(Object.keys(it), ['id', 'category', 'price', 'source', 'accolade_key', 'state'], it.id);
      assert.deepEqual([it.state, it.accolade_key], ['locked', c.accolade_key]);
    }
  }
  const r = await http(ctx.pub, 'GET', '/v1/shop?user_id=1', { headers: headers(di.install, di.session) });
  assert.deepEqual(r.body.data, view, '?user_id= is ignored');
});

test('a credit entry naming purchase is rejected; a purchase: ref under another source is a bad ref', { skip }, async () => {
  const bo = ctx.bo;
  const before = await snapshot(bo.id);
  const r = await credit(bo, [
    { ref: 'purchase:frame_brass', source: 'purchase', amount: -100 },
    { ref: 'purchase:frame_brass', source: 'purchase', amount: 5000 },
    { ref: 'purchase:frame_brass', source: 'sp_run', amount: 10 },
  ]);
  assert.deepEqual(r.entries, [
    { ref: 'purchase:frame_brass', status: 'rejected', reason: 'source not allowed here' },
    { ref: 'purchase:frame_brass', status: 'rejected', reason: 'source not allowed here' },
    { ref: 'purchase:frame_brass', status: 'rejected', reason: 'bad ref' },
  ]);
  assert.deepEqual(await snapshot(bo.id), before);
});

test('a carry after a purchase is measured against the balance plus the spending: it never gives a spend back', { skip }, async () => {
  // An account whose installs never carried (password logins on ledger builds) buys; an old install of it updates later
  // and carries what it showed. The carry is what the account would hold had it never bought, less what it holds.
  const { qu, ra } = ctx;
  await fund(qu, 500);
  assert.equal(code(await buy(qu, 'frame_brass', 200)), 'ok');
  const n = ctx.lines.length;
  const none = await credit(qu, [{ ref: 'carry', source: 'carry', amount: 400 }]);
  assert.deepEqual([none.entries, none.balance, none.earned_alltime],
    [[{ ref: 'carry', status: 'applied', credited: 0 }], 300, 500], 'a carry below what was earned gives nothing back');
  assert.deepEqual((await ledger(qu.id)).at(-1), { ref: 'carry', source: 'carry', amount: 0, balance_after: 300 });
  assert.ok(linesSince(n).includes(`[payload] user ${qu.id} (client): 1 applied, 0 duplicate, 0 rejected, 0 deferred; balance 300`));
  const twice = await credit(qu, [{ ref: 'carry', source: 'carry', amount: 9000 }]);
  assert.deepEqual([twice.entries, twice.balance], [[{ ref: 'carry', status: 'duplicate' }], 300], 'once per account, ever');

  await fund(ra, 500);
  assert.equal(code(await buy(ra, 'frame_brass', 200)), 'ok');
  assert.equal(code(await buy(ra, 'decor_pennant', 300)), 'ok');
  // In a batch, measured at its place: the run first (+50), then the carry against 50 + 500 spent.
  const some = await credit(ra, [run('ra-late-run', 50), { ref: 'carry', source: 'carry', amount: 700 }]);
  assert.deepEqual([some.entries, some.balance, some.earned_alltime], [[
    { ref: 'run:ra-late-run', status: 'applied', credited: 50 },
    { ref: 'carry', status: 'applied', credited: 150 },
  ], 200, 700], 'only what the install held beyond what the account earned');
  assert.deepEqual((await ledger(ra.id)).at(-1), { ref: 'carry', source: 'carry', amount: 150, balance_after: 200 });

  // An account that never bought: the carry is RJ 587's, max(0, amount - balance).
  const plain = await signUp('Shop_Carry');
  await fund(plain, 100);
  const first = await credit(plain, [{ ref: 'carry', source: 'carry', amount: 250 }]);
  assert.deepEqual([first.entries, first.balance], [[{ ref: 'carry', status: 'applied', credited: 150 }], 250]);
});

test('every balance is its opening balance plus its ledger; all-time the opening plus the positive rows', { skip }, async () => {
  let checked = 0;
  for (const [uid, open] of ctx.opening) {
    const [row] = await q('SELECT currency_amount AS a, currency_earned_alltime AS e FROM user_stats WHERE user_id = ?', [uid]);
    if (!row) continue; // deleted
    const rows = await ledger(uid);
    assert.equal(Number(row.a), open.amount + rows.reduce((s, x) => s + x.amount, 0), `user ${uid}: balance`);
    if (uid !== ctx.gi.id) assert.equal(Number(row.e), open.earned + rows.filter((x) => x.amount > 0).reduce((s, x) => s + x.amount, 0), `user ${uid}: all-time`);
    if (rows.length) assert.equal(rows.at(-1).balance_after, Number(row.a), `user ${uid}: the last row's balance_after`);
    if (rows.some((x) => x.source === 'purchase')) checked += 1;
  }
  assert.ok(checked >= 8, `accounts with purchases: ${checked}`);
});
