'use strict';
// RJ 496, the social hub (src/social/hub.js; Wobble Planet specs/friends.md, 2.2, 2.3) on a fake clock and fake timers:
// a held poll answered by a change, by `wait`, by a newer poll; versions across a restart; invites waking and expiring;
// presence from the polls and from the match registry's hook (a real registry, no timer); a client going away.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSocialHub, clampWait, WAIT_CAP_SEC, ONLINE_MS, INVITE_TTL_MS, SUPERSEDED_POLL_AFTER_MS, UNHELD_POLL_AFTER_MS,
} = require('../src/social/hub');
const { fakeFriends } = require('./friends_fixture');
const { makeRegistry, beat, quietLogger, T0 } = require('./match_fixture');

const USERS = { 1: { username: 'nova' }, 2: { username: 'vega' }, 3: { username: 'rigel' }, 4: { username: 'deneb' } };

function fakeTimers(clock) {
  const pending = new Set();
  return {
    pending,
    set(fn, ms) {
      const h = { fn, at: clock.t + ms };
      pending.add(h);
      return h;
    },
    clear(h) { pending.delete(h); },
    run() {
      for (const h of [...pending].sort((a, b) => a.at - b.at)) {
        if (h.at <= clock.t && pending.delete(h)) h.fn();
      }
    },
  };
}

// A hub over the in-memory friend store; presenceOf from opts (a registry's) or none.
function makeHub(opts = {}) {
  const clock = opts.clock || { t: T0 };
  const timers = fakeTimers(clock);
  const store = opts.store || fakeFriends(USERS);
  const hub = createSocialHub({
    store, now: () => clock.t, timers, logger: quietLogger(), epoch: opts.epoch || 'ep1',
    ...(opts.presenceOf ? { presenceOf: opts.presenceOf } : {}),
  });
  const advance = (ms) => {
    clock.t += ms;
    timers.run();
  };
  return { hub, store, clock, timers, advance };
}

