'use strict';
// RJ 496 over HTTP with no database (Wobble Planet specs/friends.md, 2.1-2.3, 2.5, 2.7): every friends route's checks
// in order and its answers in the 4.2 envelope, the long-poll held and woken over a real socket (and released when
// the client goes away), in-app invites, join_user {friend}'s outcomes (seat, lobby wait, follow, NOT_FRIENDS, a
// block), presence from the registry, and the game server's mute list. The friend store is test/friends_fixture.js;
// friends.db.test.js drives the real one.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createPublicApp, createInternalApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession, verify } = require('../src/auth/tokens');
const { CODES } = require('../src/contract/codes');
const { createSocialHub } = require('../src/social/hub');
const { SOCIAL_POLLS_PER_HOUR, WRITES_PER_HOUR } = require('../src/routes/v1/friends');
const { SESSION_KEY, JOIN_KEY, LOBBY_MASTER_KEY, FP_A, ENV, makeRegistry, beat, quietLogger, lobbyKey } = require('./match_fixture');
const { fakeFriends } = require('./friends_fixture');

// 7..12 are accounts; 20 is a guest.
const USERS = {
  7: { username: 'nova' }, 8: { username: 'vega' }, 9: { username: 'rigel' }, 10: { username: 'deneb' },
  11: { username: 'altair' }, 12: { username: 'sirius' }, 20: { username: 'Pilot-2020', guest: true },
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

async function start(t, { flags = {}, registry = {} } = {}) {
  const lines = [];
  for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, (...a) => lines.push(a.join(' ')));
  const logger = quietLogger();
  const m = makeRegistry({ logger, ...registry });
  Object.assign(m.view.flags, flags);
  const remote = createRemoteConfig({ env: 'dev', url: null });
  remote._set(m.view);
  const now = () => m.clock.t;
  const friends = fakeFriends(USERS);
  friends.userExists = async (uid) => friends.accounts.has(uid);
  friends.verifyUserPassword = async (uid) => (friends.accounts.has(uid) ? 'ok' : 'gone');
  friends.deleteUser = async (uid) => {
    const had = friends.accounts.has(uid);
    friends.deleteAccount(uid);
    return had;
  };
  const timers = fakeTimers(m.clock);
  const social = createSocialHub({ store: friends, now, presenceOf: m.reg.presenceOf, timers, logger, epoch: 'test' });
  m.reg.onPresence(social.presenceChanged);
  const findUser = async (uid) => {
    const a = friends.accounts.get(uid);
    return a ? { user_id: uid, username: a.username, guest: !!a.guest } : null;
  };
  const app = createPublicApp(null, { v1: {
    env: { ...ENV, SESSION_KEY }, remote, now, match: m.reg, findUser, friendStore: friends, accountStore: friends, social,
  } });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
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
    return { status: r.status, body: await r.json(), ref: r.headers.get('X-RJ-Ref') };
  };
  const poll = (uid, query = '') => call('GET', `/v1/me/social${query}`, { uid });
  const advance = (ms) => {
    m.clock.t += ms;
    timers.run();
  };
  return { ...m, call, poll, lines, logger, friends, social, session, port, base, advance };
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

const CANT_ADD = "You can't add that player.";
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('requests: pending, then the two meet (accepted); by username (any case) or by id', async (t) => {
  const s = await start(t);
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests', { body: { username: 'VEGA' } })), { status: 'pending' });
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests', { uid: 8, body: { user_id: 7 } })), { status: 'accepted' });
  assert.equal(s.friends.rows.get('7:8').status, 'accepted');
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests', { body: { user_id: '9' } })), { status: 'pending' }, 'an id as digits');
});

