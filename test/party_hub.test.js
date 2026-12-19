'use strict';
// RJ 604 stage 1, the party in the social view (src/social/hub.js; Wobble Planet specs/friends.md, 2.9) over a real
// registry on a fake clock and fake timers: the view's `party` exactly as 2.9's JSON (away, the lobby's free seats),
// only for a poll with party=1 (one without is as before, its version too); `party_exit` while the party is null, for
// 10 min, in the hash; the version moving on a party's changes and waking every member's held poll, friends or not; the
// call's expires_in counting down outside the hash and made again in place; a party mate's presence and away waking a
// party poll.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSocialHub, ONLINE_MS } = require('../src/social/hub');
const { ADMITTED_HOLD_MS } = require('../src/match/registry');
const { EXIT_MS } = require('../src/match/parties');
const { fakeFriends } = require('./friends_fixture');
const { makeRegistry, beat, player, quietLogger } = require('./match_fixture');

function fakeTimers(clock) {
  const pending = new Set();
  return {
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

// A registry and a hub wired as app.js wires them (presence, lobbies, parties and both hooks), the store holding the
// players made here.
function makeStack() {
  const m = makeRegistry({ logger: quietLogger() });
  const timers = fakeTimers(m.clock);
  const store = fakeFriends({});
  const hub = createSocialHub({
    store, now: () => m.clock.t, timers, logger: quietLogger(), epoch: 'ep1',
    presenceOf: m.reg.presenceOf, lobbyOf: m.reg.lobbyOf, partyOf: m.reg.partyOf, partyExitOf: m.reg.partyExitOf,
    partyMates: m.reg.partyMates,
  });
  m.reg.onPresence(hub.presenceChanged);
  m.reg.onParty(hub.partyChanged);
  const advance = (ms) => {
    m.advance(ms);
    timers.run();
  };
  const pilot = (extra) => {
    const p = player(extra);
    store.accounts.set(p.uid, { username: p.uname, guest: false });
    return p;
  };
  return { m, hub, store, advance, pilot };
}

// p's app polls as the route does: the registry hears it, then the hub answers.
function poll(s, p, opts = {}) {
  const party = opts.party !== false;
  s.m.reg.notePoll(p.uid, { wire: p.wire, fp: p.fp, party, uname: p.uname, guest: false });
  return s.hub.poll(p.uid, { ...opts, party });
}

// A held poll whose answer is collected: {done, value} once it settles.
async function hold(s, p, since, opts = {}) {
  const h = { done: false, value: undefined };
  h.promise = poll(s, p, { since, waitSec: 25, ...opts }).then((v) => {
    h.done = true;
    h.value = v;
    return v;
  });
  await tick();
  return h;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function accept(s, p, inviter) {
  return s.m.reg.joinParty({
    uid: p.uid, uname: p.uname, guest: false, inviter: { uid: inviter.uid, uname: inviter.uname }, via: 'link',
    wire: p.wire, fp: p.fp,
  });
}

test('the view\'s party is exactly 2.9\'s JSON: id, leader, members by slot (presence, guest, with_leader, away), lobby (free), call {ref, expires_in}', async () => {
  const s = makeStack();
  const [lead, mem, third] = [s.pilot(), s.pilot(), s.pilot()];
  await poll(s, lead);
  await poll(s, mem);
  await poll(s, third);
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  assert.equal((await accept(s, third, lead)).result, 'ok');
  s.m.reg.markAway(third.uid);
  let v = await poll(s, mem);
  assert.deepEqual(Object.keys(v), ['version', 'poll_after_ms', 'friends', 'incoming', 'outgoing', 'blocked', 'invites', 'party']);
  const id = s.m.reg.parties.of(lead.uid).id;
  assert.deepEqual(v.party, {
    id,
    leader: lead.uid,
    members: [
      { user_id: lead.uid, username: lead.uname, slot: 1, presence: 'online', guest: false, with_leader: false, away: false },
      { user_id: mem.uid, username: mem.uname, slot: 2, presence: 'online', guest: false, with_leader: false, away: false },
      { user_id: third.uid, username: third.uname, slot: 3, presence: 'online', guest: false, with_leader: false, away: true },
    ],
  });
  await poll(s, third);

  const q = await s.m.reg.join(lead);
  const lobby = [...s.m.reg.lobbies.values()].find((l) => l.state === 'BOOTING');
  await s.m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { bots: 0 }));
  assert.equal(s.m.reg.poll(q.queued.ticket, lead.install).result, 'ok');
  const seat = [...lobby.seats].find(([, x]) => x.uid === lead.uid)[0];
  s.m.reg.playerJoined(lobby.id, { user_id: lead.uid, seat });
  s.advance(2500);
  v = await poll(s, mem);
  assert.deepEqual(Object.keys(v.party), ['id', 'leader', 'members', 'lobby', 'call']);
  assert.deepEqual(v.party.lobby, { ref: lobby.ref, kind: 'quickplay', state: 'lobby', players: 3, bots: 0, max: 4, access: 'friends', free: 1 },
    'players: the leader and two held seats (room taken); free: one');
  assert.deepEqual(v.party.call, { ref: lobby.ref, expires_in: Math.ceil((ADMITTED_HOLD_MS - 2500) / 1000) });
  assert.deepEqual(v.party.members.map((x) => [x.presence, x.with_leader, x.away]),
    [['lobby', true, false], ['online', false, false], ['online', false, false]]);
  assert.equal('call' in (await poll(s, lead)).party, false, 'a call is the called member\'s own');

  const out = s.pilot();
  const none = await poll(s, out);
  assert.deepEqual([none.party, 'party_exit' in none], [null, false], 'outside a party: null, and no party_exit');
  assert.deepEqual(s.hub.partyView(mem.uid), { ...v.party, members: v.party.members }, 'party/join\'s answer is the same entry');
});

test('party_exit: while the party is null, {reason, by?, at}, in the hash; gone after 10 min (the version moves); never in a poll without party=1', async () => {
  const s = makeStack();
  const [lead, mem] = [s.pilot({ uname: 'Nova' }), s.pilot()];
  await poll(s, lead);
  await poll(s, mem);
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  const v0 = (await poll(s, mem)).version;
  const h = await hold(s, mem, v0);
  assert.deepEqual(await s.m.reg.kickParty(lead.uid, mem.uid), { result: 'ok' });
  await h.promise;
  const at = Math.floor(s.m.clock.t / 1000);
  assert.deepEqual(Object.keys(h.value).slice(-2), ['party', 'party_exit']);
  assert.deepEqual([h.value.party, h.value.party_exit], [null, { reason: 'kicked', by: 'Nova', at }]);
  const lv = await poll(s, lead);
  assert.deepEqual([lv.party, lv.party_exit], [null, { reason: 'ended', at }], 'a party of one ended');
  assert.equal('party_exit' in (await poll(s, mem, { party: false })), false);

  s.advance(EXIT_MS - 1);
  await poll(s, lead);
  await s.m.reg.sweep();
  const still = await poll(s, mem);
  assert.deepEqual([still.version, still.party_exit], [h.value.version, { reason: 'kicked', by: 'Nova', at }], 'still shown');
  const h2 = await hold(s, mem, still.version);
  s.advance(1);
  await s.m.reg.sweep();
  await h2.promise;
  assert.deepEqual([h2.value.party, 'party_exit' in h2.value], [null, false]);
  assert.notEqual(h2.value.version, h.value.version);
});

test('a poll without party=1 is exactly as before: no `party`, and the same version as with no party at all', async () => {
  const s = makeStack();
  const [lead, mem] = [s.pilot(), s.pilot()];
  s.store.befriend(lead.uid, mem.uid);
  await poll(s, lead);
  const before = await poll(s, mem, { party: false });
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  const after = await poll(s, mem, { party: false });
  assert.deepEqual(Object.keys(after), ['version', 'poll_after_ms', 'friends', 'incoming', 'outgoing', 'blocked', 'invites']);
  assert.equal(after.version, before.version);
  assert.notEqual((await poll(s, mem)).version, after.version, 'with party=1 the hash covers the party');
});

test('the version moves on a party\'s changes and wakes every member\'s held poll, friends or not; the call\'s expires_in is not in the hash and the call is made again in place', async () => {
  const s = makeStack();
  const [lead, a, b] = [s.pilot(), s.pilot(), s.pilot()];
  await poll(s, lead);
  await poll(s, a);
  await poll(s, b);
  assert.equal((await accept(s, a, lead)).result, 'ok');
  let va = (await poll(s, a)).version;
  const vl = (await poll(s, lead)).version;

  // b joins (nobody is anyone's friend): the leader's and a's held polls wake, with b in them.
  let ha = await hold(s, a, va);
  const hl = await hold(s, lead, vl);
  assert.equal(ha.done || hl.done, false);
  assert.equal((await accept(s, b, a)).result, 'ok');
  await Promise.all([ha.promise, hl.promise]);
  assert.deepEqual(ha.value.party.members.map((x) => x.user_id), [lead.uid, a.uid, b.uid]);
  assert.deepEqual(hl.value.party.members.map((x) => x.user_id), [lead.uid, a.uid, b.uid]);
  va = ha.value.version;

  // The leader quickplays: a and b are called; the call is in their views.
  ha = await hold(s, a, va);
  const q = await s.m.reg.join(lead);
  const lobby = [...s.m.reg.lobbies.values()].find((l) => l.state === 'BOOTING');
  await s.m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  await ha.promise;
  assert.deepEqual(ha.value.party.call, { ref: lobby.ref, expires_in: ADMITTED_HOLD_MS / 1000 });
  va = ha.value.version;

  // The countdown alone moves nothing: a held poll is answered at `wait` with the same version.
  ha = await hold(s, a, va, { waitSec: 5 });
  s.advance(5000);
  await ha.promise;
  assert.equal(ha.value.version, va);
  assert.equal(ha.value.party.call.expires_in, ADMITTED_HOLD_MS / 1000 - 5);

  // At its expiry the sweep makes the call again in place: the same version, the countdown back at 15 s.
  s.advance(ADMITTED_HOLD_MS - 5000);
  await poll(s, lead);
  await poll(s, b);
  await s.m.reg.sweep();
  const again = await poll(s, a);
  assert.deepEqual([again.version, again.party.call.expires_in], [va, ADMITTED_HOLD_MS / 1000]);

  // b goes away: every held poll wakes with it; back with b's poll.
  ha = await hold(s, a, va);
  s.m.reg.markAway(b.uid);
  await ha.promise;
  assert.deepEqual(ha.value.party.members.map((x) => x.away), [false, false, true]);
  ha = await hold(s, a, ha.value.version);
  await poll(s, b);
  await ha.promise;
  assert.deepEqual(ha.value.party.members.map((x) => x.away), [false, false, false]);

  // b leaves; then the leader: the lead passes to a, alone, so the party ends: a's held poll wakes with party null and
  // party_exit `ended`.
  ha = await hold(s, a, ha.value.version);
  await s.m.reg.leaveParty(b.uid);
  await ha.promise;
  assert.deepEqual(ha.value.party.members.map((x) => x.user_id), [lead.uid, a.uid]);
  ha = await hold(s, a, ha.value.version);
  await s.m.reg.leaveParty(lead.uid);
  await ha.promise;
  assert.deepEqual([ha.value.party, ha.value.party_exit.reason], [null, 'ended']);
  assert.ok(q);
});

test('a party mate\'s presence wakes a party poll: their app going quiet (offline and away) and back, their seat (with_leader)', async () => {
  const s = makeStack();
  const [lead, mem] = [s.pilot(), s.pilot()];
  await poll(s, lead);
  await poll(s, mem);
  assert.equal((await accept(s, mem, lead)).result, 'ok');

  // Nobody is anyone's friend. The leader's app goes quiet: the member's held poll wakes when the hub notices.
  s.advance(30 * 1000);
  let h = await hold(s, mem, (await poll(s, mem)).version);
  s.advance(ONLINE_MS - 30 * 1000);
  s.hub.sweep();
  await h.promise;
  assert.deepEqual([h.value.party.members[0].presence, h.value.party.members[0].away], ['offline', true]);
  h = await hold(s, mem, h.value.version);
  await poll(s, lead);
  await h.promise;
  assert.deepEqual([h.value.party.members[0].presence, h.value.party.members[0].away], ['online', false], 'back');

  // The leader takes a seat: presence lobby, with_leader for the leader; the member's join_party: theirs too.
  h = await hold(s, mem, h.value.version);
  const q = await s.m.reg.join(lead);
  const lobby = [...s.m.reg.lobbies.values()].find((l) => l.state === 'BOOTING');
  await s.m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  await h.promise;
  assert.deepEqual(h.value.party.members.map((x) => [x.presence, x.with_leader]), [['lobby', true], ['online', false]]);
  h = await hold(s, mem, h.value.version);
  assert.equal((await s.m.reg.join({ ...mem, mode: 'join_party' })).result, 'ok');
  await h.promise;
  assert.deepEqual(h.value.party.members.map((x) => [x.presence, x.with_leader]), [['lobby', true], ['lobby', true]]);
  assert.equal(h.value.party.call, undefined);
  assert.ok(q);
});