// A poll whose answer is collected: {done, value} once it settles.
function start(hub, uid, opts) {
  const p = { done: false, value: undefined };
  p.promise = hub.poll(uid, opts).then((v) => {
    p.done = true;
    p.value = v;
    return v;
  });
  return p;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('clampWait: whole seconds 0..25; anything else 0', () => {
  assert.deepEqual([clampWait(10), clampWait('25'), clampWait(60), clampWait('100'), clampWait(0)], [10, 25, 25, 25, 0]);
  for (const bad of [-1, 2.5, 'x', '', undefined, null, '1e3', ' 7 ']) assert.equal(clampWait(bad), bad === ' 7 ' ? 7 : 0, String(bad));
  assert.equal(WAIT_CAP_SEC, 25);
});

test('without since it answers at once: the shape, a version with the epoch, poll_after_ms 0', async () => {
  const { hub, store } = makeHub();
  store.befriend(1, 2);
  await store.sendFriendRequest(3, 1, { now: T0 });
  await store.sendFriendRequest(1, 4, { now: T0 + 1000 });
  await store.setBlock(1, 3, 'mute');
  const a = await hub.poll(1, { waitSec: 25 });
  assert.deepEqual(Object.keys(a), ['version', 'poll_after_ms', 'friends', 'incoming', 'outgoing', 'blocked', 'invites']);
  assert.match(a.version, /^ep1\.[A-Za-z0-9_-]{22}$/);
  assert.equal(a.poll_after_ms, 0);
  assert.deepEqual(a.friends, [{ user_id: 2, username: 'vega', presence: 'offline' }]);
  assert.deepEqual(a.incoming, [{ user_id: 3, username: 'rigel', at: T0 / 1000 }]);
  assert.deepEqual(a.outgoing, [{ user_id: 4, username: 'deneb', at: T0 / 1000 + 1 }]);
  assert.deepEqual(a.blocked, [{ user_id: 3, username: 'rigel', kind: 'mute' }]);
  assert.deepEqual(a.invites, []);
  const stale = await hub.poll(1, { since: 'ep1.something-else', waitSec: 25 });
  assert.deepEqual([stale.version, stale.poll_after_ms], [a.version, 0], 'a since that is not the current version answers at once');
  assert.equal(hub.held.size, 0);
});

test('held with the current version: answered by a change, at once, with the new version', async () => {
  const { hub, store } = makeHub();
  const first = await hub.poll(1, {});
  const p = start(hub, 1, { since: first.version, waitSec: 25 });
  await tick();
  assert.equal(p.done, false, 'held');
  assert.equal(hub.held.size, 1);
  hub.changed([3]);
  await tick();
  assert.equal(p.done, false, 'a change to another account\'s view does not answer it');
  await store.sendFriendRequest(2, 1, { now: T0 });
  hub.changed([2, 1]);
  await p.promise;
  assert.notEqual(p.value.version, first.version);
  assert.deepEqual(p.value.incoming, [{ user_id: 2, username: 'vega', at: T0 / 1000 }]);
  assert.equal(p.value.poll_after_ms, 0);
  assert.equal(hub.held.size, 0);
});

test('held: answered at wait (capped at 25 s), unchanged, the same version; a change that changes nothing does not answer', async () => {
  const { hub, advance } = makeHub();
  const v = (await hub.poll(1, {})).version;
  const p = start(hub, 1, { since: v, waitSec: 60 });
  await tick();
  hub.changed([1]);
  await tick();
  assert.equal(p.done, false, 'read again, the same view: still held');
  advance(WAIT_CAP_SEC * 1000 - 1);
  await tick();
  assert.equal(p.done, false);
  advance(1);
  await p.promise;
  assert.deepEqual([p.value.version, p.value.poll_after_ms], [v, 0]);

  const q = start(hub, 1, { since: v, waitSec: 3 });
  await tick();
  advance(3000);
  await q.promise;
  assert.equal(q.value.version, v, 'a wait under the cap is the client\'s own');
});

test('with the current version and wait 0 it answers at once, telling the client to wait before the next', async () => {
  const { hub } = makeHub();
  const v = (await hub.poll(1, {})).version;
  const r = await hub.poll(1, { since: v, waitSec: 0 });
  assert.deepEqual([r.version, r.poll_after_ms], [v, UNHELD_POLL_AFTER_MS]);
});

test('one held poll per account: a newer one answers the older at once, unchanged, and is held itself', async () => {
  const { hub } = makeHub();
  const v = (await hub.poll(1, {})).version;
  const older = start(hub, 1, { since: v, waitSec: 25 });
  await tick();
  const newer = start(hub, 1, { since: v, waitSec: 25 });
  await older.promise;
  assert.deepEqual([older.value.version, older.value.poll_after_ms], [v, SUPERSEDED_POLL_AFTER_MS]);
  await tick();
  assert.equal(newer.done, false);
  assert.equal(hub.held.size, 1);

  // Two polls racing their reads: the first to start is the older, answered unchanged once its read lands.
  const store = fakeFriends(USERS);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = { ...store, async socialRows(uid) { await gate; return store.socialRows(uid); } };
  const h2 = makeHub({ store: slow }).hub;
  const a = start(h2, 1, { since: v, waitSec: 25 });
  const b = start(h2, 1, { since: 'x', waitSec: 25 });
  release();
  await Promise.all([a.promise, b.promise]);
  assert.equal(a.value.poll_after_ms, SUPERSEDED_POLL_AFTER_MS);
  assert.equal(b.value.poll_after_ms, 0);
});

test('versions across a restart: another epoch answers an old since at once', async () => {
  const one = makeHub({ epoch: 'aaaa' });
  const v1 = (await one.hub.poll(1, {})).version;
  const two = makeHub({ epoch: 'bbbb', store: one.store });
  const r = await two.hub.poll(1, { since: v1, waitSec: 25 });
  assert.equal(r.poll_after_ms, 0);
  assert.notEqual(r.version, v1);
  assert.equal(r.version.split('.')[1], v1.split('.')[1], 'the same view hashes alike: the epoch is what moved');
  assert.equal(two.hub.held.size, 0);
  // A real epoch is random per process.
  assert.notEqual(createSocialHub({ store: one.store }).epoch, createSocialHub({ store: one.store }).epoch);
});

test('a change racing the first read is not lost: the read is done again', async () => {
  const store = fakeFriends(USERS);
  let reads = 0;
  let hub;
  const racing = {
    ...store,
    async socialRows(uid) {
      reads++;
      const rows = await store.socialRows(uid);
      if (reads === 1) {
        await store.sendFriendRequest(2, 1, { now: T0 });
        hub.changed([1, 2]);
      }
      return rows;
    },
  };
  hub = makeHub({ store: racing }).hub;
  const r = await hub.poll(1, { since: 'old', waitSec: 25 });
  assert.equal(reads, 2);
  assert.equal(r.incoming.length, 1);
});

test('the client goes away: the held poll resolves null and is forgotten; a later change answers nothing', async () => {
  const { hub, store } = makeHub();
  const v = (await hub.poll(1, {})).version;
  const ac = new AbortController();
  const p = start(hub, 1, { since: v, waitSec: 25, signal: ac.signal });
  await tick();
  assert.equal(hub.held.size, 1);
  ac.abort();
  await p.promise;
  assert.equal(p.value, null);
  assert.equal(hub.held.size, 0);
  await store.sendFriendRequest(2, 1, { now: T0 });
  hub.changed([1]);
  await tick();
  assert.equal(hub.held.size, 0);
  const pre = new AbortController();
  pre.abort();
  assert.equal(await hub.poll(1, { since: 'x', waitSec: 25, signal: pre.signal }), null, 'gone before its read landed');
});

test('invites: wake the invitee, replace the older one that way, expire after 60 s by the sweep', async () => {
  const { hub, store, advance } = makeHub();
  store.befriend(1, 2);
  const v = (await hub.poll(2, {})).version;
  const p = start(hub, 2, { since: v, waitSec: 25 });
  await tick();
  const inv = hub.invite(1, 'nova', 2);
  assert.match(inv.id, /^[A-Za-z0-9_-]{12}$/);
  assert.equal(inv.expires_in, INVITE_TTL_MS / 1000);
  await p.promise;
  assert.deepEqual(p.value.invites, [{ id: inv.id, from: { user_id: 1, username: 'nova' }, expires_in: 60 }]);

  advance(20 * 1000);
  const second = hub.invite(1, 'nova', 2);
  const r = await hub.poll(2, {});
  assert.deepEqual(r.invites.map((i) => [i.id, i.expires_in]), [[second.id, 60]], 'the newer replaced the older');
  advance(15 * 1000);
  const r2 = await hub.poll(2, { since: r.version, waitSec: 0 });
  assert.deepEqual([r2.version, r2.invites[0].expires_in], [r.version, 45], 'expires_in counts down without moving the version');

  const q = start(hub, 2, { since: r.version, waitSec: 25 });
  await tick();
  advance(45 * 1000);
  hub.sweep();
  await q.promise;
  assert.deepEqual(q.value.invites, []);
  assert.equal(hub.invites.size, 0);

  hub.invite(1, 'nova', 2);
  hub.dropInvite(1, 2);
  assert.equal(hub.invites.size, 0);
  hub.invite(1, 'nova', 2);
  hub.invite(2, 'vega', 1);
  hub.pairEnded(2, 1);
  assert.equal(hub.invites.size, 0, 'a block or an unfriending drops both ways');
});

test('presence from the polls: online while polling and 40 s after; offline wakes the friend\'s held poll', async () => {
  const { hub, store, advance } = makeHub();
  store.befriend(1, 2);
  let a = await hub.poll(1, {});
  assert.equal(a.friends[0].presence, 'offline');
  const held = start(hub, 1, { since: a.version, waitSec: 25 });
  await tick();
  const b = await hub.poll(2, {});
  await held.promise;
  assert.equal(held.value.friends[0].presence, 'online', 'the friend\'s first poll woke it');
  a = held.value;
  assert.equal(b.friends[0].presence, 'online');

  advance(ONLINE_MS - 1000);
  hub.sweep();
  const still = await hub.poll(1, { since: a.version, waitSec: 0 });
  assert.equal(still.friends[0].presence, 'online');
  const p = start(hub, 1, { since: a.version, waitSec: 25 });
  await tick();
  advance(1000);
  hub.sweep();
  await p.promise;
  assert.equal(p.value.friends[0].presence, 'offline');
  assert.equal(hub.presence(2), 'offline');

  // A poll's answer counts too: 25 s held, then 39 s on it is still online; at 40 s, offline.
  const v2 = (await hub.poll(2, {})).version;
  const h2 = start(hub, 2, { since: v2, waitSec: 25 });
  await tick();
  advance(25 * 1000);
  await h2.promise;
  advance(ONLINE_MS - 1);
  hub.sweep();
  assert.equal(hub.presence(2), 'online');
  advance(1);
  hub.sweep();
  assert.equal(hub.presence(2), 'offline');
  assert.equal(hub.online.has(2), false);
});

test('presence from the registry, through its hook: lobby, match, then online when the seat goes (no timer)', async () => {
  const m = makeRegistry({ logger: quietLogger() });
  const { hub, store } = makeHub({ clock: m.clock, presenceOf: m.reg.presenceOf });
  m.reg.onPresence(hub.presenceChanged);
  // Users 1 and 2 are friends; 2 is the registry's player.
  const friendUid = 2;
  store.befriend(1, friendUid);
  const v = (await hub.poll(1, {})).version;

  const nextAnswer = async (since) => {
    const p = start(hub, 1, { since, waitSec: 25 });
    await tick();
    return p;
  };
  let p = await nextAnswer(v);
  const r = await m.reg.join({ mode: 'quickplay', uid: friendUid, uname: 'vega', install: 'i2', wire: 17, fp: '9f2c4e1a0b7d3c55' });
  assert.equal(r.result, 'queued');
  assert.equal(p.done, false, 'a ticket is not a seat');
  const lobby = [...m.reg.lobbies.values()][0];
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  await p.promise;
  assert.equal(p.value.friends[0].presence, 'lobby', 'admitted: a reserved seat in a PREGAME lobby');

  p = await nextAnswer(p.value.version);
  const seat = [...lobby.seats.keys()][0];
  m.reg.playerJoined(lobby.id, { user_id: friendUid, seat });
  await tick();
  assert.equal(p.done, false, 'reserved -> seated: still a lobby');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'INGAME'));
  await p.promise;
  assert.equal(p.value.friends[0].presence, 'match');

  p = await nextAnswer(p.value.version);
  await m.reg.playerLeft(lobby.id, { user_id: friendUid, seat });
  await p.promise;
  assert.equal(p.value.friends[0].presence, 'offline', 'no seat and no poll of their own');
  assert.equal(m.reg.presenceOf(friendUid), null);
});