test('requests: in order, flags.friends off, VALIDATION (shape), ACCOUNT_REQUIRED, USER_NOT_FOUND, one text for the rest', async (t) => {
  const s = await start(t, { flags: { friends: false } });
  assertError(await s.call('POST', '/v1/friends/requests', { uid: 0, body: { username: 'vega' } }), 'AUTH_REQUIRED');
  assertError(await s.call('POST', '/v1/friends/requests', { body: { username: 'vega' } }), 'VALIDATION', { message: 'Friends are off right now.' });
  s.view.messages = { FRIENDS_OFF: { message: 'Friends are resting.' } };
  assertError(await s.call('POST', '/v1/friends/requests', { uid: 20, body: {} }), 'VALIDATION', { message: 'Friends are resting.' });
  s.view.messages = {};
  s.view.flags.friends = true;
  assert.equal(s.friends.calls.length, 0, 'nothing reached the store while off');

  for (const b of [{}, { username: 'vega', user_id: 8 }, { username: '' }, { username: 7 }, { user_id: 'x' }, { user_id: 0 }]) {
    assertError(await s.call('POST', '/v1/friends/requests', { body: b }), 'VALIDATION');
  }
  assertError(await s.call('POST', '/v1/friends/requests', { uid: 20, body: { username: 'vega' } }), 'ACCOUNT_REQUIRED', { message: 'Create an account to add friends.' });
  assertError(await s.call('POST', '/v1/friends/requests', { uid: 99, body: { username: 'vega' } }), 'AUTH_INVALID');
  assertError(await s.call('POST', '/v1/friends/requests', { body: { username: 'nobody' } }), 'USER_NOT_FOUND', { message: "There's no pilot by that name." });
  assertError(await s.call('POST', '/v1/friends/requests', { body: { username: 'pilot-2020' } }), 'USER_NOT_FOUND', { message: "There's no pilot by that name." });
  assertError(await s.call('POST', '/v1/friends/requests', { body: { user_id: 20 } }), 'USER_NOT_FOUND');
  assertError(await s.call('POST', '/v1/friends/requests', { body: { user_id: 4040 } }), 'USER_NOT_FOUND');

  assertError(await s.call('POST', '/v1/friends/requests', { body: { username: 'nova' } }), 'VALIDATION', { message: CANT_ADD });
  ok(await s.call('POST', '/v1/friends/requests', { body: { username: 'vega' } }));
  assertError(await s.call('POST', '/v1/friends/requests', { body: { username: 'vega' } }), 'VALIDATION', { message: CANT_ADD });
  s.friends.befriend(7, 9);
  assertError(await s.call('POST', '/v1/friends/requests', { body: { user_id: 9 } }), 'VALIDATION', { message: CANT_ADD });
  await s.friends.setBlock(10, 7, 'block');
  assertError(await s.call('POST', '/v1/friends/requests', { body: { user_id: 10 } }), 'VALIDATION', { message: CANT_ADD });
  assertError(await s.call('POST', '/v1/friends/requests', { uid: 10, body: { user_id: 7 } }), 'VALIDATION', { message: CANT_ADD });
  await s.friends.setBlock(10, 7, 'mute');
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests', { uid: 10, body: { user_id: 7 } })), { status: 'pending' }, 'a mute does not refuse');
});

test('requests: FRIEND_LIMIT at 100 friends either side, or 50 requests out; RATE_LIMITED past 30 an hour', async (t) => {
  const s = await start(t);
  for (let i = 0; i < 100; i++) {
    s.friends.accounts.set(1000 + i, { username: `f${i}` });
    s.friends.befriend(8, 1000 + i);
  }
  assertError(await s.call('POST', '/v1/friends/requests', { body: { user_id: 8 } }), 'FRIEND_LIMIT', { message: 'That friends list is full (100 friends).' });
  assertError(await s.call('POST', '/v1/friends/requests', { uid: 8, body: { user_id: 7 } }), 'FRIEND_LIMIT');
  s.friends.rows.delete('8:1000');
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests', { uid: 8, body: { user_id: 7 } })), { status: 'pending' });
  s.friends.accounts.set(1000, { username: 'f0' });
  s.friends.befriend(7, 1000);
  s.friends.befriend(8, 1000);
  assertError(await s.call('POST', '/v1/friends/requests', { body: { user_id: 8 } }), 'FRIEND_LIMIT', 'the requests meet, but 8 is full again');
  assertError(await s.call('POST', '/v1/friends/requests/8/accept'), 'FRIEND_LIMIT');

  for (let i = 0; i < 50; i++) {
    s.friends.accounts.set(2000 + i, { username: `g${i}` });
    s.friends.rows.set(`9:${2000 + i}`, { requester: 9, status: 'pending', at: 0 });
  }
  assertError(await s.call('POST', '/v1/friends/requests', { uid: 9, body: { user_id: 10 } }), 'FRIEND_LIMIT');
  s.friends.rows.delete('9:2000');
  assert.equal(ok(await s.call('POST', '/v1/friends/requests', { uid: 9, body: { user_id: 10 } })).status, 'pending');

  let n = 2; // 9 has made two already this hour
  while (n < 30) {
    await s.call('POST', '/v1/friends/requests', { uid: 9, body: { username: 'nobody' } });
    n++;
  }
  const over = await s.call('POST', '/v1/friends/requests', { uid: 9, body: { username: 'altair' } });
  assertError(over, 'RATE_LIMITED');
  assert.ok(over.body.error.retry.after_ms > 0);
  s.advance(60 * 60 * 1000);
  s.friends.rows.delete('9:2001'); // 9 is at 50 out again (the request to 10)
  assert.equal(ok(await s.call('POST', '/v1/friends/requests', { uid: 9, body: { username: 'altair' } })).status, 'pending');
});

