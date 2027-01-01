'use strict';
// RJ 604 stage 1 over HTTP with no database (Wobble Planet specs/friends.md, 2.9): POST /v1/party/join's checks in
// order ({friend} and {invite}), its answers ({party} as the view's, {party: null}) and the in-app invites it drops
// (only on a join that succeeds); PARTY_OTHER_VERSION's message, action and details.update; PARTY_MATCH_FULL; its reads
// outside the registry's lock and again after the join (a block racing it); POST /v1/party/leave, kick, return and
// away; GET /v1/me/social?party=1 (a guest's view, the party, party_exit, a held poll woken for a non-friend);
// join_party, PARTY_AWAY and a party's LOBBY_FULL through /v1/match/join; and a block, an unfriend and an account
// deletion taking members out. RJ 632: POST /v1/me/closed, and an inviter with no app open away from the party's first
// moment. RJ 612: each member's `loadout` (read at the join, the leader's at the party's making),
// an equip over PUT /v1/me/loadout waking the other members' held polls, a refused equip changing nothing. The stores
// are test fakes (friends_fixture.js, an invite store and a shop store); parties.db.test.js drives the real ones.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublicApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession, verify } = require('../src/auth/tokens');
const { CODES } = require('../src/contract/codes');
const { createSocialHub } = require('../src/social/hub');
const { newInviteId } = require('../src/storage/invites');
const { JOINS_PER_HOUR, LEAVES_PER_HOUR, AWAYS_PER_HOUR } = require('../src/routes/v1/party');
const { SOCIAL_POLLS_PER_HOUR } = require('../src/routes/v1/friends');
const { CLOSES_PER_HOUR } = require('../src/routes/v1/me');
const { ADMITTED_HOLD_MS, SEAT_RESERVATION_MS } = require('../src/match/registry');
const { SLOTS } = require('../src/contract/shop');
const { SESSION_KEY, JOIN_KEY, FP_A, FP_B, ENV, makeRegistry, beat, quietLogger } = require('./match_fixture');
const { fakeFriends } = require('./friends_fixture');

const EMPTY = Object.freeze(Object.fromEntries(SLOTS.map((x) => [x, ''])));

// 7..12 are accounts; 20 and 21 are guests.
const USERS = {
  7: { username: 'nova' }, 8: { username: 'vega' }, 9: { username: 'rigel' }, 10: { username: 'deneb' },
  11: { username: 'altair' }, 12: { username: 'sirius' }, 20: { username: 'Pilot-2020', guest: true },
  21: { username: 'Pilot-2121', guest: true },
};

function headers(extra = {}) {
  return {
    'X-RJ-Api': '1', 'X-RJ-Build': '29612345', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
    'X-RJ-Platform': 'android', 'X-RJ-Install': 'install-1', ...extra,
  };
}

function fakeTimers(clock) {
  const pending = new Set();
  return {
    set(fn, ms) { const h = { fn, at: clock.t + ms }; pending.add(h); return h; },
    clear(h) { pending.delete(h); },
    run() { for (const h of [...pending]) if (h.at <= clock.t && pending.delete(h)) h.fn(); },
  };
}

function fakeInvites(friends) {
  const rows = new Map();
  return {
    rows,
    async mintInvite(uid, { now }) {
      const id = newInviteId();
      rows.set(id, { user_id: uid, expiresAt: now + 86400 * 1000 });
      return { id, expires_in: 86400 };
    },
    async findInvite(id, { now }) {
      const r = rows.get(id);
      const a = r && friends.accounts.get(r.user_id);
      if (!r || r.expiresAt <= now || !a) return null;
      return { id, user_id: r.user_id, username: a.username, expires_in: Math.ceil((r.expiresAt - now) / 1000) };
    },
  };
}

// RJ 612: the shop's tables as the party routes see them: what each account wears (EMPTY unless set), an equip that
// changes it (refused not_owned for an item in `unowned`), and the registry's readLoadout over it (`reads` counts them).
function fakeShop(friends) {
  const worn = new Map();
  const shop = {
    worn,
    unowned: new Set(),
    reads: [],
    async getLoadout(uid) {
      shop.reads.push(uid);
      if (!friends.accounts.has(uid)) return null;
      return { ...EMPTY, ...(worn.get(uid) || {}) };
    },
    async equipItem(uid, slot, itemId) {
      if (!friends.accounts.has(uid)) return { refused: 'gone' };
      if (shop.unowned.has(itemId)) return { refused: 'not_owned' };
      worn.set(uid, { ...(worn.get(uid) || {}), [slot]: itemId });
      return { loadout: { ...EMPTY, ...worn.get(uid) } };
    },
  };
  return shop;
}

