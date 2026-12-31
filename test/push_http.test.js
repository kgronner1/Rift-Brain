'use strict';
// RJ 497 over HTTP with no database (Wobble Planet specs/push.md, 2.1-2.3): POST /v1/me/push's and /v1/me/push/off's
// checks in order and their answers; the invite route's answer, and the push that follows it; a mute that shows in no
// answer; a logout; an inviter who has left; a refused poll; and no address or token in any log line. The stores are
// test/friends_fixture.js and test/push_fixture.js (push.db.test.js drives the real one); FCM is test/fake_fcm.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublicApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const { CODES } = require('../src/contract/codes');
const { createSocialHub } = require('../src/social/hub');
const { createPush, createTagger } = require('../src/push');
const { createFcm } = require('../src/push/fcm');
const { SOCIAL_POLLS_PER_HOUR } = require('../src/routes/v1/friends');
const { SESSION_KEY, FP_A, ENV, makeRegistry, quietLogger } = require('./match_fixture');
const { fakeFriends } = require('./friends_fixture');
const { fakePushStore, clockTimers } = require('./push_fixture');
const { startFakeFcm } = require('./fake_fcm');
const crypto = require('crypto');

// 20 is a guest.
const USERS = { 7: { username: 'nova' }, 8: { username: 'vega' }, 9: { username: 'rigel' }, 20: { username: 'Pilot-2020', guest: true } };
const SEC = 1000;
const MIN = 60 * SEC;
const OFF = 'Notifications are off right now.';
const FID = 'fid-Secret_1:x';

// 7 and 8 are friends; 8's phone (phone8) has no address yet. sent: every message the sender was handed.
async function start(t, { flags = {}, fcm = null, senders } = {}) {
  const lines = [];
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, (...a) => lines.push(a.join(' ')));
  const m = makeRegistry({ logger: quietLogger() });
  Object.assign(m.view.flags, { push: true, ...flags });
  const remote = createRemoteConfig({ env: 'dev', url: null });
  remote._set(m.view);
  const now = () => m.clock.t;
  const timers = clockTimers(m.clock);
  const friends = fakeFriends(USERS);
  const store = fakePushStore(friends);
  friends.befriend(7, 8);
  const phone8 = store.addPhone(8);
  const sent = [];
  const recording = { send: async (x) => {
    sent.push(x);
    return { outcome: 'sent' };
  } };
  const key = fcm && { projectId: 'fake-project', clientEmail: fcm.key.client_email, keyId: fcm.key.private_key_id,
    privateKey: crypto.createPrivateKey(fcm.key.private_key), tokenUri: fcm.key.token_uri };
  const push = createPush({
    config: () => remote.current(), store, now, timers, tagOf: createTagger(SESSION_KEY),
    senders: senders || { fcm: fcm ? createFcm({ key, url: fcm.url, now }) : recording },
  });
  const social = createSocialHub({
    store: friends, push, now, timers, logger: quietLogger(), epoch: 'test', presenceOf: m.reg.presenceOf, lobbyOf: m.reg.lobbyOf,
    partyOf: m.reg.partyOf, partyExitOf: m.reg.partyExitOf, partyMates: m.reg.partyMates,
  });
  push.onDropped(social.pushChanged);
  m.reg.onPresence(social.presenceChanged);
  m.reg.onParty(social.partyChanged);
  const app = createPublicApp(null, { v1: {
    env: { ...ENV, SESSION_KEY }, remote, now, match: m.reg, friendStore: friends, accountStore: friends, social, push,
    pushStore: store, credentialStore: { revoke: async (c) => store.revoke(c) },
  } });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const call = async (method, path, { uid = null, body } = {}) => {
    const h = {
      'X-RJ-Api': '1', 'X-RJ-Build': '29612345', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
      'X-RJ-Platform': 'android', 'X-RJ-Install': `install-${uid || 0}`, 'Content-Type': 'application/json',
    };
    if (uid) h.Authorization = `Bearer ${signSession({ uid, env: 'dev', nowSec: Math.floor(m.clock.t / 1000), keyHex: SESSION_KEY }).token}`;
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() };
  };
  const cred = (p) => ({ user_id: p.userId, token: p.token });
  const register = (uid, b) => call('POST', '/v1/me/push', { uid, body: b });
  const off = (b) => call('POST', '/v1/me/push/off', { body: b });
  const invite = (from, to) => call('POST', `/v1/friends/${to}/invite`, { uid: from, body: {} });
  const poll = (uid, query = '') => call('GET', `/v1/me/social${query}`, { uid });
  t.after(() => {
    for (const l of lines) for (const p of store.phones) assert.ok(!l.includes(FID) && !l.includes(p.token), l);
  });
  return { ...m, lines, timers, friends, store, phone8, sent, push, social, call, cred, register, off, invite, poll };
}