test('accept, decline, remove: VALIDATION for no request; decline and DELETE are idempotent; DELETE cancels only your own', async (t) => {
  const s = await start(t);
  assertError(await s.call('POST', '/v1/friends/requests/8/accept'), 'VALIDATION', { message: "That friend request isn't there any more." });
  ok(await s.call('POST', '/v1/friends/requests', { uid: 8, body: { user_id: 7 } }));
  assertError(await s.call('POST', '/v1/friends/requests/7/accept', { uid: 8 }), 'VALIDATION', 'your own request is not yours to accept');
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests/8/accept')), { status: 'accepted' });
  assertError(await s.call('POST', '/v1/friends/requests/8/accept'), 'VALIDATION');

  ok(await s.call('POST', '/v1/friends/requests', { uid: 9, body: { user_id: 7 } }));
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests/9/decline')), {});
  assert.deepEqual(ok(await s.call('POST', '/v1/friends/requests/9/decline')), {});
  assert.equal(s.friends.rows.has('7:9'), false);

  ok(await s.call('POST', '/v1/friends/requests', { uid: 10, body: { user_id: 7 } }));
  assert.deepEqual(ok(await s.call('DELETE', '/v1/friends/10')), {});
  assert.equal(s.friends.rows.has('7:10'), true, 'an incoming request stays: declining is the other route');
  assert.deepEqual(ok(await s.call('DELETE', '/v1/friends/7', { uid: 10 })), {});
  assert.equal(s.friends.rows.has('7:10'), false, 'the requester cancels it');
  assert.deepEqual(ok(await s.call('DELETE', '/v1/friends/8')), {});
  assert.deepEqual(ok(await s.call('DELETE', '/v1/friends/8')), {});
  assert.equal(s.friends.rows.has('7:8'), false);
  assertError(await s.call('DELETE', '/v1/friends/requests'), 'VALIDATION');
  for (const path of ['/v1/friends/requests/8/accept', '/v1/friends/requests/8/decline']) {
    assertError(await s.call('POST', path, { uid: 20 }), 'ACCOUNT_REQUIRED');
  }
  assertError(await s.call('DELETE', '/v1/friends/8', { uid: 20 }), 'ACCOUNT_REQUIRED');
});