async function start(t, { flags = {} } = {}) {
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, () => {});
  const logger = quietLogger();
  const friends = fakeFriends(USERS);
  const shop = fakeShop(friends);
  const m = makeRegistry({ logger, readLoadout: (uid) => shop.getLoadout(uid) });
  Object.assign(m.view.flags, flags);
  const remote = createRemoteConfig({ env: 'dev', url: null });
  remote._set(m.view);
  const now = () => m.clock.t;
  friends.userExists = async (uid) => friends.accounts.has(uid);
  friends.verifyUserPassword = async (uid) => (friends.accounts.has(uid) ? 'ok' : 'gone');
  friends.deleteUser = async (uid) => {
    const had = friends.accounts.has(uid);
    friends.deleteAccount(uid);
    return had;
  };
  const invites = fakeInvites(friends);
  const timers = fakeTimers(m.clock);
  const social = createSocialHub({
    store: friends, now, presenceOf: m.reg.presenceOf, lobbyOf: m.reg.lobbyOf, partyOf: m.reg.partyOf,
    partyExitOf: m.reg.partyExitOf, partyMates: m.reg.partyMates, timers, logger, epoch: 'test',
  });
  m.reg.onPresence(social.presenceChanged);
  m.reg.onParty(social.partyChanged);
  const findUser = async (uid) => {
    const a = friends.accounts.get(uid);
    return a ? { user_id: uid, username: a.username, guest: !!a.guest } : null;
  };
  const app = createPublicApp(null, { v1: {
    env: { ...ENV, SESSION_KEY, JOIN_URL_BASE: 'https://join.example.test' }, remote, now, match: m.reg, findUser,
    friendStore: friends, accountStore: friends, inviteStore: invites, social, shopStore: shop,
  } });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  // A poll still held when a test fails would keep the server (and the whole file) open.
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = (uid) => signSession({ uid, env: 'dev', nowSec: Math.floor(m.clock.t / 1000), keyHex: SESSION_KEY }).token;
  const call = async (method, path, { uid = 7, body, hdr = {} } = {}) => {
    const h = headers({ 'X-RJ-Install': `install-${uid}`, ...hdr });
    if (uid) h.Authorization = `Bearer ${session(uid)}`;
    const init = { method, headers: h };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const r = await fetch(base + path, init);
    return { status: r.status, body: await r.json() };
  };
  const poll = (uid, query = '?party=1', hdr = {}) => call('GET', `/v1/me/social${query}`, { uid, hdr });
  const join = (uid, b) => call('POST', '/v1/party/join', { uid, body: b });
  const leave = (uid) => call('POST', '/v1/party/leave', { uid, body: {} });
  const kick = (uid, target) => call('POST', '/v1/party/kick', { uid, body: { user_id: target } });
  const back = (uid) => call('POST', '/v1/party/return', { uid, body: {} });
  const away = (uid) => call('POST', '/v1/party/away', { uid, body: {} });
  const close = (uid, hdr = {}) => call('POST', '/v1/me/closed', { uid, body: {}, hdr });
  const matchJoin = (uid, b) => call('POST', '/v1/match/join', { uid, body: b });
  const mint = async (uid) => ok(await call('POST', '/v1/me/invites', { uid })).invite.id;
  const inviteFriend = async (from, to) => ok(await call('POST', `/v1/friends/${to}/invite`, { uid: from }));
  const equip = (uid, slot, itemId) => call('PUT', '/v1/me/loadout', { uid, body: { slot, item_id: itemId } });
  return {
    ...m, call, poll, join, leave, kick, back, away, close, matchJoin, mint, inviteFriend, equip, friends, invites, social, shop,
  };
}

function assertError(r, code, { message } = {}) {
  assert.equal(r.body.result, 'error', JSON.stringify(r.body));
  const e = r.body.error;
  assert.equal(e.code, code);
  assert.equal(r.status, CODES[code].status);
  assert.equal(e.retry.kind, CODES[code].retry.kind);
  assert.equal(e.scope, CODES[code].scope);
  assert.equal(e.action.kind, CODES[code].action.kind);
  if (message !== undefined) assert.equal(e.message, message);
}

const ok = (r) => {
  assert.equal(r.body.result, 'ok', JSON.stringify(r.body));
  return r.body.data;
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('party/join {friend}: in order, VALIDATION (shape), {party: null} while off, AUTH_INVALID, ACCOUNT_REQUIRED, NOT_FRIENDS, INVITE_INVALID; then {party: null} for an inviter without parties, keeping the invite', async (t) => {
  const s = await start(t, { flags: { parties: false } });
  assertError(await s.call('POST', '/v1/party/join', { uid: 0, body: { friend: 8 } }), 'AUTH_REQUIRED');
  for (const b of [{}, { friend: 8, invite: 'x' }, { friend: 'x' }, { friend: 0 }, { invite: 7 }]) {
    assertError(await s.join(8, b), 'VALIDATION');
  }
  assertError(await s.join(8, {}), 'VALIDATION', { message: 'Send the invite to join, or the friend.' });
  assertError(await s.join(8, { invite: 7 }), 'VALIDATION', { message: 'Send the invite to join.' });
  assert.deepEqual(ok(await s.join(99, { friend: 7 })), { party: null }, 'off: nothing read, nothing refused');
  s.view.flags.parties = true;
  s.view.flags.friends = false;
  assert.deepEqual(ok(await s.join(8, { friend: 7 })), { party: null }, 'parties need flags.friends');
  s.view.flags.friends = true;

  assertError(await s.join(99, { friend: 7 }), 'AUTH_INVALID');
  assertError(await s.join(20, { friend: 7 }), 'ACCOUNT_REQUIRED');
  assertError(await s.join(8, { friend: 7 }), 'NOT_FRIENDS');
  assertError(await s.join(8, { friend: 8 }), 'NOT_FRIENDS', {});
  s.friends.befriend(7, 8);
  assertError(await s.join(8, { friend: 7 }), 'INVITE_INVALID', {});
  await s.inviteFriend(7, 8);
  await s.friends.setBlock(8, 7, 'block');
  assertError(await s.join(8, { friend: 7 }), 'NOT_FRIENDS', {});
  await s.friends.removeBlock(8, 7);
  s.friends.befriend(7, 8);

  // 7's app has never polled with party=1 (a build without parties): {party: null}, and the invite stays for join_user.
  s.social.invite(7, 'nova', 8);
  ok(await s.poll(7, ''));
  assert.deepEqual(ok(await s.join(8, { friend: 7 })), { party: null });
  assert.deepEqual(s.social.invitersOf(8), [7]);
  assert.equal(s.reg.parties.size, 0);
});

test('party/join {friend}: {party} as the view shows it; 7 leads, the invite is dropped; ok {party} again in it', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  ok(await s.poll(7));
  ok(await s.poll(8));
  await s.inviteFriend(7, 8);
  const d = ok(await s.join(8, { friend: 7 }));
  assert.deepEqual(Object.keys(d), ['party']);
  assert.deepEqual(d.party, {
    id: s.reg.parties.of(7).id,
    leader: 7,
    members: [
      { user_id: 7, username: 'nova', slot: 1, presence: 'online', guest: false, with_leader: false, away: false, loadout: EMPTY },
      { user_id: 8, username: 'vega', slot: 2, presence: 'online', guest: false, with_leader: false, away: false, loadout: EMPTY },
    ],
  });
  assert.deepEqual(s.social.invitersOf(8), [], 'joining drops the friend\'s in-app invite');
  assertError(await s.join(8, { friend: 7 }), 'INVITE_INVALID', {});
  const poll8 = ok(await s.poll(8));
  assert.deepEqual(poll8.party, d.party, 'the long-poll\'s party is the same');
});