function assertError(r, code, { message } = {}) {
  assert.equal(r.body.result, 'error', JSON.stringify(r.body));
  assert.equal(r.body.error.code, code);
  assert.equal(r.status, CODES[code].status);
  if (message !== undefined) assert.equal(r.body.error.message, message);
}

const ok = (r) => {
  assert.equal(r.body.result, 'ok', JSON.stringify(r.body));
  return r.body.data;
};

async function until(what, fn) {
  for (let i = 0; i < 400; i++) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`never: ${what}`);
}

test('POST /v1/me/push, in order: the session, the flags, the shapes, the key, the account, the limit, the credential', async (t) => {
  const s = await start(t);
  const good = { credential: s.cred(s.phone8), provider: 'fcm', address: FID };
  assertError(await s.register(null, good), 'AUTH_REQUIRED');

  for (const flags of [{ push: false }, { friends: false }]) {
    Object.assign(s.view.flags, flags);
    assertError(await s.register(8, {}), 'VALIDATION', { message: OFF });
    assertError(await s.register(8, good), 'VALIDATION', { message: OFF });
    Object.assign(s.view.flags, { push: true, friends: true });
  }
  s.view.flags.push = false;
  s.view.messages = { ...s.view.messages, PUSH_OFF: { message: 'Back on Tuesday.' } };
  assertError(await s.register(8, good), 'VALIDATION', { message: 'Back on Tuesday.' });
  s.view.messages = {};
  s.view.flags.push = true;

  for (const credential of [undefined, null, 'x', {}, { user_id: 8 }, { user_id: 'x', token: 'y' }, { user_id: 8, token: '' }]) {
    assertError(await s.register(8, { ...good, credential }), 'VALIDATION');
  }
  for (const [provider, address] of [
    ['gcm', FID], [undefined, FID], [7, FID], ['toString', FID], ['fcm', ''], ['fcm', undefined], ['fcm', 'a b'], ['fcm', 'é'], ['fcm', `${FID}\n`],
    ['fcm', 'x'.repeat(513)], ['fcm', ['x']], ['apns', ''], ['apns', 'abc'], ['apns', 'xy'], ['apns', 'ab'.repeat(257)],
  ]) assertError(await s.register(8, { ...good, provider, address }), 'VALIDATION', { message: "This phone's notifications couldn't be set up." });
  assertError(await s.register(8, { ...good, provider: 'apns', address: 'ab12' }), 'VALIDATION', { message: OFF });

  assertError(await s.register(99, good), 'AUTH_INVALID');
  assertError(await s.register(20, good), 'ACCOUNT_REQUIRED');
  const phone9 = s.store.addPhone(9);
  assertError(await s.register(8, { ...good, credential: s.cred(phone9) }), 'AUTH_INVALID');
  assertError(await s.register(8, { ...good, credential: { user_id: 8, token: phone9.token } }), 'AUTH_INVALID');
  assert.deepEqual(s.store.phones.map((p) => p.address), [null, null], 'nothing was stored by any of it');

  assert.deepEqual(await s.register(8, good), { status: 200, body: { result: 'ok', data: {} } });
  assert.deepEqual([s.phone8.provider, s.phone8.address, s.phone8.at], ['fcm', FID, s.clock.t]);
  assert.deepEqual(ok(await s.register(8, { ...good, address: 'X'.repeat(512) })), {});
  s.store.revoke(s.phone8);
  assertError(await s.register(8, good), 'AUTH_INVALID');

  for (let i = 0; i < 55; i++) await s.register(8, good);
  assertError(await s.register(8, good), 'RATE_LIMITED');
  s.clock.t += 60 * MIN;
  assertError(await s.register(8, good), 'AUTH_INVALID', {});
});