test('blocks: mute and block (guests too, flag off too), USER_NOT_FOUND, yourself, RATE_LIMITED; a block ends the friendship and requests both ways', async (t) => {
  const s = await start(t, { flags: { friends: false } });
  assert.deepEqual(ok(await s.call('POST', '/v1/blocks', { uid: 20, body: { user_id: 7, kind: 'mute' } })), {});
  assert.deepEqual(ok(await s.call('GET', '/v1/me/blocks', { uid: 20 })), { blocked: [{ user_id: 7, username: 'nova', kind: 'mute' }] });
  assert.deepEqual(ok(await s.call('POST', '/v1/blocks', { uid: 20, body: { user_id: 7, kind: 'block' } })), {}, 'the kind is replaced');
  assert.deepEqual(ok(await s.call('GET', '/v1/me/blocks', { uid: 20 })).blocked, [{ user_id: 7, username: 'nova', kind: 'block' }]);
  assert.deepEqual(ok(await s.call('DELETE', '/v1/blocks/7', { uid: 20 })), {});
  assert.deepEqual(ok(await s.call('DELETE', '/v1/blocks/7', { uid: 20 })), {});
  assert.deepEqual(ok(await s.call('GET', '/v1/me/blocks', { uid: 20 })).blocked, []);
  s.view.flags.friends = true;

  for (const b of [{}, { user_id: 8 }, { user_id: 8, kind: 'ban' }, { user_id: 'x', kind: 'mute' }]) {
    assertError(await s.call('POST', '/v1/blocks', { body: b }), 'VALIDATION');
  }
  assertError(await s.call('POST', '/v1/blocks', { body: { user_id: 7, kind: 'mute' } }), 'VALIDATION', { message: "You can't mute or block yourself." });
  assertError(await s.call('POST', '/v1/blocks', { body: { user_id: 4040, kind: 'block' } }), 'USER_NOT_FOUND');
  assertError(await s.call('POST', '/v1/blocks', { uid: 99, body: { user_id: 8, kind: 'block' } }), 'AUTH_INVALID');

  s.friends.befriend(7, 8);
  ok(await s.call('POST', '/v1/friends/requests', { uid: 9, body: { user_id: 7 } }));
  ok(await s.call('POST', '/v1/blocks', { body: { user_id: 8, kind: 'mute' } }));
  assert.equal(s.friends.rows.get('7:8').status, 'accepted', 'a mute leaves the friendship');
  ok(await s.call('POST', '/v1/blocks', { body: { user_id: 8, kind: 'block' } }));
  ok(await s.call('POST', '/v1/blocks', { uid: 9, body: { user_id: 7, kind: 'block' } }));
  assert.equal(s.friends.rows.size, 0, 'the friendship and the request both went');

  let n = 3; // 7 has made three this hour
  while (n < 60) {
    ok(await s.call('POST', '/v1/blocks', { body: { user_id: 10, kind: n % 2 ? 'mute' : 'block' } }));
    n++;
  }
  assertError(await s.call('POST', '/v1/blocks', { body: { user_id: 10, kind: 'mute' } }), 'RATE_LIMITED');
  assert.deepEqual(ok(await s.call('DELETE', '/v1/blocks/10')), {}, 'unblocking is not limited');
});

test('the long-poll: guests ACCOUNT_REQUIRED, flag off VALIDATION; held over a real socket and woken by another account\'s request', async (t) => {
  const s = await start(t);
  assertError(await s.poll(20), 'ACCOUNT_REQUIRED');
  s.view.flags.friends = false;
  assertError(await s.poll(7), 'VALIDATION', { message: 'Friends are off right now.' });
  s.view.flags.friends = true;

  // The client's first poll: wait, no since. Answered at once.
  const first = ok(await s.poll(7, '?wait=25'));
  assert.equal(s.social.held.size, 0);
  assert.deepEqual(Object.keys(first), ['version', 'poll_after_ms', 'friends', 'incoming', 'outgoing', 'blocked', 'invites']);
  assert.equal(first.poll_after_ms, 0);
  const held = s.poll(7, `?since=${encodeURIComponent(first.version)}&wait=25`);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.social.held.size, 1, 'held at the hub');
  ok(await s.call('POST', '/v1/friends/requests', { uid: 8, body: { username: 'nova' } }));
  const woke = ok(await held);
  assert.deepEqual(woke.incoming.map((x) => [x.user_id, x.username]), [[8, 'vega']]);
  assert.notEqual(woke.version, first.version);
  assert.equal(woke.poll_after_ms, 0);

  // Accepting wakes the requester: a friend now, online (polling just now? no: 8 never polled).
  const v8 = ok(await s.poll(8)).version;
  const held8 = s.poll(8, `?since=${v8}&wait=25`);
  await new Promise((r) => setTimeout(r, 30));
  ok(await s.call('POST', '/v1/friends/requests/8/accept'));
  const a8 = ok(await held8);
  assert.deepEqual(a8.friends, [{ user_id: 7, username: 'nova', presence: 'online' }]);
  assert.deepEqual(a8.outgoing, []);

  // wait is capped at 25 s; answered then, unchanged.
  const v7 = ok(await s.poll(7)).version;
  const timed = s.poll(7, `?since=${v7}&wait=999`);
  await new Promise((r) => setTimeout(r, 30));
  s.advance(25 * 1000);
  assert.equal(ok(await timed).version, v7);

  const all = s.lines.join('\n') + s.logger.lines.join('\n');
  assert.match(all, /\[v1\] r-[0-9a-f]+ POST \/v1\/friends\/requests 200/, 'the measurement: other routes are logged');
  assert.match(all, /\[v1\] r-[0-9a-f]+ GET \/v1\/me\/social 403 ACCOUNT_REQUIRED/, 'a refused poll is logged');
  assert.ok(!/GET \/v1\/me\/social 200/.test(all), 'an ok poll is not');
});