test('RJ 612: every member\'s entry carries `loadout`, every slot of SLOTS, read at the join -- the leader\'s at the party\'s making, its menu slots too; a later join reads only what is not known', async (t) => {
  const s = await start(t);
  s.shop.worn.set(7, { menu_star: 'star_blue_giant', menu_background: 'background_nebula', ship_decor: 'decor_pennant' });
  s.shop.worn.set(8, { ship_vfx: 'vfx_ion_trail', card_frame: 'frame_brass' });
  s.friends.befriend(7, 8);
  ok(await s.poll(7));
  ok(await s.poll(8));
  await s.inviteFriend(7, 8);
  const d = ok(await s.join(8, { friend: 7 }));
  const lead = { ...EMPTY, menu_star: 'star_blue_giant', menu_background: 'background_nebula', ship_decor: 'decor_pennant' };
  const vega = { ...EMPTY, ship_vfx: 'vfx_ion_trail', card_frame: 'frame_brass' };
  assert.deepEqual(d.party.members.map((x) => [x.user_id, x.loadout]), [[7, lead], [8, vega]]);
  for (const x of d.party.members) assert.deepEqual(Object.keys(x.loadout), [...SLOTS], 'every slot, in order');
  assert.deepEqual(ok(await s.poll(8)).party, d.party, 'the long-poll\'s party is the same');
  assert.deepEqual(s.shop.reads.sort((a, b) => a - b), [7, 8], 'the joiner and the inviter, once each');

  s.shop.reads.length = 0;
  const id = await s.mint(8);
  const third = ok(await s.join(9, { invite: id }));
  assert.deepEqual(third.party.members.map((x) => [x.user_id, x.loadout]), [[7, lead], [8, vega], [9, EMPTY]]);
  assert.deepEqual(s.shop.reads, [9], 'the joiner alone: the inviter is known');
});

test('RJ 612: an account deleted while its join reads its loadout: AUTH_INVALID, and no party is made', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  const real = s.shop.getLoadout;
  let release = null;
  s.shop.getLoadout = async (uid) => {
    if (uid === 8) await new Promise((resolve) => { release = resolve; });
    return real(uid);
  };
  const joining = s.join(8, { invite: id });
  for (let i = 0; i < 200 && !release; i++) await tick();
  assert.ok(release, 'the join is reading 8\'s loadout');
  ok(await s.call('DELETE', '/v1/me', { uid: 8, body: { password: 'x' } }));
  release();
  const r = await joining;
  assertError(r, 'AUTH_INVALID');
  assert.equal(s.reg.parties.size, 0);
  assert.equal(ok(await s.poll(7)).party, null);
});

test('RJ 612: an equip over PUT /v1/me/loadout wakes the other members\' held polls with it and moves the version; a refused equip, a poll without party=1 and a player in no party are untouched', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  ok(await s.join(8, { invite: id }));
  ok(await s.join(9, { invite: id }));
  ok(await s.poll(8));
  const plain = ok(await s.poll(9, ''));
  const v9 = ok(await s.poll(9)).version;
  const v7 = ok(await s.poll(7)).version;
  assert.equal('party' in plain, false);
  const answers = {};
  const held = [7, 9].map((uid, i) => s.poll(uid, `?party=1&since=${encodeURIComponent([v7, v9][i])}&wait=25`)
    .then((r) => { answers[uid] = r; }));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(answers, {}, 'held');

  s.shop.unowned.add('frame_arena');
  const refused = await s.equip(8, 'card_frame', 'frame_arena');
  assert.deepEqual([refused.body.error.code, refused.body.error.details], ['VALIDATION', { reason: 'not_owned' }]);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(answers, {}, 'a refused equip wakes nobody');

  const e = ok(await s.equip(8, 'ship_decor', 'decor_pennant'));
  assert.deepEqual(e.loadout, { ...EMPTY, ship_decor: 'decor_pennant' });
  await Promise.race([Promise.all(held), new Promise((r) => setTimeout(r, 2000))]);
  assert.deepEqual(Object.keys(answers), ['7', '9'], 'both held polls woke');
  for (const [uid, was] of [[7, v7], [9, v9]]) {
    const a = ok(answers[uid]);
    assert.deepEqual(a.party.members.map((x) => [x.user_id, x.loadout]), [[7, EMPTY], [8, e.loadout], [9, EMPTY]], `user ${uid}`);
    assert.notEqual(a.version, was);
  }
  assert.equal(ok(await s.poll(9, '')).version, plain.version, 'a poll without party=1: the same version');

  ok(await s.equip(10, 'ship_vfx', 'vfx_ion_trail'));
  assert.equal(s.reg.parties.of(10), null);
  assert.deepEqual(ok(await s.poll(7)).party.members.map((x) => x.user_id), [7, 8, 9]);
});

test('party/join {invite}: VALIDATION while invites are off; INVITE_INVALID (unknown, a block); your own; a guest joins by a link, the inviter a guest too', async (t) => {
  const s = await start(t, { flags: { invites: false } });
  assertError(await s.join(8, { invite: 'abc' }), 'VALIDATION', { message: 'Invite links are off right now.' });
  s.view.flags.invites = true;
  assertError(await s.join(8, { invite: 'abc' }), 'INVITE_INVALID');
  assertError(await s.join(8, { invite: newInviteId() }), 'INVITE_INVALID');
  const id = await s.mint(20);
  assertError(await s.join(20, { invite: id }), 'VALIDATION', { message: "That's your own invite." });
  await s.friends.setBlock(8, 20, 'block');
  assertError(await s.join(8, { invite: id }), 'INVITE_INVALID');

  assert.deepEqual(ok(await s.join(21, { invite: id })), { party: null }, 'the guest inviter has not polled with party=1');
  ok(await s.poll(20));
  const d = ok(await s.join(21, { invite: id }));
  assert.deepEqual(d.party.members.map((x) => [x.user_id, x.username, x.slot, x.guest]), [[20, 'Pilot-2020', 1, true], [21, 'Pilot-2121', 2, true]]);
  assert.equal(s.reg.parties.member(21).via, 'link');

  // A join by a link drops the inviter's in-app invites to the joiner too (gap-fill); the link itself stays usable.
  s.friends.befriend(7, 8);
  ok(await s.poll(7));
  await s.inviteFriend(7, 8);
  ok(await s.join(8, { invite: await s.mint(7) }));
  assert.deepEqual(s.social.invitersOf(8), []);
});

