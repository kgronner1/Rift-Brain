'use strict';
// RJ 604 stage 1, the party in the social view (src/social/hub.js; Wobble Planet specs/friends.md, 2.9) over a real
// registry on a fake clock and fake timers: the view's `party` exactly as 2.9's JSON (away, the lobby's free seats),
// only for a poll with party=1 (one without is as before, its version too); `party_exit` while the party is null, for
// 10 min, in the hash; the version moving on a party's changes and waking every member's held poll, friends or not; the
// call's expires_in counting down outside the hash and made again in place; a party mate's presence and away waking a
// party poll. RJ 612: each member's `loadout` (read at the join, outside the lock), an equip (noteLoadout) waking every
// member's held party poll and moving the version but never a poll without party=1, an equip racing the join's read
// winning, a read that fails (the base look when nothing is known, logged, mended; never a known loadout taken away), a
// party formed between the join's call and its turn, a joiner whose account is gone, and the shop closed (every slot "",
// nothing read).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSocialHub, ONLINE_MS } = require('../src/social/hub');
const { ADMITTED_HOLD_MS } = require('../src/match/registry');
const { EXIT_MS } = require('../src/match/parties');
const { emptyLoadout, openCatalog, SLOTS } = require('../src/contract/shop');
const { partyLoadout } = require('../src/storage/shop');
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
// players made here. readLoadout (RJ 612): the registry's, if any.
function makeStack({ readLoadout } = {}) {
  const m = makeRegistry({ logger: quietLogger(), readLoadout });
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
      { user_id: lead.uid, username: lead.uname, slot: 1, presence: 'online', guest: false, with_leader: false, away: false, loadout: emptyLoadout() },
      { user_id: mem.uid, username: mem.uname, slot: 2, presence: 'online', guest: false, with_leader: false, away: false, loadout: emptyLoadout() },
      { user_id: third.uid, username: third.uname, slot: 3, presence: 'online', guest: false, with_leader: false, away: true, loadout: emptyLoadout() },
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

// --- RJ 612: loadouts ----------------------------------------------------------------------------------------------

const EMPTY = Object.freeze(emptyLoadout());

// What each account wears, read through the registry's readLoadout; `fail` holds the uids whose next read throws,
// `stall` the uids whose next read waits for release(uid); hook(uid), when set, may answer a read with its own promise.
function fakeWardrobe() {
  const w = {
    worn: new Map(), fail: new Set(), stall: new Set(), released: new Map(), reads: [], hook: null,
    async read(uid) {
      w.reads.push(uid);
      const hooked = w.hook && w.hook(uid);
      if (hooked) return hooked;
      if (w.fail.delete(uid)) throw new Error('the database went away');
      if (w.stall.delete(uid)) {
        const snapshot = { ...EMPTY, ...(w.worn.get(uid) || {}) };
        await new Promise((resolve) => w.released.set(uid, resolve));
        return snapshot;
      }
      return { ...EMPTY, ...(w.worn.get(uid) || {}) };
    },
    release(uid) { w.released.get(uid)(); },
  };
  return w;
}

const loadoutsOf = (v) => v.party.members.map((x) => [x.user_id, x.loadout]);

test('RJ 612: every member\'s entry carries `loadout`, every slot of SLOTS, read at the join -- the leader\'s at the party\'s making, its menu slots seen by every member', async () => {
  const w = fakeWardrobe();
  const s = makeStack({ readLoadout: w.read });
  const [lead, mem] = [s.pilot(), s.pilot()];
  w.worn.set(lead.uid, { menu_star: 'star_blue_giant', menu_planets: 'planets_ringed', ship_decor: 'decor_pennant' });
  w.worn.set(mem.uid, { ship_vfx: 'vfx_ion_trail', card_frame: 'frame_brass' });
  await poll(s, lead);
  await poll(s, mem);
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  const v = await poll(s, mem);
  assert.deepEqual(loadoutsOf(v), [
    [lead.uid, { ...EMPTY, menu_star: 'star_blue_giant', menu_planets: 'planets_ringed', ship_decor: 'decor_pennant' }],
    [mem.uid, { ...EMPTY, ship_vfx: 'vfx_ion_trail', card_frame: 'frame_brass' }],
  ]);
  for (const x of v.party.members) assert.deepEqual(Object.keys(x.loadout), [...SLOTS], 'every slot, in order');
  assert.deepEqual(loadoutsOf(await poll(s, lead)), loadoutsOf(v), 'every member sees the same');
  assert.deepEqual(s.hub.partyView(mem.uid).members.map((x) => x.loadout), v.party.members.map((x) => x.loadout), 'party/join\'s answer too');
  assert.deepEqual(w.reads.sort((a, b) => a - b), [lead.uid, mem.uid].sort((a, b) => a - b));
});

test('RJ 612: an equip (noteLoadout) wakes every member\'s held party poll with the new loadout and moves the version; a poll without party=1, and one in no party, are untouched', async () => {
  const w = fakeWardrobe();
  const s = makeStack({ readLoadout: w.read });
  const [lead, mem, third, out] = [s.pilot(), s.pilot(), s.pilot(), s.pilot()];
  for (const p of [lead, mem, third, out]) await poll(s, p);
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  assert.equal((await accept(s, third, mem)).result, 'ok');
  const vl = (await poll(s, lead)).version;
  const vt = (await poll(s, third)).version;
  const plain = await poll(s, third, { party: false });
  const hl = await hold(s, lead, vl);
  const ht = await hold(s, third, vt);
  const hPlain = await hold(s, mem, (await poll(s, mem, { party: false })).version, { party: false });
  const hOut = await hold(s, out, (await poll(s, out)).version);

  const now = { ...EMPTY, ship_decor: 'decor_pennant', menu_star: 'star_eureka' };
  assert.equal(s.m.reg.noteLoadout(mem.uid, now), true);
  await tick();
  assert.equal(hl.done && ht.done, true, 'both held party polls woke');
  for (const h of [hl, ht]) assert.deepEqual(h.value.party.members.find((x) => x.user_id === mem.uid).loadout, now);
  assert.notEqual(hl.value.version, vl);
  assert.notEqual(ht.value.version, vt);
  await tick();
  assert.equal(hPlain.done || hOut.done, false, 'a poll without party=1 and one outside the party stay held');
  assert.equal((await poll(s, third, { party: false })).version, plain.version, 'without party=1: the same version');

  // The same loadout again moves nothing; one outside a party is false and wakes nothing.
  const again = await hold(s, lead, hl.value.version);
  assert.equal(s.m.reg.noteLoadout(mem.uid, now), true);
  assert.equal(s.m.reg.noteLoadout(out.uid, { ...EMPTY, ship_vfx: 'vfx_ion_trail' }), false);
  await tick();
  assert.equal(again.done || hOut.done, false);
  // A malformed loadout (not the route's) reads as the base look where it is not an id: never a crash.
  assert.equal(s.m.reg.noteLoadout(mem.uid, { ship_decor: 'Bad Id', menu_star: 42, card_frame: 'frame_brass', hat: 'x' }), true);
  await tick();
  assert.equal(again.done, true);
  assert.deepEqual(again.value.party.members.find((x) => x.user_id === mem.uid).loadout, { ...EMPTY, card_frame: 'frame_brass' });
});

test('RJ 612: an equip landing while the join\'s read is in flight wins over that read -- the joiner\'s, and a new party\'s leader\'s', async () => {
  const w = fakeWardrobe();
  const s = makeStack({ readLoadout: w.read });
  const [lead, mem] = [s.pilot(), s.pilot()];
  await poll(s, lead);
  await poll(s, mem);
  w.worn.set(lead.uid, { menu_star: 'star_blue_giant' });
  w.worn.set(mem.uid, { ship_decor: 'decor_pennant' });
  w.stall.add(lead.uid);
  w.stall.add(mem.uid);
  const joining = accept(s, mem, lead);
  await tick();
  assert.equal(s.m.reg.parties.of(mem.uid), null, 'the reads come before the lock');
  // Both equip meanwhile (their PUTs answered while the reads are held): the reads return what they saw before.
  const leadNow = { ...EMPTY, menu_star: 'star_eureka' };
  const memNow = { ...EMPTY, ship_decor: 'decor_ghost_veil' };
  assert.equal(s.m.reg.noteLoadout(lead.uid, leadNow), false, 'in no party yet');
  assert.equal(s.m.reg.noteLoadout(mem.uid, memNow), false);
  w.release(lead.uid);
  w.release(mem.uid);
  assert.equal((await joining).result, 'ok');
  assert.deepEqual(loadoutsOf(await poll(s, mem)), [[lead.uid, leadNow], [mem.uid, memNow]]);

  // Once the reads are applied nothing is pending: a later read is what it reads.
  const third = s.pilot();
  await poll(s, third);
  w.worn.set(third.uid, { card_frame: 'frame_brass' });
  assert.equal((await accept(s, third, lead)).result, 'ok');
  assert.deepEqual((await poll(s, third)).party.members[2].loadout, { ...EMPTY, card_frame: 'frame_brass' });
});

const sorted = (...uids) => uids.sort((x, y) => x - y);
const failures = (s) => s.m.logger.lines.filter((l) => l.includes('loadout failed'));

test('RJ 612: a read that fails with nothing known is the base look, logged; the next equip mends it, and so does the party\'s next join, which reads only what is not known', async () => {
  const w = fakeWardrobe();
  const s = makeStack({ readLoadout: w.read });
  const [lead, mem, third, fourth] = [s.pilot(), s.pilot(), s.pilot(), s.pilot()];
  for (const p of [lead, mem, third, fourth]) await poll(s, p);
  w.worn.set(lead.uid, { menu_background: 'background_nebula' });
  w.worn.set(mem.uid, { ship_vfx: 'vfx_ion_trail' });
  w.worn.set(third.uid, { card_frame: 'frame_brass' });
  w.fail.add(lead.uid);
  w.fail.add(mem.uid);
  assert.equal((await accept(s, mem, lead)).result, 'ok', 'a failed read refuses nothing');
  assert.deepEqual(loadoutsOf(await poll(s, mem)), [[lead.uid, EMPTY], [mem.uid, EMPTY]]);
  assert.deepEqual(failures(s).sort(), sorted(lead.uid, mem.uid).map((u) =>
    `[party] reading user ${u}'s loadout failed: the database went away; the base look until their next equip or the party's next join`));

  // mem equips: known. third's join reads third and the leader, still not known; mem, the inviter, is not read again.
  const now = { ...EMPTY, ship_decor: 'decor_pennant' };
  assert.equal(s.m.reg.noteLoadout(mem.uid, now), true);
  w.reads.length = 0;
  assert.equal((await accept(s, third, mem)).result, 'ok');
  assert.deepEqual(sorted(...w.reads), sorted(lead.uid, third.uid));
  assert.deepEqual(loadoutsOf(await poll(s, third)), [
    [lead.uid, { ...EMPTY, menu_background: 'background_nebula' }], [mem.uid, now], [third.uid, { ...EMPTY, card_frame: 'frame_brass' }],
  ]);
  w.reads.length = 0;
  assert.equal((await accept(s, fourth, third)).result, 'ok');
  assert.deepEqual(w.reads, [fourth.uid], 'everyone is known: the joiner alone');
});

test('RJ 612: a read that fails never takes a known loadout away: at another\'s join, at a join sent again, at a second join racing the first, and at the joiner\'s move to another party', async () => {
  const w = fakeWardrobe();
  const s = makeStack({ readLoadout: w.read });
  const [lead, mem, third, other, racer] = [s.pilot(), s.pilot(), s.pilot(), s.pilot(), s.pilot()];
  for (const p of [lead, mem, third, other, racer]) await poll(s, p);
  const leadWears = { ...EMPTY, menu_star: 'star_blue_giant' };
  const memWears = { ...EMPTY, ship_vfx: 'vfx_ion_trail' };
  w.worn.set(lead.uid, leadWears);
  w.worn.set(mem.uid, memWears);
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  assert.deepEqual(loadoutsOf(await poll(s, mem)), [[lead.uid, leadWears], [mem.uid, memWears]]);

  w.fail.add(lead.uid);
  assert.equal((await accept(s, third, lead)).result, 'ok');
  assert.deepEqual(loadoutsOf(await poll(s, mem)).slice(0, 2), [[lead.uid, leadWears], [mem.uid, memWears]], 'at third\'s join');
  w.fail.add(lead.uid).add(mem.uid);
  assert.deepEqual([(await accept(s, mem, lead)).result, failures(s).length > 0], ['ok', true]);
  assert.deepEqual(loadoutsOf(await poll(s, mem)).slice(0, 2), [[lead.uid, leadWears], [mem.uid, memWears]], 'at mem\'s join sent again');
  assert.match(failures(s).at(-1), /; what they wore stands$/);

  // mem moves to other's party, its read failing: what it wore in the old party goes with it.
  w.fail.add(mem.uid);
  assert.equal((await accept(s, mem, other)).result, 'ok');
  assert.deepEqual(loadoutsOf(await poll(s, mem)), [[other.uid, EMPTY], [mem.uid, memWears]], 'moved');

  // Two joins that both read a leader in no party yet: the first's read lands, the second's fails after it.
  const boss = s.pilot();
  await poll(s, boss);
  const calls = [];
  const [a, b] = [racer, s.pilot()];
  const real = w.read;
  w.hook = (uid) => (uid === boss.uid ? new Promise((resolve, reject) => { calls.push({ resolve, reject }); }) : null);
  const first = accept(s, a, boss);
  const second = accept(s, b, boss);
  await tick();
  assert.equal(calls.length, 2, 'both joins read the leader');
  calls[0].resolve(leadWears);
  assert.equal((await first).result, 'ok');
  calls[1].reject(new Error('too late'));
  assert.equal((await second).result, 'ok');
  w.hook = null;
  assert.equal(real, w.read);
  assert.deepEqual(loadoutsOf(await poll(s, a))[0], [boss.uid, leadWears], 'the later failure left it');
});

test('RJ 612: in a full party a loadout not known is mended by a member\'s join sent again, and by a join refused PARTY_FULL', async () => {
  for (const by of ['member', 'stranger']) {
    const w = fakeWardrobe();
    const s = makeStack({ readLoadout: w.read });
    const [lead, b, c, d, stranger] = [s.pilot(), s.pilot(), s.pilot(), s.pilot(), s.pilot()];
    for (const p of [lead, b, c, d, stranger]) await poll(s, p);
    w.worn.set(d.uid, { ship_decor: 'decor_pennant' });
    for (const p of [b, c]) assert.equal((await accept(s, p, lead)).result, 'ok');
    w.fail.add(d.uid);
    assert.equal((await accept(s, d, lead)).result, 'ok');
    const v = await poll(s, b);
    assert.deepEqual(v.party.members[3].loadout, EMPTY);
    const h = await hold(s, b, v.version);
    const r = await accept(s, by === 'member' ? c : stranger, lead);
    assert.deepEqual([r.result, r.code], by === 'member' ? ['ok', undefined] : ['error', 'PARTY_FULL']);
    await tick();
    assert.equal(h.done, true, `${by}: the held polls wake with it`);
    assert.deepEqual(h.value.party.members[3].loadout, { ...EMPTY, ship_decor: 'decor_pennant' }, by);
    assert.equal(h.value.party.members.length, 4);
  }
});

test('RJ 612: a party that could not form when the join came, but can under the lock (the inviter\'s first party=1 poll between), still has everyone\'s loadout', async () => {
  const w = fakeWardrobe();
  const s = makeStack({ readLoadout: w.read });
  const [lead, mem] = [s.pilot(), s.pilot()];
  w.worn.set(lead.uid, { menu_star: 'star_eureka' });
  w.worn.set(mem.uid, { ship_decor: 'decor_pennant' });
  await poll(s, mem);
  const joining = accept(s, mem, lead);
  await poll(s, lead);
  assert.deepEqual(await joining, { result: 'ok', party: s.m.reg.parties.of(lead.uid).id, joined: true });
  assert.deepEqual(loadoutsOf(await poll(s, mem)),
    [[lead.uid, { ...EMPTY, menu_star: 'star_eureka' }], [mem.uid, { ...EMPTY, ship_decor: 'decor_pennant' }]]);
});

test('RJ 612: a joiner whose loadout read finds no such account is refused AUTH_INVALID, nothing changed; an inviter\'s is not the joiner\'s refusal', async () => {
  const w = fakeWardrobe();
  const s = makeStack({ readLoadout: w.read });
  const [lead, mem] = [s.pilot(), s.pilot()];
  await poll(s, lead);
  w.hook = (uid) => (uid === mem.uid ? Promise.resolve(null) : null);
  const r = await accept(s, mem, lead);
  assert.deepEqual([r.result, r.code], ['error', 'AUTH_INVALID']);
  assert.deepEqual([s.m.reg.parties.size, s.m.reg.parties.apps.has(mem.uid)], [0, false]);
  w.hook = (uid) => (uid === lead.uid ? Promise.resolve(null) : null);
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  assert.deepEqual(loadoutsOf(await poll(s, mem)), [[lead.uid, EMPTY], [mem.uid, EMPTY]]);
});

test('RJ 612: the shop closed (the catalog failed its check) -- every member reads every slot "", and nothing is read', async () => {
  const closed = openCatalog({ schema: 2, items: [] });
  assert.equal(closed.open, false);
  const db = { execute() { throw new Error('the shop is closed: no read'); } };
  const s = makeStack({ readLoadout: (uid) => partyLoadout(uid, { catalog: closed, db }) });
  const [lead, mem] = [s.pilot(), s.pilot()];
  await poll(s, lead);
  await poll(s, mem);
  assert.equal((await accept(s, mem, lead)).result, 'ok');
  assert.deepEqual(loadoutsOf(await poll(s, mem)), [[lead.uid, EMPTY], [mem.uid, EMPTY]]);
  assert.equal(s.m.logger.lines.some((l) => l.includes('loadout failed')), false);
  assert.deepEqual(await partyLoadout(1, { catalog: null }), EMPTY, 'no catalog at all: the same');
});