test('the long-poll: a client that goes away mid-hold is released at once (the response\'s close, on a real socket)', async (t) => {
  const s = await start(t);
  const v = ok(await s.poll(7)).version;
  const req = http.request({
    host: '127.0.0.1', port: s.port, path: `/v1/me/social?since=${encodeURIComponent(v)}&wait=25`, method: 'GET',
    headers: { ...headers({ 'X-RJ-Install': 'install-7' }), Authorization: `Bearer ${s.session(7)}` },
  });
  req.on('error', () => {});
  req.end();
  for (let i = 0; i < 100 && s.social.held.size === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.social.held.size, 1, 'the measurement: the poll is held');
  req.destroy();
  for (let i = 0; i < 100 && s.social.held.size > 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.social.held.size, 0, 'released when the socket closed');
  // The next poll is held normally (nothing left over from the one that went away).
  const again = s.poll(7, `?since=${encodeURIComponent(v)}&wait=25`);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s.social.held.size, 1);
  s.advance(25 * 1000);
  assert.equal(ok(await again).version, v);
});

test(`the long-poll: RATE_LIMITED past ${SOCIAL_POLLS_PER_HOUR} an hour per account, with after_ms`, async (t) => {
  const s = await start(t);
  for (let i = 0; i < SOCIAL_POLLS_PER_HOUR; i++) assert.equal((await s.poll(7)).status, 200);
  const over = await s.poll(7);
  assertError(over, 'RATE_LIMITED');
  assert.ok(over.body.error.retry.after_ms > 0 && over.body.error.retry.after_ms <= 60 * 60 * 1000);
  assert.equal((await s.poll(8)).status, 200, 'per account');
});

test('in-app invites: ok {invite: {id, expires_in}}; NOT_FRIENDS (not friends, a block); the limits; the invitee\'s poll wakes', async (t) => {
  const s = await start(t);
  assertError(await s.call('POST', '/v1/friends/8/invite'), 'NOT_FRIENDS', { message: 'You can only do that with a friend.' });
  assertError(await s.call('POST', '/v1/friends/7/invite'), 'NOT_FRIENDS');
  assertError(await s.call('POST', '/v1/friends/8/invite', { uid: 20 }), 'ACCOUNT_REQUIRED');
  s.friends.befriend(7, 8);
  s.advance(10 * 1000);

  const v8 = ok(await s.poll(8)).version;
  const held = s.poll(8, `?since=${v8}&wait=25`);
  await new Promise((r) => setTimeout(r, 30));
  const inv = ok(await s.call('POST', '/v1/friends/8/invite')).invite;
  assert.deepEqual(Object.keys(inv).sort(), ['expires_in', 'id']);
  assert.equal(inv.expires_in, 60);
  const got = ok(await held);
  assert.deepEqual(got.invites, [{ id: inv.id, from: { user_id: 7, username: 'nova' }, expires_in: 60 }]);

  const again = await s.call('POST', '/v1/friends/8/invite');
  assertError(again, 'RATE_LIMITED');
  assert.ok(again.body.error.retry.after_ms <= 10 * 1000, 'one a pair per 10 s');
  s.advance(10 * 1000);
  const newer = ok(await s.call('POST', '/v1/friends/8/invite')).invite;
  assert.deepEqual(ok(await s.poll(8)).invites.map((i) => i.id), [newer.id], 'the newer replaced the older');

  await s.friends.setBlock(8, 7, 'block');
  s.advance(10 * 1000);
  assertError(await s.call('POST', '/v1/friends/8/invite'), 'NOT_FRIENDS');
});

test('in-app invites: 60 an hour per inviter', async (t) => {
  const s = await start(t);
  for (let i = 0; i < 60; i++) {
    s.friends.accounts.set(3000 + i, { username: `h${i}` });
    s.friends.befriend(7, 3000 + i);
    ok(await s.call('POST', `/v1/friends/${3000 + i}/invite`));
  }
  s.friends.befriend(7, 8);
  assertError(await s.call('POST', '/v1/friends/8/invite'), 'RATE_LIMITED');
});