test('party/join: PARTY_UNAVAILABLE for a block either way with any member (naming no one), PARTY_FULL at 4, both after the inviter\'s checks', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  for (const uid of [8, 9]) ok(await s.join(uid, { invite: id }));
  await s.friends.setBlock(9, 10, 'block');
  assertError(await s.join(10, { invite: id }), 'PARTY_UNAVAILABLE', { message: "You can't join that party." });
  await s.friends.removeBlock(9, 10);
  await s.friends.setBlock(10, 8, 'block');
  assertError(await s.join(10, { invite: id }), 'PARTY_UNAVAILABLE', {});
  await s.friends.removeBlock(10, 8);
  await s.friends.setBlock(9, 10, 'mute');
  ok(await s.join(10, { invite: id }), 'a mute is no block');
  assertError(await s.join(11, { invite: id }), 'PARTY_FULL', { message: 'That party is full (4 pilots).' });
  assert.equal(CODES.PARTY_FULL.status, 409);
});

test('party/join reads the database outside the registry\'s lock: a stalled read holds no join, heartbeat or sweep', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  ok(await s.join(8, { invite: id }));
  const real = s.friends.blockedEitherWay;
  let release;
  let stalled = false;
  s.friends.blockedEitherWay = async (a, b) => {
    if (a === 10 && b === 8 && !stalled) {
      stalled = true;
      await new Promise((resolve) => { release = resolve; });
    }
    return real(a, b);
  };
  const pending = s.join(10, { invite: id });
  for (let i = 0; i < 200 && !stalled; i++) await tick();
  assert.ok(stalled, 'the join is reading 10\'s blocks against 8');
  const within = (p) => Promise.race([p.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('held'), 500))]);
  assert.equal(await within(s.reg.sweep()), 'done', 'the sweep is not queued behind the read');
  assert.equal(await within(s.reg.join({ mode: 'quickplay', uid: 11, uname: 'altair', install: 'install-11', wire: 17, fp: FP_A })), 'done',
    'nor is a join');
  release();
  const d = ok(await pending);
  assert.deepEqual(d.party.members.map((x) => x.user_id), [7, 8, 10]);
});

test('party/join: a block landing between the read and the join takes the joiner out again (PARTY_UNAVAILABLE); an unfriend, NOT_FRIENDS; the party as it was', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  ok(await s.join(8, { invite: id }));
  const real = s.friends.blockedEitherWay;
  let landed = false;
  s.friends.blockedEitherWay = async (a, b) => {
    const r = await real(a, b);
    if (a === 10 && b === 8 && !landed) {
      landed = true;
      // 8 blocks 10 just after the read: the block's own route would find 10 in no party yet.
      await s.friends.setBlock(8, 10, 'block');
    }
    return r;
  };
  assertError(await s.join(10, { invite: id }), 'PARTY_UNAVAILABLE', { message: "You can't join that party." });
  assert.ok(landed);
  assert.deepEqual([...s.reg.parties.of(7).members.keys()], [7, 8], 'the party as it was');
  assert.equal(s.reg.parties.of(10), null);
  assert.match(s.logger.lines.join('\n'), /\[party\] [0-9a-f]{16}: 10 left \(its join raced a block or unfriend: PARTY_UNAVAILABLE\)/);
  s.friends.blockedEitherWay = real;

  // {friend}: the friendship ends between the read and the join.
  s.friends.befriend(9, 7);
  await s.inviteFriend(7, 9);
  const relation = s.friends.friendRelation;
  let reads = 0;
  s.friends.friendRelation = async (a, b) => {
    const r = await relation(a, b);
    if (a === 9 && b === 7 && ++reads === 1) await s.friends.removeFriend(9, 7);
    return r;
  };
  assertError(await s.join(9, { friend: 7 }), 'NOT_FRIENDS');
  assert.deepEqual([...s.reg.parties.of(7).members.keys()], [7, 8]);
});

test('party/join is limited per account (party-join-uid); party/leave answers {} in a party or not, flags or not', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  for (let i = 0; i < JOINS_PER_HOUR; i++) ok(await s.join(8, { invite: id }));
  const r = await s.join(8, { invite: id });
  assertError(r, 'RATE_LIMITED');
  assert.ok(r.body.error.retry.after_ms > 0);
  assert.deepEqual(ok(await s.leave(9)), {}, 'in no party');
  assert.deepEqual(ok(await s.leave(8)), {});
  assert.equal(s.reg.parties.size, 0, 'a party of one ended');
  s.view.flags.parties = false;
  assert.deepEqual(ok(await s.leave(8)), {});
  assertError(await s.call('POST', '/v1/party/leave', { uid: 0, body: {} }), 'AUTH_REQUIRED');
});

test('GET /v1/me/social?party=1: a guest gets the view (party null outside one) instead of ACCOUNT_REQUIRED; without it, as before', async (t) => {
  const s = await start(t);
  assertError(await s.poll(20, ''), 'ACCOUNT_REQUIRED');
  assertError(await s.poll(20, '?party=true'), 'ACCOUNT_REQUIRED', {});
  const g = ok(await s.poll(20));
  assert.deepEqual(Object.keys(g), ['version', 'poll_after_ms', 'friends', 'incoming', 'outgoing', 'blocked', 'invites', 'party']);
  assert.deepEqual([g.friends, g.incoming, g.outgoing, g.invites, g.party], [[], [], [], [], null]);
  const a = ok(await s.poll(7, ''));
  assert.deepEqual(Object.keys(a), ['version', 'poll_after_ms', 'friends', 'incoming', 'outgoing', 'blocked', 'invites']);
  s.view.flags.parties = false;
  assert.equal(ok(await s.poll(20)).party, null, 'flags.parties off: still the view, with no party');
  s.view.flags.friends = false;
  assertError(await s.poll(20), 'VALIDATION', { message: 'Friends are off right now.' });
});