test('an account deleted: the held polls naming it are read again, and its invites go', async () => {
  const { hub, store } = makeHub();
  store.befriend(1, 2);
  hub.invite(2, 'vega', 1);
  const v = (await hub.poll(1, {})).version;
  const p = start(hub, 1, { since: v, waitSec: 25 });
  await tick();
  store.deleteAccount(2);
  hub.userDeleted(2);
  await p.promise;
  assert.deepEqual([p.value.friends, p.value.invites], [[], []]);
});

test('a poll whose client went before it began: null at once, no activity, and the held poll of another device stays', async () => {
  const { hub } = makeHub();
  const v = (await hub.poll(1, {})).version;
  const live = start(hub, 1, { since: v, waitSec: 25 });
  await tick();
  assert.equal(hub.held.size, 1, 'the measurement: held');
  const ac = new AbortController();
  ac.abort();
  assert.equal(await hub.poll(1, { since: v, waitSec: 25, signal: ac.signal }), null);
  assert.equal(await hub.poll(2, { since: v, waitSec: 25, signal: ac.signal }), null);
  await tick();
  assert.equal(live.done, false, 'not superseded');
  assert.equal(hub.online.has(2), false, 'not counted as activity');
});

test('bookkeeping: change counters and poll numbers for accounts not polling go at the next sweep; a delete forgets the poll number', async () => {
  const { hub, advance } = makeHub();
  hub.changed(Array.from({ length: 50 }, (_, i) => 1000 + i));
  assert.equal(hub.counts.gen, 50, 'the measurement: counted');
  await hub.poll(3, {});
  const v = (await hub.poll(1, {})).version;
  const held = start(hub, 1, { since: v, waitSec: 25 });
  await tick();
  hub.changed([1, 3]);
  await tick();
  assert.equal(held.done, false, 'held still: nothing it sees changed');
  advance(ONLINE_MS);
  hub.sweep();
  assert.deepEqual(hub.counts, { gen: 1, seq: 1, seen: 1 }, 'only account 1, whose held poll was answered at 25 s (3 polled 40 s ago)');
  hub.userDeleted(1);
  assert.equal(hub.counts.seq, 0);
});