test('a block over HTTP drops the invites between the two and wakes both polls', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  ok(await s.call('POST', '/v1/friends/8/invite'));
  const v8 = ok(await s.poll(8)).version;
  const held = s.poll(8, `?since=${v8}&wait=25`);
  await new Promise((r) => setTimeout(r, 30));
  ok(await s.call('POST', '/v1/blocks', { body: { user_id: 8, kind: 'block' } }));
  const after = ok(await held);
  assert.deepEqual([after.friends, after.invites, after.blocked], [[], [], []], 'the blocked side is told nothing but that the friendship ended');
  assert.deepEqual(ok(await s.poll(7)).blocked, [{ user_id: 8, username: 'vega', kind: 'block' }]);
});

test('join_user {friend}: a seat, the lobby wait, a follow; NOT_FRIENDS (not friends, a block); ACCOUNT_REQUIRED; exactly one of invite and friend', async (t) => {
  const s = await start(t);
  const join = (uid, body) => s.call('POST', '/v1/match/join', { uid, body: { mode: 'join_user', ...body } });
  assertError(await join(8, { friend: 7, invite: 'abcdefghjk' }), 'VALIDATION');
  assertError(await join(8, {}), 'VALIDATION');
  assertError(await join(8, { friend: 'x' }), 'VALIDATION');
  assertError(await join(8, { friend: 7 }), 'NOT_FRIENDS');
  assertError(await join(20, { friend: 7 }), 'ACCOUNT_REQUIRED');
  s.view.flags.friends = false;
  assertError(await join(8, { friend: 7 }), 'VALIDATION', { message: 'Friends are off right now.' });
  s.view.flags.friends = true;
  s.view.flags.invites = false;
  s.friends.befriend(7, 8);
  s.friends.befriend(7, 9);
  s.friends.befriend(7, 10);

  // 7 holds no seat: a follow naming them.
  const f = await join(8, { friend: 7 });
  assert.equal(f.status, 202, JSON.stringify(f.body));
  assert.deepEqual([f.body.queued.kind, f.body.queued.message], ['follow', 'Waiting for nova to start a match...']);

  // 7 quickplays: the lobby boots, then the follower's poll collects a seat beside them.
  const q7 = await s.call('POST', '/v1/match/join', { body: { mode: 'quickplay' } });
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  const p7 = ok(await s.call('GET', `/v1/queue/${q7.body.queued.ticket}`));
  const p8 = ok(await s.call('GET', `/v1/queue/${f.body.queued.ticket}`, { uid: 8 }));
  assert.equal(p8.port, p7.port);

  // 7 seated with room: a seat at once.
  const direct = ok(await join(9, { friend: 7 }));
  const v = verify(direct.join_token, { keyHex: JOIN_KEY, typ: 'j', env: 'dev', nowSec: Math.floor(s.clock.t / 1000) });
  assert.deepEqual([v.payload.uid, v.payload.lobby], [9, lobby.id]);

  // Mid-match on a server that does not take spectators: the lobby wait.
  await s.reg.heartbeat(lobby.id, beat(lobby, 'INGAME', { players: [] }));
  const wait = await join(10, { friend: 7 });
  assert.deepEqual([wait.status, wait.body.queued.kind], [202, 'lobby']);

  await s.friends.setBlock(8, 7, 'block');
  assertError(await join(8, { friend: 7 }), 'NOT_FRIENDS');
});

test('join_user {friend} drops the friend\'s invite to the caller; a block drops a follow ticket between the two', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  s.friends.befriend(7, 9);
  ok(await s.call('POST', '/v1/friends/8/invite'));
  ok(await s.call('POST', '/v1/friends/9/invite'));
  assert.equal(s.social.invites.size, 2);
  const f8 = await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_user', friend: 7 } });
  assert.equal(f8.body.queued.kind, 'follow');
  assert.deepEqual([...s.social.invites.values()].map((i) => i.to), [9], '8 followed: their invite went; 9\'s stays');

  ok(await s.call('POST', '/v1/blocks', { body: { user_id: 8, kind: 'block' } }));
  assertError(await s.call('GET', `/v1/queue/${f8.body.queued.ticket}`, { uid: 8 }), 'QUEUE_TICKET_INVALID');
  const f9 = await s.call('POST', '/v1/match/join', { uid: 9, body: { mode: 'join_user', friend: 7 } });
  ok(await s.call('POST', '/v1/blocks', { body: { user_id: 9, kind: 'mute' } }));
  assert.equal((await s.call('GET', `/v1/queue/${f9.body.queued.ticket}`, { uid: 9 })).body.queued.kind, 'follow', 'a mute leaves it');
});