test('a held poll of a guest member wakes when a stranger joins the party; PARTY_OTHER_VERSION from the joiner\'s headers says who updates, naming the inviter', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  ok(await s.join(20, { invite: id }));
  const v = ok(await s.poll(20)).version;
  let answered = null;
  const held = s.poll(20, `?party=1&since=${encodeURIComponent(v)}&wait=25`).then((r) => { answered = r; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(answered, null, 'held');
  ok(await s.call('POST', '/v1/party/join', { uid: 9, body: { invite: id } }));
  await held;
  assert.deepEqual(ok(answered).party.members.map((x) => x.user_id), [7, 20, 9]);

  const cases = [
    [{ 'X-RJ-Wire': '16' }, "Update Rift Jumpers to join nova's party.", 'you', { kind: 'open_store', label: 'Update' }],
    [{ 'X-RJ-Wire': '18' }, 'nova needs to update Rift Jumpers first.', 'them', { kind: 'dismiss' }],
    [{ 'X-RJ-Wire-Fp': FP_B }, 'You and nova are on different builds of Rift Jumpers.', 'both', { kind: 'dismiss' }],
  ];
  for (const [hdr, message, update, action] of cases) {
    const r = await s.call('POST', '/v1/party/join', { uid: 10, body: { invite: id }, hdr });
    assert.deepEqual([r.status, r.body.error.code, r.body.error.message, r.body.error.details, r.body.error.action],
      [409, 'PARTY_OTHER_VERSION', message, { update }, action], update);
  }
  assert.equal(s.reg.parties.of(10), null);
});

test('PARTY_MATCH_FULL: the party\'s lobby has no seat for the joiner -- 409 naming the leader; the friend\'s in-app invite stays live; a seat opening lets the same invite through', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 11);
  ok(await s.poll(7));
  const id = await s.mint(7);
  for (const uid of [8, 9]) ok(await s.join(uid, { invite: id }));
  const q = await s.matchJoin(7, { mode: 'quickplay' });
  assert.equal(q.body.result, 'queued');
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { bots: 1 }));
  await s.inviteFriend(7, 11);
  const r = await s.join(11, { friend: 7 });
  assertError(r, 'PARTY_MATCH_FULL', { message: "nova's match is full. Try again when a seat opens." });
  assert.equal(r.status, 409);
  assert.deepEqual(s.social.invitersOf(11), [7], 'the invite stays live');
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { bots: 0 }));
  const d = ok(await s.join(11, { friend: 7 }));
  assert.equal(d.party.call.ref, lobby.ref, 'in, with a held seat at once');
  assert.deepEqual(s.social.invitersOf(11), []);
});

test('POST /v1/party/kick: VALIDATION (a bad user_id, not the leader, not a member, flags off); ok {party} without them; their poll shows party_exit kicked by the leader', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  for (const uid of [8, 9]) ok(await s.join(uid, { invite: id }));
  assertError(await s.call('POST', '/v1/party/kick', { uid: 0, body: { user_id: 8 } }), 'AUTH_REQUIRED');
  for (const b of [{}, { user_id: 'x' }, { user_id: 0 }]) assertError(await s.call('POST', '/v1/party/kick', { uid: 7, body: b }), 'VALIDATION');
  assertError(await s.kick(8, 9), 'VALIDATION', { message: "You don't lead a party." });
  assertError(await s.kick(7, 7), 'VALIDATION', { message: "That pilot isn't in your party." });
  assertError(await s.kick(7, 10), 'VALIDATION', { message: "That pilot isn't in your party." });
  const d = ok(await s.kick(7, 8));
  assert.deepEqual(d.party.members.map((x) => x.user_id), [7, 9]);
  const v = ok(await s.poll(8));
  assert.deepEqual([v.party, v.party_exit], [null, { reason: 'kicked', by: 'nova', at: Math.floor(s.clock.t / 1000) }]);
  assert.deepEqual(ok(await s.kick(7, 9)), { party: null }, 'a party of one ended');
  assert.deepEqual(ok(await s.poll(7)).party_exit, { reason: 'ended', at: Math.floor(s.clock.t / 1000) });
  s.view.flags.parties = false;
  assertError(await s.kick(7, 9), 'VALIDATION', { message: 'Parties are off right now.' });
});

test('POST /v1/party/return: VALIDATION but for the leader (and while off); ok {party} out of its lobby; join_party then finds no lobby', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  ok(await s.poll(8));
  ok(await s.join(8, { invite: await s.mint(7) }));
  assertError(await s.back(8), 'VALIDATION', { message: "You don't lead a party." });
  await s.matchJoin(7, { mode: 'quickplay' });
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.equal(ok(await s.poll(8)).party.call.ref, lobby.ref);
  const d = ok(await s.back(7));
  assert.deepEqual(['lobby' in d.party, d.party.members.map((x) => x.with_leader)], [false, [false, false]]);
  assert.equal('call' in ok(await s.poll(8)).party, false);
  assertError(await s.matchJoin(8, { mode: 'join_party' }), 'LOBBY_NOT_FOUND', { message: "nova isn't in a lobby right now." });
  s.view.flags.parties = false;
  assertError(await s.back(7), 'VALIDATION', { message: 'Parties are off right now.' });
});