test('POST /v1/me/push: an apns address is kept in lowercase; one address on two credentials leaves the older', async (t) => {
  const s = await start(t, { senders: { apns: { send: async () => ({ outcome: 'sent' }) } } });
  const phone9 = s.store.addPhone(9);
  const body = (p) => ({ credential: s.cred(p), provider: 'apns', address: 'AB12cd' });
  ok(await s.register(8, body(s.phone8)));
  assert.equal(s.phone8.address, 'ab12cd');
  assert.equal(ok(await s.poll(7)).friends[0].notify, true);
  ok(await s.register(9, body(phone9)));
  assert.deepEqual([s.phone8.address, phone9.address], [null, 'ab12cd']);
  assert.equal('notify' in ok(await s.poll(7)).friends[0], false);
});

test('POST /v1/me/push/off: no session, any flag, always ok; VALIDATION for no credential; limited per credential, apart from the revoke', async (t) => {
  const s = await start(t);
  const body = { credential: s.cred(s.phone8) };
  ok(await s.register(8, { ...body, provider: 'fcm', address: FID }));
  s.view.flags.push = false;
  s.view.flags.friends = false;
  assert.deepEqual(await s.off({ credential: { user_id: 7, token: s.phone8.token } }), { status: 200, body: { result: 'ok', data: {} } });
  assert.equal(s.phone8.address, FID, "another account's id with it");
  assert.deepEqual(await s.off(body), { status: 200, body: { result: 'ok', data: {} } });
  assert.deepEqual([s.phone8.provider, s.phone8.address, s.phone8.at], [null, null, null]);
  assert.deepEqual(ok(await s.off(body)), {}, 'nothing there');
  assert.deepEqual(ok(await s.off({ credential: { user_id: 8, token: 'never-issued' } })), {});
  for (const bad of [{}, { credential: null }, { credential: { user_id: 8 } }, { credential: { user_id: 0, token: 'x' } }]) assertError(await s.off(bad), 'VALIDATION');

  const limit = s.view.server.rate_limits.restore_per_min_credential;
  for (let i = 3; i < limit; i++) ok(await s.off(body));
  assertError(await s.off(body), 'RATE_LIMITED');
  assert.deepEqual(ok(await s.off({ credential: { user_id: 8, token: 'another-one' } })), {});
  assert.deepEqual(ok(await s.call('POST', '/v1/session/revoke', { body })), {}, 'the revoke has a bucket of its own');
});

test('a friend\'s held poll says so at once: a registration, notifications off, an address that moves to another account', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 9);
  const b = { credential: s.cred(s.phone8), provider: 'fcm', address: FID };
  const phone9 = s.store.addPhone(9);
  for (const [what, act, want] of [
    ['a registration', () => s.register(8, b), [8]],
    ['off', () => s.off({ credential: b.credential }), []],
    ['on again', () => s.register(8, b), [8]],
    ['the address moves', () => s.register(9, { ...b, credential: s.cred(phone9) }), [9]],
  ]) {
    const v = ok(await s.poll(7));
    let answered = null;
    const held = s.poll(7, `?since=${encodeURIComponent(v.version)}&wait=25`).then((r) => { answered = r; });
    await until('the poll is held', () => s.social.held.has(7));
    ok(await act());
    await until(`the poll is answered: ${what}`, () => answered);
    await held;
    assert.deepEqual(ok(answered).friends.filter((f) => f.notify).map((f) => f.user_id), want, what);
  }
});

