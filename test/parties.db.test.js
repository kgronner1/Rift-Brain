'use strict';
// RJ 604 stage 1 end to end over the real stores (Wobble Planet specs/friends.md, 2.9): friendships, blocks, invite
// links and accounts read by POST /v1/party/join from a database built from migrations/; the party in the long-poll
// (a guest's too); join_party; PARTY_UNAVAILABLE from a real block; away and PARTY_AWAY; KICK; unfriending and an
// account's delete taking members out, with each party_exit. RJ 612: each member's loadout, read at the join through
// storage/shop.js partyLoadout (as app.js wires it) exactly as GET /v1/users/:id/loadout answers it, and an equip or a
// clear over PUT /v1/me/loadout waking a mate's held poll. Runs only with RJ_TEST_DB set (see migrate.db.test.js);
// this file uses its own database, <name>_parties.
const test = require('node:test');
const assert = require('node:assert/strict');
const { migrate } = require('../src/migrate');
const { initDB, getDB } = require('../src/db');
const { createPublicApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession, verify } = require('../src/auth/tokens');
const { createSocialHub } = require('../src/social/hub');
const { openCatalog, SLOTS } = require('../src/contract/shop');
const { partyLoadout } = require('../src/storage/shop');
const { SESSION_KEY, JOIN_KEY, FP_A, ENV, makeRegistry, beat, quietLogger } = require('./match_fixture');

const URL_ENV = process.env.RJ_TEST_DB;
const CATALOG = openCatalog();
const skip = URL_ENV ? false : 'RJ_TEST_DB is not set';
const ctx = {};
let seq = 0;