test('POST /v1/party/return {ref}: only while the party is in that lobby -- a late resend never takes the party out of a newer one; a ref that is no string is VALIDATION', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  ok(await s.poll(8));
  ok(await s.join(8, { invite: await s.mint(7) }));
  await s.matchJoin(7, { mode: 'quickplay' });
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  for (const ref of [12, '', 'x'.repeat(65), {}]) {
    assertError(await s.call('POST', '/v1/party/return', { uid: 7, body: { ref } }), 'VALIDATION', { message: "Send the lobby's ref, or none." });
  }
  const other = ok(await s.call('POST', '/v1/party/return', { uid: 7, body: { ref: 'aaaaaaaaaaaa' } }));
  assert.equal(other.party.lobby.ref, lobby.ref, 'another lobby\'s ref: nothing done');
  assert.equal(ok(await s.poll(8)).party.call.ref, lobby.ref);
  const d = ok(await s.call('POST', '/v1/party/return', { uid: 7, body: { ref: lobby.ref } }));
  assert.equal('lobby' in d.party, false, 'its own lobby\'s ref: out of it');
  const again = ok(await s.call('POST', '/v1/party/return', { uid: 7, body: { ref: lobby.ref, extra: 1 } }));
  assert.equal('lobby' in again.party, false, 'sent again: nothing more to do');
  assert.equal('lobby' in ok(await s.call('POST', '/v1/party/return', { uid: 7, body: { ref: null } })).party, false);
});

test('POST /v1/party/away: ok {} (in no party, flags off); mates\' views show away until the next poll; the leader\'s match/join is PARTY_AWAY meanwhile', async (t) => {
  const s = await start(t);
  assert.deepEqual(ok(await s.away(9)), {}, 'in no party');
  ok(await s.poll(7));
  ok(await s.join(8, { invite: await s.mint(7) }));
  for (let i = 0; i < 50; i++) assert.deepEqual(ok(await s.away(8)), {});
  assert.deepEqual(ok(await s.poll(7)).party.members.map((x) => x.away), [false, true]);
  const r = await s.matchJoin(7, { mode: 'quickplay' });
  assertError(r, 'PARTY_AWAY', { message: "Can't start or join a match with party members away." });
  assert.equal(r.status, 409);
  assert.equal(s.reg.lobbies.size, 0, 'nothing spawned');
  ok(await s.poll(8));
  assert.deepEqual(ok(await s.poll(7)).party.members.map((x) => x.away), [false, false]);
  assert.equal((await s.matchJoin(7, { mode: 'quickplay' })).body.result, 'queued');
  s.view.flags.parties = false;
  assert.deepEqual(ok(await s.away(8)), {});
  assertError(await s.call('POST', '/v1/party/away', { uid: 0, body: {} }), 'AUTH_REQUIRED');
});

test('a poll refused RATE_LIMITED is still word from the app: the member is not away for it', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  ok(await s.join(8, { invite: await s.mint(7) }));
  for (let i = 0; i < SOCIAL_POLLS_PER_HOUR; i++) assert.equal((await s.poll(8)).status, 200);
  assertError(await s.poll(8), 'RATE_LIMITED');
  s.advance(30 * 1000);
  assertError(await s.poll(8), 'RATE_LIMITED');
  s.advance(30 * 1000);
  ok(await s.poll(7));
  assert.deepEqual(ok(await s.poll(7)).party.members.map((x) => x.away), [false, false], 'heard from 30 s ago, not 60');
  s.advance(41 * 1000);
  ok(await s.poll(7));
  assert.deepEqual(ok(await s.poll(7)).party.members.map((x) => x.away), [false, true], 'nothing for 41 s: away');
});

test('party/leave and party/away are limited per account as generously as party/join (party-leave-uid, party-away-uid), each its own count', async (t) => {
  const s = await start(t);
  for (let i = 0; i < LEAVES_PER_HOUR; i++) ok(await s.leave(8));
  const r = await s.leave(8);
  assertError(r, 'RATE_LIMITED');
  assert.ok(r.body.error.retry.after_ms > 0);
  for (let i = 0; i < AWAYS_PER_HOUR; i++) ok(await s.away(8));
  assertError(await s.away(8), 'RATE_LIMITED');
  ok(await s.leave(9));
  ok(await s.away(9));
  s.advance(60 * 60 * 1000);
  ok(await s.leave(8));
  ok(await s.away(8));
});

test('a leader\'s join_user by link into a lobby without a seat per member: LOBBY_FULL "That lobby doesn\'t have room for your party."', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  for (const uid of [8, 9]) ok(await s.join(uid, { invite: await s.mint(7) }));
  const host = await s.matchJoin(10, { mode: 'create_private' });
  assert.equal(host.body.result, 'queued');
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME', { bots: 1 }), join_policy: 'friends' });
  assertError(await s.matchJoin(7, { mode: 'join_user', invite: await s.mint(10) }), 'LOBBY_FULL',
    { message: "That lobby doesn't have room for your party." });
});