test('a logout: the address goes with the credential, and a friend\'s held poll says so', async (t) => {
  const s = await start(t);
  const body = { credential: s.cred(s.phone8) };
  ok(await s.register(8, { ...body, provider: 'fcm', address: FID }));
  const v = ok(await s.poll(7));
  assert.deepEqual(v.friends, [{ user_id: 8, username: 'vega', presence: 'offline', notify: true }]);
  const held = s.poll(7, `?since=${encodeURIComponent(v.version)}&wait=25`);
  await until('the poll is held', () => s.social.held.has(7));
  ok(await s.call('POST', '/v1/session/revoke', { body }));
  assert.deepEqual(ok(await held).friends, [{ user_id: 8, username: 'vega', presence: 'offline' }]);
  assert.equal(s.phone8.address, null);
  const a = ok(await s.invite(7, 8));
  assert.equal(a.invite.expires_in, 60);
  await s.timers.advance(MIN);
  assert.deepEqual(s.sent, []);
});

test('the invite, end to end with a fake FCM: the push names the inviter and carries the answer\'s id; the friend\'s view has it 10 min', async (t) => {
  const fcm = await startFakeFcm({ now: () => s.clock.t });
  t.after(() => fcm.close());
  const s = await start(t, { fcm });
  ok(await s.register(8, { credential: s.cred(s.phone8), provider: 'fcm', address: FID }));
  const r = await s.invite(7, 8);
  assert.deepEqual(Object.keys(ok(r).invite), ['id', 'expires_in']);
  assert.equal(ok(r).invite.expires_in, 120);
  await until('the push', () => fcm.messages.length);
  assert.deepEqual([fcm.messages[0].status, fcm.messages[0].message.fid, fcm.messages[0].message.notification.title,
    fcm.messages[0].message.data], [200, FID, 'nova', { invite: ok(r).invite.id }]);
  await until('its log line', () => s.lines.some((l) => l.includes('[push] user 8 fcm: sent')));
  assert.deepEqual(s.lines.filter((l) => l.includes('[push]')).length, 1);
  await s.timers.advance(9 * MIN);
  assert.deepEqual(ok(await s.poll(8)).invites, [{ id: ok(r).invite.id, from: { user_id: 7, username: 'nova' }, expires_in: 60 }]);

  // The address is found dead: it goes, and the inviter's view with it.
  await s.timers.advance(5 * MIN);
  fcm.answer({ status: 404, code: 'UNREGISTERED' });
  ok(await s.invite(7, 8));
  await until('the address dropped', () => s.phone8.address === null);
  assert.equal('notify' in ok(await s.poll(7)).friends[0], false);
});

test('the inviter is answered before the push is looked at; a push that fails changes nothing', async (t) => {
  const s = await start(t, { senders: { fcm: { send: async () => { throw new Error('down'); } } } });
  ok(await s.register(8, { credential: s.cred(s.phone8), provider: 'fcm', address: FID }));
  const read = s.store.pushPhones;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let looked = 0;
  s.store.pushPhones = async (...a) => {
    looked++;
    await gate;
    return read(...a);
  };
  const answered = s.invite(7, 8);
  const late = setTimeout(release, 2000);
  await answered;
  clearTimeout(late);
  assert.equal(looked, 1, 'answered while the push waits');
  const a = ok(await answered).invite;
  release();
  await until('the failure is logged', () => s.lines.some((l) => l.includes('[push] user 8 fcm: failed')));
  assert.deepEqual(ok(await s.poll(8)).invites.map((i) => [i.id, i.expires_in]), [[a.id, 600]]);
});