test('presence over HTTP: a friend\'s seat wakes the poll (lobby), and a deleted friend leaves the next answer', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  const v = ok(await s.poll(7)).version;
  const held = s.poll(7, `?since=${v}&wait=25`);
  await new Promise((r) => setTimeout(r, 30));
  const q = await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'quickplay' } });
  assert.equal(q.status, 202);
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  const a = ok(await held);
  assert.deepEqual(a.friends, [{ user_id: 8, username: 'vega', presence: 'lobby' }]);

  const held2 = s.poll(7, `?since=${a.version}&wait=25`);
  await new Promise((r) => setTimeout(r, 30));
  ok(await s.call('DELETE', '/v1/me', { uid: 8, body: { password: 'x' } }));
  const b = ok(await held2);
  assert.deepEqual(b.friends, []);
});

test('internal: GET /internal/v1/users/:id/mutes lists mutes and blocks either way; a gone account none', async (t) => {
  const lines = [];
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, (...a) => lines.push(a.join(' ')));
  const friends = fakeFriends(USERS);
  await friends.setBlock(7, 9, 'mute');
  await friends.setBlock(10, 7, 'block');
  await friends.setBlock(8, 9, 'block');
  const m = makeRegistry({ logger: quietLogger() });
  const app = createInternalApp({ env: { LOBBY_MASTER_KEY }, match: m.reg, store: friends });
  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  t.after(() => server.close());
  const id = 'a'.repeat(24);
  const get = async (path, key = lobbyKey(id)) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/internal/v1${path}`, {
      headers: { 'X-RJ-Lobby': id, 'X-RJ-Lobby-Key': key, 'X-RJ-Wire': '17' },
    });
    return { status: r.status, body: await r.json() };
  };
  assert.deepEqual((await get('/users/7/mutes')).body, { result: 'ok', data: { user_id: 7, muted_user_ids: [9, 10] } });
  assert.deepEqual((await get('/users/9/mutes')).body.data, { user_id: 9, muted_user_ids: [7, 8] });
  assert.deepEqual((await get('/users/4040/mutes')).body.data, { user_id: 4040, muted_user_ids: [] });
  assert.equal((await get('/users/x/mutes')).body.error.code, 'VALIDATION');
  assert.equal((await get('/users/7/mutes', '00'.repeat(32))).status, 401);
});


// RJ 496 review: the races between a block (or the end of a friendship) and a join or an invite. Each forces the
// interleaving: the join's or invite's check reads the friendship as it was, then the block lands in full (its write,
// and its route dropping the invites and follows that existed), and only then does the join or invite act.

// Makes the next friendRelation(a, b) call answer as things stand, then run <between> before returning.
function raceRelation(s, between) {
  const real = s.friends.friendRelation;
  let fired = 0;
  s.friends.friendRelation = async (a, b) => {
    const rel = await real(a, b);
    if (fired++ === 0) await between();
    return rel;
  };
  return () => fired;
}

test('race: a block landing between join_user {friend}\'s check and its join leaves no follow, and is NOT_FRIENDS', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  const fired = raceRelation(s, async () => {
    ok(await s.call('POST', '/v1/blocks', { uid: 7, body: { user_id: 8, kind: 'block' } }));
  });
  const r = await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_user', friend: 7 } });
  assert.equal(fired(), 2, 'the measurement: the stale read, then the check after the join');
  assert.ok(s.friends.blocks.has('7>8'), 'the block landed in between');
  assertError(r, 'NOT_FRIENDS');
  assert.equal(s.reg.holds(8), false, 'no follow ticket left');
});

test('race: a block landing between join_user {friend}\'s check and a seat beside the friend releases the seat', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  const q7 = await s.call('POST', '/v1/match/join', { body: { mode: 'quickplay' } });
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  ok(await s.call('GET', `/v1/queue/${q7.body.queued.ticket}`));
  raceRelation(s, async () => {
    ok(await s.call('POST', '/v1/blocks', { uid: 8, body: { user_id: 7, kind: 'block' } }));
  });
  assertError(await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_user', friend: 7 } }), 'NOT_FRIENDS');
  assert.ok(![...lobby.seats.values()].some((x) => x.uid === 8), 'the reservation went');
  assert.equal(s.reg.holds(8), false);
});

test('race: an unfriend landing between join_user {friend}\'s check and its join leaves no follow', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  raceRelation(s, async () => {
    ok(await s.call('DELETE', '/v1/friends/8', { uid: 7 }));
  });
  assertError(await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_user', friend: 7 } }), 'NOT_FRIENDS');
  assert.equal(s.reg.holds(8), false);
});

test('race: a block landing between an in-app invite\'s check and the invite takes it back: NOT_FRIENDS, nothing on the banner', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  const fired = raceRelation(s, async () => {
    ok(await s.call('POST', '/v1/blocks', { uid: 8, body: { user_id: 7, kind: 'block' } }));
  });
  assertError(await s.call('POST', '/v1/friends/8/invite'), 'NOT_FRIENDS');
  assert.equal(fired(), 2, 'the measurement: the stale read, then the check after the invite');
  assert.equal(s.social.invites.size, 0);
  assert.deepEqual(ok(await s.poll(8)).invites, []);
});

test('unfriend: drops the pair\'s join_user {friend} follows (not an invite link\'s), wakes nobody when there was nothing to end; writes are limited', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  const f = await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_user', friend: 7 } });
  assert.equal(f.body.queued.kind, 'follow');
  const ended = [];
  const real = s.social.pairEnded;
  s.social.pairEnded = (a, b) => { ended.push([a, b]); real(a, b); };
  ok(await s.call('DELETE', '/v1/friends/8'));
  assert.deepEqual(ended, [[7, 8]]);
  assertError(await s.call('GET', `/v1/queue/${f.body.queued.ticket}`, { uid: 8 }), 'QUEUE_TICKET_INVALID');
  ok(await s.call('DELETE', '/v1/friends/8'));
  ok(await s.call('DELETE', '/v1/friends/12'));
  assert.deepEqual(ended, [[7, 8]], 'nothing deleted, nothing told');

  for (let i = 3; i < WRITES_PER_HOUR; i++) ok(await s.call('DELETE', `/v1/blocks/${9 + (i % 3)}`)); // 3 above
  assertError(await s.call('POST', '/v1/friends/requests/9/decline'), 'RATE_LIMITED', 'one budget for accept, decline, unfriend, unblock');
  assert.equal((await s.call('DELETE', '/v1/blocks/9', { uid: 8 })).status, 200, 'per account');
});

test('the long-poll: a client gone while its account is looked up is never held, and takes no device\'s held poll', async (t) => {
  const s = await start(t);
  const v = ok(await s.poll(7)).version;
  const live = s.poll(7, `?since=${encodeURIComponent(v)}&wait=25`);
  let liveDone = false;
  live.then(() => { liveDone = true; });
  for (let i = 0; i < 100 && s.social.held.size === 0; i++) await new Promise((r) => setTimeout(r, 10));
  const first = s.social.held.get(7);
  assert.ok(first, 'the measurement: the first device\'s poll is held');

  let release;
  let reached;
  const atLookup = new Promise((r) => { reached = r; });
  const gate = new Promise((r) => { release = r; });
  const realFind = s.friends.findAccount;
  s.friends.findAccount = async (uid) => {
    s.friends.findAccount = realFind;
    reached();
    await gate;
    return realFind(uid);
  };
  const req = http.request({
    host: '127.0.0.1', port: s.port, path: `/v1/me/social?since=${encodeURIComponent(v)}&wait=25`, method: 'GET',
    headers: { ...headers({ 'X-RJ-Install': 'install-7b' }), Authorization: `Bearer ${s.session(7)}` },
  });
  req.on('error', () => {});
  req.end();
  await atLookup;
  req.destroy();
  await new Promise((r) => setTimeout(r, 50));
  release();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.social.held.get(7), first, 'the first device\'s poll is still the held one');
  assert.equal(liveDone, false, 'and was not answered');
  s.advance(25 * 1000);
  assert.equal(ok(await live).version, v);
});