test('join_party over /v1/match/join: VALIDATION outside a party; the leader quickplays, the member\'s view has the call, join_party takes it', async (t) => {
  const s = await start(t);
  assertError(await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_party' } }), 'VALIDATION', { message: "You're not in a party." });
  assertError(await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_partyx' } }), 'VALIDATION',
    { message: 'Choose quickplay, create_private, join_user or join_party.' });
  ok(await s.poll(7));
  ok(await s.poll(8));
  ok(await s.join(8, { invite: await s.mint(7) }));
  assertError(await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_party' } }), 'LOBBY_NOT_FOUND', { message: "nova isn't in a lobby right now." });
  assertError(await s.call('POST', '/v1/match/join', { uid: 7, body: { mode: 'join_party' } }), 'VALIDATION', { message: 'You lead this party.' });

  const q = await s.call('POST', '/v1/match/join', { uid: 7, body: { mode: 'quickplay' } });
  assert.equal(q.body.result, 'queued');
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  const v = ok(await s.poll(8));
  assert.deepEqual(v.party.call, { ref: lobby.ref, expires_in: ADMITTED_HOLD_MS / 1000 });
  assert.deepEqual([v.party.lobby.players, v.party.lobby.free], [2, 2]);
  const d = ok(await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_party' } }));
  const tok = verify(d.join_token, { keyHex: JOIN_KEY, typ: 'j', env: 'dev', nowSec: Math.floor(s.clock.t / 1000) });
  assert.ok(tok.ok);
  assert.deepEqual([tok.payload.lobby, tok.payload.uid], [lobby.id, 8]);
  const held = [...lobby.seats.values()].find((x) => x.uid === 8);
  assert.deepEqual([held.status, held.expiresAt, held.call], ['reserved', s.clock.t + SEAT_RESERVATION_MS, undefined]);
  assert.equal(ok(await s.poll(8)).party.call, undefined);
});

test('a block between members over /v1/blocks: the blocker leaves, or the blocked one when the leader blocks; a mute changes nothing', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  for (const uid of [8, 9, 10]) ok(await s.join(uid, { invite: id }));
  ok(await s.call('POST', '/v1/blocks', { uid: 8, body: { user_id: 9, kind: 'mute' } }));
  assert.equal(s.reg.parties.of(7).members.size, 4);
  ok(await s.call('POST', '/v1/blocks', { uid: 8, body: { user_id: 9, kind: 'block' } }));
  assert.deepEqual([...s.reg.parties.of(7).members.keys()].sort(), [10, 7, 9].sort());
  ok(await s.call('POST', '/v1/blocks', { uid: 7, body: { user_id: 9, kind: 'block' } }));
  assert.deepEqual([...s.reg.parties.of(7).members.keys()].sort(), [10, 7].sort());
  assert.equal(ok(await s.poll(9)).party, null);
});

test('unfriending over DELETE /v1/friends/:id takes out a member who came by that friend\'s in-app invite, not one by a link', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  s.friends.befriend(7, 9);
  ok(await s.poll(7));
  await s.inviteFriend(7, 8);
  ok(await s.join(8, { friend: 7 }));
  ok(await s.join(9, { invite: await s.mint(7) }));
  ok(await s.call('DELETE', '/v1/friends/9', { uid: 7 }));
  assert.ok(s.reg.parties.member(9), '9 came by a link: stays');
  ok(await s.call('DELETE', '/v1/friends/7', { uid: 8 }));
  assert.equal(s.reg.parties.member(8), null, '8 came by 7\'s in-app invite: leaves');
  assert.ok(s.reg.parties.of(7));
});

test('DELETE /v1/me: a member leaves; a leader\'s passes the lead; a party left with one ends', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const id = await s.mint(7);
  for (const uid of [8, 9, 20]) ok(await s.join(uid, { invite: id }));
  ok(await s.call('DELETE', '/v1/me', { uid: 20, body: {} }));
  assert.deepEqual([...s.reg.parties.of(7).members.keys()].sort(), [7, 8, 9]);
  ok(await s.call('DELETE', '/v1/me', { uid: 7, body: { password: 'pw' } }));
  assert.deepEqual([s.reg.parties.of(8).leader, [...s.reg.parties.of(8).members.keys()]], [8, [8, 9]]);
  ok(await s.call('DELETE', '/v1/me', { uid: 8, body: { password: 'pw' } }));
  assert.equal(s.reg.parties.size, 0);
  assert.equal(ok(await s.poll(9)).party_exit.reason, 'ended');
  await tick();
});

const friendOf = (r, uid) => ok(r).friends.find((f) => f.user_id === uid);
const heldPolls = async (s, n) => {
  for (let i = 0; i < 100 && s.social.held.size < n; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.social.held.size, n, 'the measurement: held');
};
const SECOND_APP = { 'X-RJ-Install': 'another-phone' };

test('POST /v1/me/closed: the party is left at once and the lead passes; a party of two ends for the other', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const link = await s.mint(7);
  ok(await s.join(8, { invite: link }));
  ok(await s.join(9, { invite: link }));
  for (const uid of [8, 9]) ok(await s.poll(uid));
  assert.deepEqual(ok(await s.close(7)), {});
  let v = ok(await s.poll(8));
  assert.deepEqual([v.party.leader, v.party.members.map((m) => m.user_id)], [8, [8, 9]]);
  ok(await s.close(9));
  v = ok(await s.poll(8));
  assert.deepEqual([v.party, v.party_exit.reason], [null, 'ended']);
});

test('POST /v1/me/closed: offline to friends at once, a held poll of theirs woken; a held poll of the closing app is answered', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  ok(await s.poll(7));
  const theirs = ok(await s.poll(8));
  const mine = ok(await s.poll(7));
  assert.equal(theirs.friends[0].presence, 'online');
  const held7 = s.poll(7, `?party=1&wait=25&since=${mine.version}`);
  const held8 = s.poll(8, `?party=1&wait=25&since=${theirs.version}`);
  await heldPolls(s, 2);
  ok(await s.close(7));
  assert.equal(friendOf(await held8, 7).presence, 'offline');
  ok(await held7);
  assert.equal(friendOf(await s.poll(8), 7).presence, 'offline', 'the poll answered is no sign of life');
  ok(await s.poll(7));
  assert.equal(friendOf(await s.poll(8), 7).presence, 'online', 'back: a poll is');
});

test('POST /v1/me/closed: the invites out are withdrawn, those in are not; a link makes no party around them', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  s.friends.befriend(7, 9);
  for (const uid of [7, 8, 9]) ok(await s.poll(uid));
  await s.inviteFriend(7, 8);
  await s.inviteFriend(9, 7);
  const link = await s.mint(7);
  ok(await s.close(7));
  assert.deepEqual(ok(await s.poll(8)).invites, []);
  assertError(await s.join(8, { friend: 7 }), 'INVITE_INVALID');
  assert.deepEqual(s.social.invitersOf(7), [9]);
  assert.deepEqual(ok(await s.join(8, { invite: link })), { party: null });
  assert.equal(s.reg.parties.size, 0);
  ok(await s.poll(7));
  assert.equal(ok(await s.join(8, { invite: link })).party.leader, 7, 'and again once they are back');
});

test('POST /v1/me/closed with another app of the account open changes nothing; once that one is gone 40 s, or closed, it does', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  ok(await s.poll(7, '?party=1', SECOND_APP));
  ok(await s.poll(7));
  ok(await s.poll(8));
  await s.inviteFriend(7, 8);
  ok(await s.join(8, { friend: 7 }));
  s.advance(39 * 1000);
  ok(await s.close(7));
  assert.equal(ok(await s.poll(8)).party.leader, 7);
  assert.equal(friendOf(await s.poll(8), 7).presence, 'online');
  ok(await s.close(7, SECOND_APP));
  const v = ok(await s.poll(8));
  assert.deepEqual([v.party, friendOf({ body: { result: 'ok', data: v } }, 7).presence], [null, 'offline']);

  ok(await s.poll(7, '?party=1', SECOND_APP));
  s.advance(30 * 1000);
  ok(await s.poll(7));
  s.advance(10 * 1000);
  ok(await s.close(7));
  assert.equal(friendOf(await s.poll(8), 7).presence, 'offline', 'the other app was last heard from 40 s ago');
});