test.before(async () => {
  if (skip) return;
  const mysql = require('mysql2/promise');
  const url = new URL(URL_ENV);
  const base = decodeURIComponent(url.pathname.replace(/^\//, ''));
  assert.match(base, /test/, 'RJ_TEST_DB must name a database containing "test": it is dropped');
  const name = `${base}_parties`;
  const auth = { host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) };
  const admin = await mysql.createConnection({ ...auth, multipleStatements: true });
  await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET latin1`);
  const c = await mysql.createConnection({ ...auth, database: name, multipleStatements: true });
  await migrate(c, { log: () => {} });
  ctx.conn = c;
  ctx.admin = admin;
  ctx.name = name;
  initDB({ ...auth, database: name });

  ctx.restore = [];
  for (const m of ['log', 'warn', 'error']) {
    const orig = console[m];
    console[m] = () => {};
    ctx.restore.push(() => { console[m] = orig; });
  }
  ctx.m = makeRegistry({ logger: quietLogger(), readLoadout: (uid) => partyLoadout(uid, { catalog: CATALOG }) });
  const remote = createRemoteConfig({ env: 'dev', url: null, log: { info() {}, warn() {}, error() {} } });
  remote._set(ctx.m.view);
  ctx.social = createSocialHub({
    presenceOf: ctx.m.reg.presenceOf, lobbyOf: ctx.m.reg.lobbyOf, partyOf: ctx.m.reg.partyOf,
    partyExitOf: ctx.m.reg.partyExitOf, partyMates: ctx.m.reg.partyMates, now: () => ctx.m.clock.t,
    logger: quietLogger(), epoch: 'db',
  });
  ctx.m.reg.onPresence(ctx.social.presenceChanged);
  ctx.m.reg.onParty(ctx.social.partyChanged);
  ctx.pub = await new Promise((resolve) => {
    const app = createPublicApp(null, { v1: {
      env: { ...ENV, SESSION_KEY, JOIN_URL_BASE: 'https://join.example.test/dev' }, remote, now: () => ctx.m.clock.t,
      match: ctx.m.reg, social: ctx.social, catalog: CATALOG,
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

// A new account (or guest) straight into users. Resolves its id.
async function user(prefix = 'pilot', { guest = false } = {}) {
  const n = ++seq;
  const uname = `${prefix}_${n}`;
  const [r] = await getDB().query('INSERT INTO users (username, email, password, is_guest) VALUES (?, ?, ?, ?)',
    [uname, guest ? null : `${uname.toLowerCase()}@example.test`, guest ? null : 'x', guest ? 1 : 0]);
  return r.insertId;
}

async function call(method, urlPath, uid, body) {
  const headers = {
    'X-RJ-Api': '1', 'X-RJ-Build': '1', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
    'X-RJ-Platform': 'android', 'X-RJ-Install': `install-${uid}`,
    Authorization: `Bearer ${signSession({ uid, env: 'dev', nowSec: Math.floor(ctx.m.clock.t / 1000), keyHex: SESSION_KEY }).token}`,
  };
  const init = { method, headers };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(`http://127.0.0.1:${ctx.pub.address().port}${urlPath}`, init);
  return { status: r.status, body: await r.json() };
}

const code = (r) => (r.body.result === 'error' ? r.body.error.code : r.body.result);
const data = (r) => {
  assert.equal(r.body.result, 'ok', JSON.stringify(r.body));
  return r.body.data;
};
const poll = async (uid) => data(await call('GET', '/v1/me/social?party=1', uid));

test('a party over the real stores: an in-app invite and a link (a guest), the long-poll, join_party, a block, away, a kick, an unfriend, a delete', { skip }, async () => {
  const [lead, friend, stranger, extra] = [await user('lead'), await user('friend'), await user('stranger'), await user('extra')];
  const guest = await user('guest', { guest: true });
  const uname = async (uid) => (await getDB().query('SELECT username FROM users WHERE user_id = ?', [uid]))[0][0].username;

  // Friends by the routes; the leader's app polls with party=1; an in-app invite; {friend} joins.
  data(await call('POST', '/v1/friends/requests', lead, { user_id: friend }));
  data(await call('POST', `/v1/friends/requests/${lead}/accept`, friend));
  assert.equal(code(await call('POST', '/v1/party/join', friend, { friend: lead })), 'INVITE_INVALID');
  data(await call('POST', `/v1/friends/${friend}/invite`, lead));
  assert.deepEqual(data(await call('POST', '/v1/party/join', friend, { friend: lead })), { party: null }, 'no party=1 poll from the leader yet');
  await poll(lead);
  const p = data(await call('POST', '/v1/party/join', friend, { friend: lead })).party;
  assert.deepEqual([p.leader, p.members.map((m) => [m.user_id, m.username, m.slot, m.guest])],
    [lead, [[lead, await uname(lead), 1, false], [friend, await uname(friend), 2, false]]]);
  assert.deepEqual((await poll(friend)).invites, [], 'the in-app invite went');

  // A guest opens the leader's link: a guest's poll with party=1 shows the party.
  const id = data(await call('POST', '/v1/me/invites', lead)).invite.id;
  assert.equal(code(await call('GET', '/v1/me/social', guest)), 'ACCOUNT_REQUIRED');
  assert.equal((await poll(guest)).party, null);
  data(await call('POST', '/v1/party/join', guest, { invite: id }));
  const gv = await poll(guest);
  assert.deepEqual(gv.party.members.map((m) => [m.user_id, m.slot, m.guest]), [[lead, 1, false], [friend, 2, false], [guest, 3, true]]);
  assert.deepEqual([gv.friends, gv.incoming, gv.outgoing], [[], [], []]);

  // A block between the stranger and a member: PARTY_UNAVAILABLE, naming no one.
  data(await call('POST', '/v1/blocks', friend, { user_id: stranger, kind: 'block' }));
  const r = await call('POST', '/v1/party/join', stranger, { invite: id });
  assert.deepEqual([r.status, r.body.error.code, r.body.error.message], [403, 'PARTY_UNAVAILABLE', "You can't join that party."]);

  // The leader quickplays: the members are called; the friend's join_party takes the held seat.
  await poll(friend);
  assert.equal((await call('POST', '/v1/match/join', lead, { mode: 'quickplay' })).body.result, 'queued');
  const lobby = [...ctx.m.reg.lobbies.values()][0];
  await ctx.m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.deepEqual((await poll(friend)).party.call, { ref: lobby.ref, expires_in: 15 });
  const j = data(await call('POST', '/v1/match/join', friend, { mode: 'join_party' }));
  const tok = verify(j.join_token, { keyHex: JOIN_KEY, typ: 'j', env: 'dev', nowSec: Math.floor(ctx.m.clock.t / 1000) });
  assert.equal(tok.payload.lobby, lobby.id);

  // The guest's app goes away: the leader's next join is PARTY_AWAY until the guest polls again.
  assert.deepEqual(data(await call('POST', '/v1/party/away', guest, {})), {});
  assert.deepEqual((await poll(lead)).party.members.map((m) => m.away), [false, false, true]);
  const pa = await call('POST', '/v1/match/join', lead, { mode: 'create_private' });
  assert.deepEqual([pa.status, pa.body.error.code], [409, 'PARTY_AWAY']);
  await poll(guest);

  // A fourth joins by the link (a seat held for them at once) and the leader kicks them: party_exit, kicked by name.
  await poll(extra);
  assert.equal(data(await call('POST', '/v1/party/join', extra, { invite: id })).party.call.ref, lobby.ref);
  assert.deepEqual(data(await call('POST', '/v1/party/kick', lead, { user_id: extra })).party.members.map((m) => m.user_id), [lead, friend, guest]);
  const kv = await poll(extra);
  assert.deepEqual([kv.party, kv.party_exit.reason, kv.party_exit.by], [null, 'kicked', await uname(lead)]);

  // The friend unfriends the leader: they came by the leader's in-app invite, so they leave (`removed`). The guest
  // came by a link.
  data(await call('DELETE', `/v1/friends/${lead}`, friend));
  assert.deepEqual((await poll(lead)).party.members.map((m) => m.user_id), [lead, guest]);
  const fv = await poll(friend);
  assert.deepEqual([fv.party, fv.party_exit.reason], [null, 'removed']);

  // The guest's account is deleted: the party, left with its leader, ends (`ended` for the leader).
  data(await call('DELETE', '/v1/me', guest, {}));
  const lv = await poll(lead);
  assert.deepEqual([lv.party, lv.party_exit.reason], [null, 'ended']);
  assert.equal(ctx.m.reg.parties.size, 0);
});

test('RJ 612: each member\'s loadout over the real stores -- read at the join as GET /v1/users/:id/loadout answers it (a guest\'s too), the leader\'s menu slots; an equip and a clear wake a mate\'s held poll', { skip }, async () => {
  const [lead, mem] = [await user('lead'), await user('mem')];
  const guest = await user('guest', { guest: true });
  const own = async (uid, items) => {
    await getDB().query('INSERT INTO user_stats (user_id, currency_amount, currency_earned_alltime) VALUES (?, 5000, 5000)', [uid]);
    for (const [item, price] of items) assert.equal(code(await call('POST', '/v1/shop/purchase', uid, { item_id: item, price })), 'ok');
  };
  const equip = async (uid, slot, item) => data(await call('PUT', '/v1/me/loadout', uid, { slot, item_id: item })).loadout;
  const pub = async (uid) => data(await call('GET', `/v1/users/${uid}/loadout`, uid)).loadout;
  await own(lead, [['star_blue_giant', 500], ['decor_pennant', 300], ['planets_ringed', 400]]);
  await own(mem, [['vfx_ion_trail', 400], ['frame_brass', 200]]);
  await equip(lead, 'menu_star', 'star_blue_giant');
  await equip(lead, 'ship_decor', 'decor_pennant');
  await equip(mem, 'ship_vfx', 'vfx_ion_trail');

  await poll(lead);
  const id = data(await call('POST', '/v1/me/invites', lead)).invite.id;
  const p = data(await call('POST', '/v1/party/join', mem, { invite: id })).party;
  assert.deepEqual(p.members.map((m) => [m.user_id, m.loadout]), [[lead, await pub(lead)], [mem, await pub(mem)]]);
  assert.deepEqual([p.members[0].loadout.menu_star, p.members[0].loadout.ship_decor, p.members[1].loadout.ship_vfx],
    ['star_blue_giant', 'decor_pennant', 'vfx_ion_trail']);
  for (const m of p.members) assert.deepEqual(Object.keys(m.loadout), [...SLOTS]);
  data(await call('POST', '/v1/party/join', guest, { invite: id }));
  const gv = await poll(guest);
  assert.deepEqual(gv.party.members.map((m) => m.loadout), [await pub(lead), await pub(mem), await pub(guest)], 'a guest sees and is seen');

  // The leader equips a menu slot and clears a ship slot; the member's held poll wakes each time with it.
  for (const [slot, item] of [['menu_planets', 'planets_ringed'], ['ship_decor', '']]) {
    const v = (await poll(mem)).version;
    const held = call('GET', `/v1/me/social?party=1&since=${encodeURIComponent(v)}&wait=25`, mem);
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    const worn = await equip(lead, slot, item);
    const woke = data(await held);
    assert.ok(Date.now() - t0 < 5000, 'woken by the equip, not the wait');
    assert.notEqual(woke.version, v);
    assert.deepEqual(woke.party.members[0].loadout, worn);
    assert.deepEqual(worn, await pub(lead));
    assert.equal(worn[slot], item);
  }
  assert.deepEqual((await poll(guest)).party.members[0].loadout, await pub(lead));

  for (const uid of [guest, mem]) await call('POST', '/v1/party/leave', uid, {});
  assert.equal(ctx.m.reg.parties.of(lead), null);
});