test('expires_in is never less than the 10 s in which another INVITE is refused', async (t) => {
  const s = await start(t);
  ok(await s.register(8, { credential: s.cred(s.phone8), provider: 'fcm', address: FID }));
  const a = ok(await s.invite(7, 8)).invite;
  await s.timers.advance(115 * SEC);
  assert.deepEqual(ok(await s.invite(7, 8)).invite, { id: a.id, expires_in: 10 });
  await s.timers.advance(5 * SEC);
  assertError(await s.invite(7, 8), 'RATE_LIMITED');
  await s.timers.advance(5 * SEC);
  assert.deepEqual(ok(await s.invite(7, 8)).invite, { id: a.id, expires_in: 120 });
  await until('the second push', () => s.sent.length === 2);
});

test('muted or not, over HTTP: the same answers, statuses, views and reads before each answer; only the push is missing', async (t) => {
  const run = async (muted) => {
    const s = await start(t);
    ok(await s.register(8, { credential: s.cred(s.phone8), provider: 'fcm', address: FID }));
    if (muted) ok(await s.call('POST', '/v1/blocks', { uid: 8, body: { user_id: 7, kind: 'mute' } }));
    const reads = [];
    for (const [name, on] of [['friendRelation', s.friends], ['pushProviders', s.store], ['findAccount', s.friends]]) {
      const real = on[name];
      on[name] = (...a) => {
        reads.push([name, ...a]);
        return real(...a);
      };
    }
    const ids = [];
    const seen = [];
    const inviteAgain = async () => {
      const r = await s.invite(7, 8);
      if (r.body.data) {
        const { id } = r.body.data.invite;
        if (!ids.includes(id)) ids.push(id);
        r.body.data.invite.id = `id ${ids.indexOf(id)}`;
      } else delete r.body.error.ref;
      seen.push(r, reads.splice(0), (await s.poll(7)).body, reads.splice(0));
    };
    await inviteAgain();
    await inviteAgain();
    for (const ms of [30 * SEC, 95 * SEC, 10 * SEC]) {
      await s.timers.advance(ms);
      await inviteAgain();
    }
    ok(await s.poll(8));
    reads.length = 0;
    await inviteAgain();
    await s.timers.advance(12 * SEC);
    await inviteAgain();
    await s.timers.advance(12 * MIN);
    await inviteAgain();
    await s.timers.settle();
    return { seen, sent: s.sent.length, pushLines: s.lines.filter((l) => l.includes('[push]')).length };
  };
  const open = await run(false);
  const muted = await run(true);
  assert.deepEqual(muted.seen, open.seen);
  assert.ok(open.sent >= 3, String(open.sent));
  assert.deepEqual([muted.sent, muted.pushLines], [0, 0]);
});

test('a poll refused RATE_LIMITED is still an open app: no push beside the banner', async (t) => {
  const s = await start(t);
  ok(await s.register(8, { credential: s.cred(s.phone8), provider: 'fcm', address: FID }));
  for (let i = 0; i < SOCIAL_POLLS_PER_HOUR; i++) await s.poll(8);
  ok(await s.invite(7, 8));
  await s.timers.advance(5 * SEC);
  assertError(await s.poll(8), 'RATE_LIMITED');
  await s.timers.advance(MIN);
  assert.deepEqual(s.sent, []);
});

test('an inviter who closes the game right after the invite still makes the party, to the invite\'s last second', async (t) => {
  const s = await start(t);
  ok(await s.register(8, { credential: s.cred(s.phone8), provider: 'fcm', address: FID }));
  ok(await s.poll(7, '?party=1'));
  await s.timers.advance(24 * SEC);
  ok(await s.invite(7, 8));
  for (let i = 0; i < 9; i++) {
    await s.timers.advance(MIN);
    await s.reg.sweep();
    s.social.sweep();
  }
  await s.timers.advance(59 * SEC);
  ok(await s.poll(8, '?party=1'));
  const { party } = ok(await s.call('POST', '/v1/party/join', { uid: 8, body: { friend: 7 } }));
  assert.deepEqual([party.leader, party.members.map((x) => [x.user_id, x.away])], [7, [[7, true], [8, false]]]);
  await s.timers.advance(SEC);
  await s.reg.sweep();
  assert.equal(s.reg.partyOf(8).members.length, 2, 'the away kick counts from the join');
});