// The next call of store.<name> waits, and its answer with it: {reached: a promise, let(): goes on}.
function holdNext(store, name) {
  const was = store[name];
  let reach;
  let letGo;
  const reached = new Promise((r) => { reach = r; });
  const gate = new Promise((r) => { letGo = r; });
  store[name] = async (...a) => {
    store[name] = was;
    const r = await was.apply(store, a);
    reach();
    await gate;
    return r;
  };
  return { reached, let: () => letGo() };
}

test('POST /v1/me/closed overtaking a party/join still at the database: the joiner is in no party', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  ok(await s.poll(7));
  ok(await s.poll(8));
  await s.inviteFriend(7, 8);
  // Before the join, and with the join's own read (the loadouts) under way.
  for (const [store, name] of [[s.friends, 'friendRelation'], [s.shop, 'getLoadout']]) {
    const h = holdNext(store, name);
    const joining = s.join(8, { friend: 7 });
    await h.reached;
    ok(await s.close(8));
    h.let();
    assertError(await joining, 'INVITE_INVALID', name);
    const v = ok(await s.poll(7));
    assert.deepEqual([v.party, friendOf({ body: { result: 'ok', data: v } }, 8).presence], [null, 'offline'], name);
    assert.equal(s.reg.parties.size, 0, name);
  }
  ok(await s.poll(8));
  assert.equal(ok(await s.join(8, { friend: 7 })).party.leader, 7, 'the invite stands for when they are back');
});

test('POST /v1/me/closed overtaking an invite still at the database: no invite is left', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  ok(await s.poll(7));
  ok(await s.poll(8));
  const h = holdNext(s.friends, 'friendRelation');
  const inviting = s.call('POST', '/v1/friends/8/invite', { uid: 7 });
  await h.reached;
  ok(await s.close(7));
  h.let();
  assertError(await inviting, 'NOT_FRIENDS');
  assert.equal(s.social.invites.size, 0);
});

test('POST /v1/me/closed overtaking a poll of that app still at the database: offline all the same; another app\'s poll counts', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  ok(await s.poll(7));
  ok(await s.poll(8));
  for (const name of ['findAccount', 'socialRows']) {
    const h = holdNext(s.friends, name);
    const polling = s.poll(7);
    await h.reached;
    ok(await s.close(7));
    h.let();
    ok(await polling);
    assert.equal(friendOf(await s.poll(8), 7).presence, 'offline', name);
    assert.equal(s.reg.parties.capable(7), false, name);
    ok(await s.poll(7));
    assert.equal(friendOf(await s.poll(8), 7).presence, 'online', `${name}: the next poll is a sign of life`);
  }
  const h = holdNext(s.friends, 'findAccount');
  const polling = s.poll(7, '?party=1', SECOND_APP);
  await h.reached;
  ok(await s.close(7));
  assert.equal(friendOf(await s.poll(8), 7).presence, 'offline');
  h.let();
  ok(await polling);
  assert.equal(friendOf(await s.poll(8), 7).presence, 'online');
});

test('closes are forgotten after a minute', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  ok(await s.close(7));
  assert.equal(s.social.closes.size, 2);
  s.advance(61 * 1000);
  s.social.sweep();
  assert.equal(s.social.closes.size, 0);
});

test('POST /v1/me/closed: a session, a guest too, flags off too; limited per account (closed-uid)', async (t) => {
  const s = await start(t, { flags: { parties: false, friends: false } });
  assertError(await s.call('POST', '/v1/me/closed', { uid: 0, body: {} }), 'AUTH_REQUIRED');
  for (let i = 0; i < CLOSES_PER_HOUR; i++) assert.deepEqual(ok(await s.close(20)), {});
  assertError(await s.close(20), 'RATE_LIMITED');
  ok(await s.close(8));
});

test('a party made around an inviter with no app open: away from its first moment, until their next poll; else not', async (t) => {
  for (const by of ['friend', 'link']) {
    const s = await start(t);
    s.friends.befriend(7, 8);
    ok(await s.poll(7));
    const invite = by === 'link' ? { invite: await s.mint(7) } : { friend: 7 };
    if (by === 'friend') await s.inviteFriend(7, 8);
    s.advance(5 * 1000);
    const p = ok(await s.join(8, invite)).party;
    assert.deepEqual(p.members.map((m) => m.away), [true, false], by);
    ok(await s.poll(7));
    assert.deepEqual(ok(await s.poll(8)).party.members.map((m) => m.away), [false, false], by);

    ok(await s.leave(8));
    if (by === 'friend') {
      s.advance(10 * 1000);
      ok(await s.poll(7));
      await s.inviteFriend(7, 8);
    }
    s.advance(4 * 1000);
    assert.deepEqual(ok(await s.join(8, invite)).party.members.map((m) => m.away), [false, false], `${by}: between polls`);
    ok(await s.leave(8));
    const v = ok(await s.poll(7));
    const held = s.poll(7, `?party=1&wait=25&since=${v.version}`);
    await heldPolls(s, 1);
    if (by === 'friend') s.social.invite(7, 'nova', 8);
    s.advance(20 * 1000);
    assert.deepEqual(ok(await s.join(8, invite)).party.members.map((m) => m.away), [false, false], `${by}: a held poll`);
    await held;
  }
});

test('the away kick of a leader away from the first moment is counted from the party\'s making', async (t) => {
  const s = await start(t);
  ok(await s.poll(7));
  const link = await s.mint(7);
  s.advance(100 * 1000);
  ok(await s.join(8, { invite: link }));
  for (const [ms, there] of [[119 * 1000, true], [1000, false]]) {
    s.advance(ms);
    ok(await s.poll(8));
    s.reg.sweep();
    assert.equal(ok(await s.poll(8)).party !== null, there, `${ms}`);
  }
});
