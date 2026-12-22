'use strict';
// RJ 604 stage 1, parties in the lobby registry over a fake box and a fake clock (Wobble Planet specs/friends.md, 2.9:
// "the party is one place"): joining (the inviter's party; {party: null} for an app without parties; PARTY_FULL;
// another party's invite passing a leader's lead), together or not at all (a held seat at once, PARTY_MATCH_FULL
// changing nothing), versions saying who updates, held seats (every member not seated with the leader, renewed, not
// presence, counted as taken), Quickplay counting every member, the leader's other joins needing a seat per member,
// PARTY_AWAY, a member's own move, kept seats against player-left (and a stranger's Quickplay), the away kick, KICK,
// a new leader, BRING PARTY (return), INVITE ONLY, blocks and unfriending, party_exit, the flags, the hook, holds() and
// join_user beside it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { verify } = require('../src/auth/tokens');
const {
  ADMITTED_HOLD_MS, SEAT_RESERVATION_MS, SEAT_LIST_GRACE_MS, FOLLOW_WINDOW_MS, PARTIES_OFF, NOT_IN_PARTY, PARTY_LEADER, NOT_LEADER,
  NOT_A_MEMBER, PARTY_NO_ROOM, DEFAULT_AWAY_KICK_SEC,
} = require('../src/match/registry');
const { ONLINE_MS, MAX_MEMBERS, EXIT_MS } = require('../src/match/parties');
const { defaultView } = require('../src/config/remote');
const { emptyLoadout } = require('../src/contract/shop');
const hub = require('../src/social/hub');
const { createGuestCull } = require('../src/guests/cull');
const { JOIN_KEY, FP_B, makeRegistry, player, beat } = require('./match_fixture');

function tokenOf(data, nowMs) {
  const r = verify(data.join_token, { keyHex: JOIN_KEY, typ: 'j', env: 'dev', nowSec: Math.floor(nowMs / 1000) });
  assert.ok(r.ok, `join token does not verify: ${r.reason}`);
  return r.payload;
}

// A poll of GET /v1/me/social by p's app, party=1 unless said otherwise.
function polled(m, ...ps) {
  for (const p of ps) m.reg.notePoll(p.uid, { wire: p.wire, fp: p.fp, party: true, uname: p.uname, guest: false });
}

function polledAs(m, p, extra) {
  m.reg.notePoll(p.uid, { wire: p.wire, fp: p.fp, party: true, uname: p.uname, guest: false, ...extra });
}

// p accepts <inviter>'s invite (a link unless said otherwise), from p's protocol.
function accept(m, p, inviter, extra = {}) {
  return m.reg.joinParty({
    uid: p.uid, uname: p.uname, guest: false, inviter: { uid: inviter.uid, uname: inviter.uname }, via: 'link',
    wire: p.wire, fp: p.fp, ...extra,
  });
}

// A party <leader> leads with <members>, every app polled just now.
async function makeParty(m, leader, ...members) {
  polled(m, leader);
  for (const x of members) {
    polled(m, x);
    const r = await accept(m, x, leader);
    assert.equal(r.result, 'ok', JSON.stringify(r));
  }
  return m.reg.parties.of(leader.uid);
}

const seatOf = (lobby, uid) => [...lobby.seats].find(([, s]) => s.uid === uid && !s.call) || null;
const heldOf = (lobby, uid) => [...lobby.seats].find(([, s]) => s.uid === uid && s.call) || null;
const seatsOf = (lobby, uid) => [...lobby.seats.values()].filter((s) => s.uid === uid);
const slots = (m, uid) => m.reg.partyOf(uid).members.map((x) => [x.user_id, x.slot]);
const view = (m, uid) => m.reg.partyOf(uid);
const jp = (m, p, extra = {}) => m.reg.join({ ...p, mode: 'join_party', ...extra });

// The lobby a queued join waits on: its target, or (quickplay) the one booting for it.
function lobbyOfTicket(m, q) {
  const t = m.reg.tickets.get(q.queued.ticket);
  if (t.target.type === 'lobby') return m.reg.lobbies.get(t.target.lobbyId);
  return [...m.reg.lobbies.values()].find((l) => l.state === 'BOOTING');
}

// p's join (quickplay, or `mode`) ends in a seat it takes: a lobby that boots for it reaches PREGAME (with `bots`), the
// poll collects the seat and the game server reports p joined. Resolves the lobby.
async function takesSeat(m, p, { mode = p.mode, bots = 0, extra = {} } = {}) {
  let r = await m.reg.join({ ...p, mode, ...extra });
  if (r.result === 'queued') {
    const lobby = lobbyOfTicket(m, r);
    await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME', { bots }), join_policy: 'friends' });
    r = m.reg.poll(r.queued.ticket, p.install);
  }
  assert.equal(r.result, 'ok', JSON.stringify(r));
  const tok = tokenOf(r.data, m.clock.t);
  m.reg.playerJoined(tok.lobby, { user_id: p.uid, seat: tok.seat });
  return m.reg.lobbies.get(tok.lobby);
}

// Member p takes the seat held for them (join_party) and the game server reports them joined.
async function takesHeld(m, p) {
  const r = await jp(m, p);
  assert.equal(r.result, 'ok', JSON.stringify(r));
  const tok = tokenOf(r.data, m.clock.t);
  m.reg.playerJoined(tok.lobby, { user_id: p.uid, seat: tok.seat });
  return tok;
}

// The game server reports p gone from <lobby>.
const leaves = (m, lobby, p) => m.reg.playerLeft(lobby.id, { user_id: p.uid, seat: seatOf(lobby, p.uid)[0] });

// <ms> passes in steps of at most 30 s: at each, every lobby past BOOTING heartbeats as it is (its seated players, its
// bots, its policy) and ps's apps poll; then the sweep.
async function later(m, ms, ...ps) {
  while (ms > 0) {
    const step = Math.min(ms, 30 * 1000);
    m.advance(step);
    ms -= step;
    for (const l of [...m.reg.lobbies.values()]) {
      if (l.state !== 'BOOTING') await m.reg.heartbeat(l.id, { ...beat(l, l.state, { bots: l.bots }), join_policy: l.joinPolicy });
    }
    polled(m, ...ps);
  }
  await m.reg.sweep();
}

// A lobby hosted by a new player with <bots> bots, the host seated; `policy` its join policy.
async function hosted(m, { bots = 0, policy = 'friends' } = {}) {
  const host = player({ mode: 'create_private' });
  const q = await m.reg.join(host);
  const lobby = lobbyOfTicket(m, q);
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME', { bots }), join_policy: policy });
  const r = m.reg.poll(q.queued.ticket, host.install);
  m.reg.playerJoined(lobby.id, { user_id: host.uid, seat: tokenOf(r.data, m.clock.t).seat });
  return { host, lobby };
}

test('the away window is the social hub\'s ONLINE_MS (spec 2.2\'s 40 s); a party is at most 4; party_exit lasts 10 min; the away kick is 120 s by default', () => {
  assert.equal(ONLINE_MS, hub.ONLINE_MS);
  assert.equal(MAX_MEMBERS, 4);
  assert.equal(EXIT_MS, 10 * 60 * 1000);
  assert.equal(DEFAULT_AWAY_KICK_SEC, 120);
  assert.equal(defaultView('dev').server.party_away_kick_sec, 120);
});

test('joinParty: {party: null} until the inviter\'s app polls with party=1; then the inviter\'s party, they lead in slot 1; a member\'s invite brings the next in under the same leader', async () => {
  const m = makeRegistry();
  const [a, b, c, d] = [player(), player(), player(), player()];
  assert.deepEqual(await accept(m, b, a), { result: 'ok', party: null, joined: false }, 'a never polled');
  polledAs(m, a, { party: false });
  assert.deepEqual(await accept(m, b, a), { result: 'ok', party: null, joined: false }, 'a poll without party=1');
  polled(m, a, b);
  const r = await accept(m, b, a);
  assert.equal(r.result, 'ok');
  assert.match(r.party, /^[0-9a-f]{16}$/);
  const v = view(m, b.uid);
  assert.deepEqual([v.id, v.leader, slots(m, b.uid)], [r.party, a.uid, [[a.uid, 1], [b.uid, 2]]]);
  assert.deepEqual(v.members[0], {
    user_id: a.uid, username: a.uname, slot: 1, guest: false, with_leader: false, away: false, loadout: emptyLoadout(),
  }, 'RJ 612: with no readLoadout, the base look');
  assert.equal('lobby' in v || 'call' in v, false, 'no seat: no lobby, no call');
  assert.deepEqual(view(m, a.uid).members, v.members, 'every member sees the same party');

  assert.equal((await accept(m, c, b)).party, r.party, 'b, a member, brings c into a\'s party');
  assert.deepEqual(slots(m, c.uid), [[a.uid, 1], [b.uid, 2], [c.uid, 3]]);
  assert.deepEqual(await accept(m, c, a), { result: 'ok', party: r.party, joined: false }, 'joining a party you are in answers it again');
  assert.deepEqual(m.reg.partyMates(c.uid), [a.uid, b.uid, c.uid]);
  assert.equal(m.reg.partyMates(d.uid), null);

  await m.reg.leaveParty(b.uid);
  assert.equal((await accept(m, d, a)).party, r.party);
  assert.deepEqual(slots(m, a.uid), [[a.uid, 1], [d.uid, 2], [c.uid, 3]], 'the lowest free slot; the others keep theirs');

  m.advance(FOLLOW_WINDOW_MS);
  const [e, f] = [player(), player()];
  polled(m, f);
  m.advance(FOLLOW_WINDOW_MS);
  assert.deepEqual(await accept(m, e, f), { result: 'ok', party: null, joined: false }, 'a party=1 poll counts for a follow window');
});

test('joinParty: PARTY_FULL at 4, by a member\'s invite too; a refused join changes nothing; partyMates() is what the route reads its blocks against', async () => {
  const m = makeRegistry();
  const [a, b, c, d, e] = [player(), player(), player(), player(), player()];
  await makeParty(m, a, b, c);
  await makeParty(m, e, player());
  assert.deepEqual(m.reg.partyMates(b.uid), [a.uid, b.uid, c.uid]);
  polled(m, d);
  assert.equal((await accept(m, d, a)).joined, true);
  assert.equal(m.reg.parties.of(a.uid).members.size, MAX_MEMBERS);
  const was = m.reg.parties.of(e.uid);
  assert.deepEqual(await accept(m, e, a), { result: 'error', code: 'PARTY_FULL', opts: {} });
  assert.deepEqual(await accept(m, e, b), { result: 'error', code: 'PARTY_FULL', opts: {} }, 'by a member\'s invite too');
  assert.equal(m.reg.parties.of(e.uid), was, 'refused: e still leads its own party');
  assert.equal(m.reg.partyExitOf(e.uid), null);
});

test('another party\'s invite leaves the old party first: a member just leaves it; a leader\'s passes the lead (slots stay); a party left with one ends, `ended` for that one, nothing for the one who left', async () => {
  const m = makeRegistry();
  const [a, b, c, x, y] = [player(), player(), player(), player(), player()];
  await makeParty(m, a, b, c);
  await makeParty(m, x);
  polled(m, x);
  assert.equal((await accept(m, a, x)).result, 'ok', 'the leader a accepts x\'s invite');
  assert.deepEqual([view(m, b.uid).leader, slots(m, b.uid)], [b.uid, [[b.uid, 2], [c.uid, 3]]], 'b leads now, in slot 2');
  assert.deepEqual(slots(m, a.uid), [[x.uid, 1], [a.uid, 2]]);
  assert.equal(m.reg.partyExitOf(a.uid), null);
  polled(m, y);
  assert.equal((await accept(m, c, y)).result, 'ok');
  assert.equal(view(m, b.uid), null, 'b\'s party, left with b alone, ended');
  assert.deepEqual(m.reg.partyExitOf(b.uid), { reason: 'ended', at: Math.floor(m.clock.t / 1000) });
  assert.equal(m.reg.partyExitOf(c.uid), null, 'c\'s own move: no party_exit');
  assert.match(m.logger.lines.join('\n'), /the lead passed to \d+/);
});

test('together or not at all: with the party in a lobby a joiner gets a held seat there at once; with none free, PARTY_MATCH_FULL naming the leader, and nothing changes; a seat opening lets the same join through', async () => {
  const m = makeRegistry();
  const [lead, mem, n1, n2, z] = [player({ uname: 'Nova' }), player(), player(), player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await takesSeat(m, lead, { bots: 1 });
  assert.ok(heldOf(lobby, mem.uid), 'mem holds a seat');
  assert.equal(view(m, lead.uid).lobby.free, 1, 'lead + mem\'s held seat + 1 bot');

  polled(m, n1);
  assert.equal((await accept(m, n1, lead)).result, 'ok');
  const [, held] = heldOf(lobby, n1.uid);
  assert.deepEqual([held.status, held.call, held.expiresAt], ['reserved', m.reg.parties.of(lead.uid).id, m.clock.t + ADMITTED_HOLD_MS]);
  assert.deepEqual(view(m, n1.uid).call, { ref: lobby.ref, expiresAt: m.clock.t + ADMITTED_HOLD_MS });
  assert.equal(view(m, n1.uid).lobby.free, 0);

  await makeParty(m, n2, z);
  const before = m.reg.parties.of(n2.uid);
  const r = await accept(m, n2, mem);
  assert.deepEqual(r, { result: 'error', code: 'PARTY_MATCH_FULL', opts: { message: "Nova's match is full. Try again when a seat opens." } },
    'by a member\'s invite: the leader is named');
  assert.equal(m.reg.parties.of(n2.uid), before, 'n2 still leads their own party');
  assert.equal(seatsOf(lobby, n2.uid).length, 0);

  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { bots: 0 }));
  assert.equal((await accept(m, n2, mem)).result, 'ok', 'a seat opened: the same invite works');
  assert.ok(heldOf(lobby, n2.uid));
  assert.equal(view(m, z.uid), null, 'n2\'s old party ended');
});

test('together or not at all: a joiner already seated in the leader\'s lobby needs no seat (with_leader, no call); with no party yet, the inviter\'s seat decides', async () => {
  const m = makeRegistry();
  const [a, s] = [player(), player()];
  polled(m, a, s);
  const lobby = await takesSeat(m, a, { bots: 2 });
  assert.equal((await m.reg.join(s)).result, 'ok', 's quickplays into the last seat');
  const [joiner] = [player()];
  polled(m, joiner);
  assert.equal((await accept(m, joiner, a)).code, 'PARTY_MATCH_FULL', 'a has no party yet: a\'s lobby decides');
  assert.equal(m.reg.parties.size, 0);
  const r = await accept(m, s, a);
  assert.equal(r.result, 'ok', 's is in a\'s lobby already');
  const v = view(m, s.uid);
  assert.deepEqual([v.members.map((x) => x.with_leader), 'call' in v, seatsOf(lobby, s.uid).length], [[true, true], false, 1]);
});

test('PARTY_OTHER_VERSION says who updates (you, them, both) against the leader\'s latest poll (the inviter\'s with no party), naming the inviter; it changes nothing; an unknown protocol refuses no one', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player({ uname: 'Nova' }), player({ uname: 'Vega' })];
  polled(m, lead);
  const v = (p, inv = lead) => accept(m, p, inv);
  const you = await v(player({ wire: 16 }));
  assert.deepEqual(you, { result: 'error', code: 'PARTY_OTHER_VERSION', opts: {
    message: "Update Rift Jumpers to join Nova's party.", action: { kind: 'open_store', label: 'Update' }, details: { update: 'you' },
  } }, 'no party yet: the inviter\'s protocol');
  assert.deepEqual((await v(player({ wire: 18 }))).opts, {
    message: 'Nova needs to update Rift Jumpers first.', action: { kind: 'dismiss' }, details: { update: 'them' },
  });
  assert.deepEqual((await v(player({ fp: FP_B }))).opts, {
    message: 'You and Nova are on different builds of Rift Jumpers.', action: { kind: 'dismiss' }, details: { update: 'both' },
  });
  assert.equal(m.reg.parties.size, 0, 'nothing made');
  assert.equal((await v(player({ fp: lead.fp.toUpperCase() }))).result, 'ok', 'a fingerprint is compared lower-cased');

  await makeParty(m, lead, mem);
  polledAs(m, lead, { wire: 18 });
  const r = await v(player(), mem);
  assert.equal(r.opts.details.update, 'you', 'the leader\'s latest poll is the party\'s protocol');
  assert.equal(r.opts.message, "Update Rift Jumpers to join Vega's party.", 'the inviter is named');

  const [x, y] = [player(), player({ wire: 9 })];
  polledAs(m, x, { wire: undefined, fp: undefined });
  assert.equal((await v(y, x)).result, 'ok', 'x\'s app never named a protocol: no refusal');
});

test('held seats: the leader takes a seat; every member gets one held there, which is not where they are but is taken room; join_party makes it a 60 s reservation', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const q = await m.reg.join(lead);
  assert.equal(q.result, 'queued');
  assert.equal(m.host.started.length, 1, 'one lobby spawned for the two of them');
  const lobby = lobbyOfTicket(m, q);
  assert.equal(heldOf(lobby, mem.uid), null, 'a ticket is no seat: nothing held while the lobby boots');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.equal(m.reg.poll(q.queued.ticket, lead.install).result, 'ok', 'the ticket was admitted at the heartbeat');
  const [heldSeat, held] = heldOf(lobby, mem.uid);
  assert.deepEqual([held.status, held.call], ['reserved', m.reg.parties.of(lead.uid).id]);
  assert.equal(m.reg.presenceOf(mem.uid), null, 'a held seat is not where the member is');
  assert.deepEqual([m.reg.lobbyOf(lead.uid).members, m.reg.lobbyOf(lead.uid).players], [[lead.uid], 2], 'it takes room, not presence');
  assert.equal(m.reg.holds(mem.uid), true);
  const v = view(m, mem.uid);
  assert.deepEqual(v.lobby, { ref: lobby.ref, kind: 'quickplay', state: 'lobby', players: 2, bots: 0, max: 4, access: 'friends', free: 2 });
  assert.deepEqual(v.members.map((x) => x.with_leader), [true, false]);
  assert.equal(view(m, lead.uid).call, undefined, 'the call is the member\'s own');

  m.advance(5000);
  const r = await jp(m, mem);
  assert.equal(r.result, 'ok', JSON.stringify(r));
  const tok = tokenOf(r.data, m.clock.t);
  assert.deepEqual([tok.lobby, tok.seat, tok.uid, tok.host], [lobby.id, heldSeat, mem.uid, false]);
  assert.deepEqual([held.call, held.expiresAt], [undefined, m.clock.t + SEAT_RESERVATION_MS], 'the held seat, now a 60 s reservation');
  assert.equal(m.reg.presenceOf(mem.uid), 'lobby');
  assert.deepEqual(view(m, mem.uid).members.map((x) => x.with_leader), [true, true]);
  assert.equal(view(m, mem.uid).call, undefined);
  assert.match(m.logger.lines.join('\n'), /\[party\] [0-9a-f]{16}: \d+ called to lobby/);
  assert.match(m.logger.lines.join('\n'), /took their seat in lobby/);
});

test('a held seat is made again (renewed in place) while the member stays unseated: never free for a stranger; a reservation the member never collects turns back into a held seat', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await takesSeat(m, lead, { bots: 2 });
  const [seat] = heldOf(lobby, mem.uid);
  for (let i = 0; i < 3; i++) {
    await later(m, ADMITTED_HOLD_MS, lead, mem);
    assert.equal(heldOf(lobby, mem.uid)[0], seat, `still the same held seat after ${i + 1} windows`);
    assert.equal(view(m, mem.uid).call.expiresAt, m.clock.t + ADMITTED_HOLD_MS, 'the call made again');
  }
  const stranger = player();
  const q = await m.reg.join(stranger);
  assert.equal(q.result, 'queued', 'the lobby is full (lead, mem\'s held seat, 2 bots): Quickplay spawns elsewhere');
  assert.notEqual(lobbyOfTicket(m, q), lobby);

  assert.equal((await jp(m, mem)).result, 'ok');
  await later(m, SEAT_RESERVATION_MS, lead, mem);
  assert.ok(heldOf(lobby, mem.uid), 'the reservation lapsed: a held seat again, before anyone else could take it');
  assert.equal(seatOf(lobby, mem.uid), null);
});

test('Quickplay counts every member, whatever their app\'s protocol now: a public lobby only with room for the whole party, else a spawn for that many', async () => {
  const m = makeRegistry();
  const x = (await hosted(m)).lobby;
  // x is private; a public lobby with 2 seats free:
  const s1 = player();
  const pub = await takesSeat(m, s1, { bots: 1 });
  assert.notEqual(pub, x);
  const [lead, m1, m2] = [player(), player(), player()];
  await makeParty(m, lead, m1, m2);
  polledAs(m, m2, { fp: FP_B });
  const r = await m.reg.join(lead);
  assert.equal(r.result, 'queued', 'three seats needed, two free: no lobby');
  const fresh = lobbyOfTicket(m, r);
  assert.ok(fresh && fresh !== pub);
  await m.reg.heartbeat(fresh.id, beat(fresh, 'PREGAME'));
  assert.ok(heldOf(fresh, m1.uid) && heldOf(fresh, m2.uid), 'both held there, m2 too');
});

test('the leader\'s other joins need a free seat for each member: join_user by a link or on a seated friend is LOBBY_FULL "That lobby doesn\'t have room for your party."; a follow that resolves into such a lobby fails the same; HOST always fits', async () => {
  const m = makeRegistry();
  const [lead, mem, friend] = [player(), player(), player()];
  await makeParty(m, lead, mem);
  const { host, lobby: tight } = await hosted(m, { bots: 2 });
  const full = { result: 'error', code: 'LOBBY_FULL', opts: { message: PARTY_NO_ROOM } };
  const link = (h) => ({ mode: 'join_user', inviter: { uid: h.uid, uname: h.uname }, invitedBy: [] });
  assert.deepEqual(await m.reg.join({ ...lead, ...link(host) }), full);
  assert.deepEqual(await m.reg.join({ ...lead, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname, friend: true }, invitedBy: [] }), full);
  assert.equal(seatsOf(tight, lead.uid).length, 0);
  assert.equal((await m.reg.join({ ...player(), ...link(host) })).result, 'ok', 'a solo player fits');

  const f = await m.reg.join({ ...lead, mode: 'join_user', inviter: { uid: friend.uid, uname: friend.uname, friend: true }, invitedBy: [] });
  assert.deepEqual([f.result, f.queued.kind], ['queued', 'follow']);
  polled(m, lead, mem);
  await takesSeat(m, { ...friend, mode: 'create_private' }, { bots: 2 });
  assert.deepEqual(m.reg.poll(f.queued.ticket, lead.install), full, 'the follow resolved into a lobby the party does not fit');

  const { host: roomyHost, lobby: roomy } = await hosted(m, { bots: 1 });
  assert.equal((await m.reg.join({ ...lead, ...link(roomyHost) })).result, 'ok');
  assert.ok(heldOf(roomy, mem.uid), 'room for both: mem held there');

});

test('HOST: the leader\'s own new lobby always fits the party; the held seats move with the leader', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const first = await takesSeat(m, lead, { bots: 0 });
  assert.ok(heldOf(first, mem.uid));
  polled(m, lead, mem);
  const own = await takesSeat(m, lead, { mode: 'create_private', bots: 0 });
  assert.notEqual(own, first);
  assert.ok(heldOf(own, mem.uid), 'held in the new lobby');
  assert.equal(heldOf(first, mem.uid), null, 'not in the old one');
});

test('PARTY_AWAY: while a member is away (their away mark, or 40 s without a poll) the leader\'s every join but join_party is refused, changing nothing; a poll ends it; a member\'s own join is not refused', async () => {
  const m = makeRegistry();
  const [lead, mem, other] = [player(), player(), player()];
  await makeParty(m, lead, mem, other);
  const { host, lobby: priv } = await hosted(m);
  m.reg.markAway(mem.uid);
  assert.deepEqual(view(m, lead.uid).members.map((x) => x.away), [false, true, false]);
  const away = { result: 'error', code: 'PARTY_AWAY', opts: {} };
  const tries = [
    { ...lead }, { ...lead, mode: 'create_private' }, { ...lead, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname }, invitedBy: [] },
    { ...lead, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname, friend: true }, invitedBy: [] },
  ];
  for (const p of tries) assert.deepEqual(await m.reg.join(p), away, p.mode);
  assert.deepEqual([m.reg.tickets.size, m.host.started.length], [0, 1], 'no ticket, no spawn (only the host\'s lobby)');
  polled(m, mem);
  assert.equal(view(m, lead.uid).members[1].away, false, 'the poll ended the mark');

  m.advance(ONLINE_MS - 1);
  polled(m, lead, other);
  assert.equal(view(m, lead.uid).members[1].away, false);
  m.advance(1);
  assert.equal(view(m, lead.uid).members[1].away, true, '40 s without a poll');
  assert.deepEqual(await m.reg.join(lead), away);
  polled(m, mem);
  const lobby = await takesSeat(m, lead);

  // In a lobby: away again; the leader's PARTY_AWAY changes nothing there (their seat, the held ones).
  m.reg.markAway(other.uid);
  const before = [...lobby.seats.keys()];
  assert.deepEqual(await m.reg.join(lead), away);
  assert.deepEqual([...lobby.seats.keys()], before);
  const own = await m.reg.join({ ...mem, mode: 'create_private' });
  assert.equal(own.result, 'queued', 'a member\'s own join is not refused (and takes them out)');
});

test('a member\'s own join takes them out of the party first (no party_exit); join_user {friend} naming their own leader is join_party; naming another member, an own move', async () => {
  const m = makeRegistry();
  const [lead, a, b, c] = [player(), player(), player(), player()];
  await makeParty(m, lead, a, b, c);
  const lobby = await takesSeat(m, lead);
  const viaFriend = (p, to) => m.reg.join({ ...p, mode: 'join_user', inviter: { uid: to.uid, uname: to.uname, friend: true }, invitedBy: [] });
  const r = await viaFriend(a, lead);
  assert.equal(r.result, 'ok', JSON.stringify(r));
  assert.equal(tokenOf(r.data, m.clock.t).seat, [...lobby.seats].find(([, s]) => s.uid === a.uid)[0]);
  assert.deepEqual([heldOf(lobby, a.uid), m.reg.parties.of(a.uid).leader], [null, lead.uid], 'took the held seat, still a member');

  assert.equal((await m.reg.join({ ...b, mode: 'create_private' })).result, 'queued');
  assert.deepEqual([m.reg.parties.of(b.uid), heldOf(lobby, b.uid), m.reg.partyExitOf(b.uid)], [null, null, null]);
  m.reg.playerJoined(lobby.id, { user_id: a.uid, seat: seatOf(lobby, a.uid)[0] });
  assert.equal((await viaFriend(c, a)).result, 'ok', 'JOIN on a member: a seat beside them, as anyone\'s');
  assert.equal(m.reg.parties.of(c.uid), null, 'c left the party first');

  m.view.flags.parties = false;
  assert.equal((await viaFriend(a, lead)).result, 'ok', 'parties off: a plain join_user');
  assert.equal(m.reg.parties.of(a.uid), null, 'and an own move');
});

test('kept seats: a member\'s seat that goes (player-left, or a heartbeat no longer listing it) is held for them under a new seat id, counted as taken (a stranger\'s Quickplay and JOIN pass it by), until join_party takes it back', async () => {
  const m = makeRegistry();
  const [lead, mem, m2] = [player(), player(), player()];
  await makeParty(m, lead, mem, m2);
  const lobby = await takesSeat(m, lead, { bots: 1 });
  await takesHeld(m, mem);
  await takesHeld(m, m2);
  const [oldSeat] = seatOf(lobby, mem.uid);
  await leaves(m, lobby, mem);
  const [keptSeat, kept] = heldOf(lobby, mem.uid);
  assert.notEqual(keptSeat, oldSeat, 'a new seat id');
  assert.deepEqual([kept.status, kept.kept, lobby.seats.size], ['reserved', true, 3]);
  assert.equal(m.reg.presenceOf(mem.uid), null, 'not there');
  const v = view(m, mem.uid);
  assert.deepEqual([v.call.ref, v.lobby.free, v.members.map((x) => x.with_leader)], [lobby.ref, 0, [true, false, true]]);
  assert.match(m.logger.lines.join('\n'), new RegExp(`${mem.uid}'s seat in lobby ${lobby.id} kept`));

  const stranger = player();
  const q = await m.reg.join(stranger);
  assert.notEqual(lobbyOfTicket(m, q), lobby, 'Quickplay does not hand the kept seat to a stranger');
  const j = await m.reg.join({ ...player(), mode: 'join_user', inviter: { uid: lead.uid, uname: lead.uname, friend: true }, invitedBy: [] });
  assert.equal(j.result, 'queued', 'a JOIN on the leader waits: the lobby is full');

  await later(m, 90 * 1000, lead, mem, m2);
  assert.equal(heldOf(lobby, mem.uid)[0], keptSeat, 'kept, whatever the clock');
  const r = await jp(m, mem);
  assert.equal(r.result, 'ok');
  assert.equal(tokenOf(r.data, m.clock.t).seat, keptSeat, 'join_party takes it back');

  // m2's seat goes by the heartbeat alone (the game server missed player-left), once not seen for SEAT_LIST_GRACE_MS.
  const players = [...lobby.seats].filter(([, s]) => s.status === 'seated' && s.uid !== m2.uid).map(([seat, s]) => ({ user_id: s.uid, seat }));
  m.advance(SEAT_LIST_GRACE_MS);
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { players, bots: 1 }));
  assert.ok(heldOf(lobby, m2.uid), 'kept');

  // A non-member's seat, or a member's outside the party's lobby, is freed as ever.
  const other = await hosted(m);
  await leaves(m, other.lobby, other.host);
  assert.equal(other.lobby.seats.size, 0);
});

test('a heartbeat the game server built before a member\'s player-joined, arriving after it, neither drops nor keeps the seat they just took; one that leaves a seat out SEAT_LIST_GRACE_MS after it was last seen does', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await takesSeat(m, lead, { bots: 1 });
  assert.ok(heldOf(lobby, mem.uid), 'the member is called');
  // The game server sends its requests side by side: the heartbeat of the leader's join (the leader alone) can reach
  // the brain after the member's player-joined (seen in stack_loop's party (j), 2026-12-19).
  const stale = beat(lobby, 'PREGAME', { bots: 1 });
  await takesHeld(m, mem);
  const [seat] = seatOf(lobby, mem.uid);
  await m.reg.heartbeat(lobby.id, stale);
  assert.equal(seatOf(lobby, mem.uid)?.[0], seat, 'their seat stands');
  assert.equal(heldOf(lobby, mem.uid), null, 'not kept in its place');
  assert.doesNotMatch(m.logger.lines.join('\n'), new RegExp(`${mem.uid}'s seat in lobby ${lobby.id} kept`));
  const v = view(m, mem.uid);
  assert.deepEqual([v.call, v.members.map((x) => x.with_leader)], [undefined, [true, true]], 'with the leader, no call');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { bots: 1 }));
  assert.doesNotMatch(m.logger.lines.join('\n'), /which is not theirs/, 'the next heartbeat\'s report of them is theirs');

  // A heartbeat seat list stays the word on a seat gone with no player-left, once the seat has not been seen for
  // SEAT_LIST_GRACE_MS: a member's is kept, a stranger's freed, as before.
  m.advance(SEAT_LIST_GRACE_MS - 1);
  await m.reg.heartbeat(lobby.id, stale);
  assert.equal(seatOf(lobby, mem.uid)?.[0], seat, 'seen within the grace: stands');
  m.advance(1);
  await m.reg.heartbeat(lobby.id, stale);
  assert.equal(seatOf(lobby, mem.uid), null);
  assert.ok(heldOf(lobby, mem.uid), 'past the grace: kept');
  const other = await hosted(m);
  const [hostSeat] = seatOf(other.lobby, other.host.uid);
  await m.reg.heartbeat(other.lobby.id, beat(other.lobby, 'PREGAME', { players: [] }));
  assert.equal(seatOf(other.lobby, other.host.uid)?.[0], hostSeat, 'a stranger\'s, seen within the grace: stands');
  m.advance(SEAT_LIST_GRACE_MS);
  await m.reg.heartbeat(other.lobby.id, beat(other.lobby, 'PREGAME', { players: [] }));
  assert.equal(other.lobby.seats.size, 0, 'past it: freed');
});

test('the leader\'s kept seat keeps the party in that lobby; the leader takes it back with join_party (not refused PARTY_AWAY); without one, join_party is VALIDATION', async () => {
  const m = makeRegistry();
  const [lead, mem, m2] = [player({ uname: 'Nova' }), player(), player()];
  await makeParty(m, lead, mem, m2);
  assert.deepEqual(await jp(m, lead), { result: 'error', code: 'VALIDATION', opts: { message: PARTY_LEADER } });
  const lobby = await takesSeat(m, lead);
  await takesHeld(m, mem);
  m.reg.markAway(lead.uid);
  m.reg.markAway(m2.uid);
  await leaves(m, lobby, lead);
  assert.ok(heldOf(lobby, lead.uid), 'the leader\'s seat is kept');
  const v = view(m, mem.uid);
  assert.deepEqual([v.lobby.ref, v.members.map((x) => x.with_leader)], [lobby.ref, [false, true, false]], 'the party stays in the lobby');
  assert.ok(heldOf(lobby, m2.uid), 'm2\'s seat stays held there');
  assert.equal(view(m, lead.uid).call.ref, lobby.ref, 'the leader is called for it');
  polled(m, lead);
  const r = await jp(m, lead);
  assert.equal(r.result, 'ok', 'm2 is away, and the leader takes their seat back all the same');
  assert.equal(tokenOf(r.data, m.clock.t).lobby, lobby.id);
});

test('the away kick: away for server.party_away_kick_sec from the away mark, or from the last poll, is removed `inactive` and the kept seat goes; a poll in time saves them; an out-of-range value is the default', async () => {
  const m = makeRegistry();
  m.view.server.party_away_kick_sec = 30;
  const [lead, mem, m2] = [player(), player(), player()];
  await makeParty(m, lead, mem, m2);
  const lobby = await takesSeat(m, lead);
  await takesHeld(m, mem);
  m.advance(10 * 1000);
  polled(m, lead, mem, m2);
  m.reg.markAway(mem.uid);
  await leaves(m, lobby, mem);
  m.advance(29 * 1000);
  polled(m, lead, m2);
  await m.reg.sweep();
  assert.ok(m.reg.parties.of(mem.uid), '29 s: still a member');
  m.reg.markAway(mem.uid);
  m.advance(1000);
  polled(m, lead, m2);
  await m.reg.sweep();
  assert.equal(m.reg.parties.of(mem.uid), null, '30 s after the first mark: removed');
  assert.deepEqual(m.reg.partyExitOf(mem.uid), { reason: 'inactive', at: Math.floor(m.clock.t / 1000) });
  assert.equal(heldOf(lobby, mem.uid), null, 'the kept seat went');
  assert.match(m.logger.lines.join('\n'), new RegExp(`${mem.uid} left \\(away for 30 s\\)`));

  // From the last poll: m2 goes quiet. 30 s is under the 40 s it takes to be away: kicked at 40 s.
  m.reg.markAway(lead.uid);
  polled(m, lead);
  m.advance(39 * 1000);
  polled(m, lead);
  await m.reg.sweep();
  assert.ok(m.reg.parties.of(m2.uid));
  m.advance(1000);
  polled(m, lead);
  await m.reg.sweep();
  assert.equal(m.reg.parties.of(m2.uid), null);
  assert.deepEqual(m.reg.partyExitOf(lead.uid), { reason: 'ended', at: Math.floor(m.clock.t / 1000) }, 'left alone: ended');

  // The default, for a value out of range; and from the last poll.
  m.view.server.party_away_kick_sec = 5;
  const [a, b] = [player(), player()];
  await makeParty(m, a, b);
  m.advance(DEFAULT_AWAY_KICK_SEC * 1000 - 1000);
  polled(m, a);
  await m.reg.sweep();
  assert.ok(m.reg.parties.of(b.uid), '119 s');
  m.advance(1000);
  polled(m, a);
  await m.reg.sweep();
  assert.equal(m.reg.parties.of(b.uid), null, '120 s after b\'s last word');
});

test('the away kick: a leader kicked passes the lead to the lowest slot not away; several due at once are each `inactive`', async () => {
  const m = makeRegistry();
  const [a, b, c, d] = [player(), player(), player(), player()];
  await makeParty(m, a, b, c, d);
  m.reg.markAway(b.uid);
  m.advance(DEFAULT_AWAY_KICK_SEC * 1000);
  polled(m, c, d);
  m.reg.markAway(b.uid);
  await m.reg.sweep();
  assert.deepEqual([view(m, c.uid).leader, slots(m, c.uid)], [c.uid, [[c.uid, 3], [d.uid, 4]]], 'a and b went; c (not away) leads');
  assert.deepEqual([m.reg.partyExitOf(a.uid).reason, m.reg.partyExitOf(b.uid).reason], ['inactive', 'inactive']);

  m.advance(DEFAULT_AWAY_KICK_SEC * 1000);
  await m.reg.sweep();
  assert.deepEqual([m.reg.partyExitOf(c.uid).reason, m.reg.partyExitOf(d.uid).reason], ['inactive', 'inactive'], 'the last one too, not `ended`');
  assert.equal(m.reg.parties.size, 0);
});

test('KICK: the leader only, another member only (VALIDATION otherwise); the kicked member\'s held seat goes, a seat of their own stays; `kicked` by the leader\'s name; kicking the last one ends the party', async () => {
  const m = makeRegistry();
  const [lead, mem, m2, out] = [player({ uname: 'Nova' }), player(), player(), player()];
  await makeParty(m, lead, mem, m2);
  const lobby = await takesSeat(m, lead);
  await takesHeld(m, mem);
  assert.deepEqual(await m.reg.kickParty(mem.uid, m2.uid), { result: 'error', code: 'VALIDATION', opts: { message: NOT_LEADER } });
  assert.deepEqual(await m.reg.kickParty(lead.uid, lead.uid), { result: 'error', code: 'VALIDATION', opts: { message: NOT_A_MEMBER } });
  assert.deepEqual(await m.reg.kickParty(lead.uid, out.uid), { result: 'error', code: 'VALIDATION', opts: { message: NOT_A_MEMBER } });

  assert.deepEqual(await m.reg.kickParty(lead.uid, mem.uid), { result: 'ok' });
  assert.equal(seatOf(lobby, mem.uid)[1].status, 'seated', 'seated with the leader: stays seated');
  assert.deepEqual(m.reg.partyExitOf(mem.uid), { reason: 'kicked', by: 'Nova', at: Math.floor(m.clock.t / 1000) });
  assert.ok(heldOf(lobby, m2.uid));
  assert.deepEqual(await m.reg.kickParty(lead.uid, m2.uid), { result: 'ok' });
  assert.equal(heldOf(lobby, m2.uid), null, 'm2\'s held seat went');
  assert.deepEqual([view(m, lead.uid), m.reg.partyExitOf(lead.uid).reason], [null, 'ended']);

  m.view.flags.parties = false;
  assert.deepEqual(await m.reg.kickParty(lead.uid, mem.uid), { result: 'error', code: 'VALIDATION', opts: { message: PARTIES_OFF } });
});

test('a new leader: the leader leaving passes the lead to the lowest slot not away, else the lowest slot; slots stay; the party stays in the lobby the new leader is in, or holds a seat in', async () => {
  const m = makeRegistry();
  const [a, b, c, d] = [player(), player(), player(), player()];
  await makeParty(m, a, b, c, d);
  const lobby = await takesSeat(m, a);
  await takesHeld(m, d);
  m.reg.markAway(b.uid);
  await m.reg.leaveParty(a.uid);
  assert.deepEqual([view(m, b.uid).leader, slots(m, b.uid)], [c.uid, [[b.uid, 2], [c.uid, 3], [d.uid, 4]]], 'b is away: c');
  assert.equal(m.reg.partyExitOf(a.uid), null, 'their own leave');
  assert.ok(seatOf(lobby, a.uid), 'a stays seated');
  const v = view(m, d.uid);
  assert.deepEqual([v.lobby.ref, v.members.map((x) => x.with_leader)], [lobby.ref, [false, false, true]], 'c holds a seat there: the party stays');
  const r = await jp(m, c);
  assert.equal(r.result, 'ok', 'the new leader takes their held seat as a kept one');

  m.reg.markAway(d.uid);
  m.reg.markAway(c.uid);
  await m.reg.leaveParty(c.uid);
  assert.equal(view(m, b.uid).leader, b.uid, 'everyone away: the lowest slot');
});

test('BRING PARTY (return): VALIDATION but for the leader; the party leaves its lobby -- the leader\'s seat no longer the party\'s, every held and kept seat gone -- and seats dropped afterwards are not kept; the next Quickplay takes everyone along', async () => {
  const m = makeRegistry();
  const [lead, mem, m2, m3] = [player({ uname: 'Nova' }), player(), player(), player()];
  await makeParty(m, lead, mem, m2, m3);
  assert.deepEqual(await m.reg.returnParty(mem.uid), { result: 'error', code: 'VALIDATION', opts: { message: NOT_LEADER } });
  assert.deepEqual(await m.reg.returnParty(lead.uid), { result: 'ok' }, 'nothing to do');
  const lobby = await takesSeat(m, lead);
  await takesHeld(m, mem);
  await takesHeld(m, m2);
  await leaves(m, lobby, m2);
  assert.ok(heldOf(lobby, m2.uid) && heldOf(lobby, m3.uid));

  assert.deepEqual(await m.reg.returnParty(lead.uid), { result: 'ok' });
  assert.deepEqual([heldOf(lobby, m2.uid), heldOf(lobby, m3.uid)], [null, null], 'kept and held seats went');
  assert.equal(seatOf(lobby, lead.uid)[1].status, 'seated', 'still connected: a seat for room and presence');
  assert.equal(m.reg.presenceOf(lead.uid), 'lobby');
  const v = view(m, mem.uid);
  assert.deepEqual(['lobby' in v, 'call' in v, v.members.map((x) => x.with_leader)], [false, false, [false, false, false, false]]);
  assert.deepEqual(await jp(m, mem), { result: 'error', code: 'LOBBY_NOT_FOUND', opts: { message: "Nova isn't in a lobby right now." } });
  await leaves(m, lobby, mem);
  await leaves(m, lobby, lead);
  assert.equal(lobby.seats.size, 0, 'not kept: the party left that lobby');

  polled(m, lead, mem, m2, m3);
  const next = await takesSeat(m, lead);
  assert.ok(heldOf(next, mem.uid) && heldOf(next, m2.uid) && heldOf(next, m3.uid), 'everyone along to the next one');
  m.view.flags.parties = false;
  assert.equal((await m.reg.returnParty(lead.uid)).opts.message, PARTIES_OFF);
});

test('INVITE ONLY: a held seat is no one there; a member is never refused by the policy of a lobby the leader is in', async () => {
  const m = makeRegistry();
  const { host, lobby } = await hosted(m, { policy: 'invite_only' });
  const [lead, mem, j] = [player(), player(), player()];
  await makeParty(m, lead, mem);
  const r = await m.reg.join({ ...lead, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname, friend: true }, invitedBy: [host.uid] });
  assert.equal(r.result, 'ok', 'the leader was invited');
  assert.ok(heldOf(lobby, mem.uid), 'mem held there');
  const byMem = { ...j, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname, friend: true }, invitedBy: [mem.uid] };
  assert.deepEqual(await m.reg.join(byMem), { result: 'error', code: 'LOBBY_INVITE_ONLY', opts: {} }, 'mem is not there yet');
  assert.equal((await jp(m, mem)).result, 'ok', 'never refused for the policy');
  assert.equal((await m.reg.join(byMem)).result, 'ok', 'mem holds their seat now: their invite admits j');
});

test('blocks: the blocker goes, unless they lead, then the blocked one -- `removed` either way; unfriending removes a member who came by that friend\'s in-app invite, not a link\'s', async () => {
  const m = makeRegistry();
  const [lead, m1, m2, m3] = [player(), player(), player(), player()];
  await makeParty(m, lead, m1);
  polled(m, m2, m3);
  assert.equal((await accept(m, m2, m1, { via: 'friend' })).result, 'ok');
  assert.equal((await accept(m, m3, lead, { via: 'friend' })).result, 'ok');
  assert.equal(await m.reg.partyBlock(m1.uid, 4040), false, 'not a member: nothing');
  assert.equal(await m.reg.partyUnfriend(lead.uid, m1.uid), 0, 'm1 came by the leader\'s link: stays');
  assert.equal(await m.reg.partyUnfriend(m2.uid, m1.uid), 1);
  assert.deepEqual([view(m, m2.uid), m.reg.partyExitOf(m2.uid).reason], [null, 'removed']);

  assert.equal(await m.reg.partyBlock(m3.uid, m1.uid), true);
  assert.deepEqual([view(m, m3.uid), m.reg.partyExitOf(m3.uid).reason], [null, 'removed'], 'm3 blocked m1: the blocker goes');
  assert.equal(await m.reg.partyBlock(lead.uid, m1.uid), true);
  assert.equal(m.reg.partyExitOf(m1.uid).reason, 'removed', 'the leader blocked m1: m1 goes');
  assert.deepEqual([view(m, lead.uid), m.reg.partyExitOf(lead.uid).reason], [null, 'ended'], 'a party of one ends');
});

test('party_exit: only while in no party, for 10 min, never for one\'s own leave; joining a party forgets it', async () => {
  const m = makeRegistry();
  const [lead, mem, x] = [player(), player(), player()];
  await makeParty(m, lead, mem, x);
  await m.reg.kickParty(lead.uid, mem.uid);
  const at = Math.floor(m.clock.t / 1000);
  assert.deepEqual(m.reg.partyExitOf(mem.uid), { reason: 'kicked', by: lead.uname, at });
  m.advance(EXIT_MS - 1);
  assert.equal(m.reg.partyExitOf(mem.uid).at, at);
  m.advance(1);
  assert.equal(m.reg.partyExitOf(mem.uid), null, '10 min');

  await m.reg.kickParty(lead.uid, x.uid);
  polled(m, lead, x);
  assert.equal((await accept(m, x, lead)).result, 'ok');
  assert.equal(m.reg.partyExitOf(x.uid), null, 'in a party again');
  await m.reg.leaveParty(x.uid);
  assert.equal(m.reg.partyExitOf(x.uid), null, 'their own leave: none, the earlier one forgotten');
  assert.equal(m.reg.partyExitOf(lead.uid).reason, 'ended');
});

test('flags.parties off: {party: null}, the leader joins as one, no held seats, no PARTY_AWAY, join_party / kick / return VALIDATION; the next sweep ends every party with no party_exit, logging once', async () => {
  for (const flag of ['parties', 'friends']) {
    const m = makeRegistry();
    const [lead, mem, other] = [player(), player(), player()];
    await makeParty(m, lead, mem);
    const pub = await takesSeat(m, player(), { bots: 2 });
    m.view.flags[flag] = false;
    polled(m, other);
    assert.deepEqual(await accept(m, other, lead), { result: 'ok', party: null, joined: false }, flag);
    m.reg.markAway(mem.uid);
    const r = await m.reg.join(lead);
    assert.equal(r.result, 'ok', `${flag}: one seat is enough, nobody away counts`);
    assert.equal(tokenOf(r.data, m.clock.t).lobby, pub.id);
    assert.equal(heldOf(pub, mem.uid), null, 'no held seat');
    assert.equal((await jp(m, mem)).opts.message, PARTIES_OFF);
    assert.equal((await m.reg.kickParty(lead.uid, mem.uid)).opts.message, PARTIES_OFF);
    assert.equal((await m.reg.returnParty(lead.uid)).opts.message, PARTIES_OFF);
    assert.equal(m.reg.parties.size, 1, 'until the sweep');
    await m.reg.sweep();
    await m.reg.sweep();
    assert.deepEqual([m.reg.parties.size, view(m, mem.uid), m.reg.partyExitOf(mem.uid), m.reg.partyExitOf(lead.uid)], [0, null, null, null], flag);
    assert.equal(m.logger.lines.filter((l) => /parties are off \(flags.parties or flags.friends\): ending 1/.test(l)).length, 1, flag);
  }
});

test('flags off with the party in a lobby: the sweep ends it and every held seat goes', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await takesSeat(m, lead);
  m.view.flags.parties = false;
  await m.reg.sweep();
  assert.deepEqual([heldOf(lobby, mem.uid), m.reg.holds(mem.uid)], [null, false]);
});

test('onParty hears every member whose view changes (a join, a held seat, away, a lead, a leave, a party_exit lapsing), nothing when nothing changed; a listener that throws does not stop the rest', async () => {
  const lines = [];
  const m = makeRegistry({ logger: { info() {}, warn() {}, error: (s) => lines.push(s) } });
  m.reg.onParty(() => { throw new Error('boom'); });
  const calls = [];
  m.reg.onParty((uids) => calls.push([...uids].sort((a, b) => a - b)));
  const [lead, mem, m2] = [player(), player(), player()];
  const sorted = (...p) => p.map((y) => y.uid).sort((a, b) => a - b);
  const last = () => calls[calls.length - 1];
  polled(m, lead);
  assert.deepEqual(calls, [], 'a poll of someone in no party');
  polled(m, mem);
  await accept(m, mem, lead);
  assert.deepEqual(last(), sorted(lead, mem));
  assert.match(lines.join('\n'), /a party listener failed: boom/);
  const n = calls.length;
  polled(m, mem);
  await m.reg.sweep();
  assert.equal(calls.length, n, 'nothing changed');
  await takesSeat(m, lead);
  assert.deepEqual(last(), sorted(lead, mem), 'the held seat made');
  const k = calls.length;
  m.reg.markAway(mem.uid);
  assert.equal(calls.length, k + 1, 'away');
  polled(m, mem);
  assert.equal(calls.length, k + 2, 'back');
  polled(m, m2);
  await accept(m, m2, lead);
  await m.reg.leaveParty(lead.uid);
  assert.deepEqual(last(), sorted(lead, mem, m2), 'a lead passing, heard by the one who left too');
  await m.reg.kickParty(mem.uid, m2.uid);
  assert.deepEqual(last(), sorted(mem, m2), 'the party ended: the kicked one and the last one');
  const e = calls.length;
  m.advance(EXIT_MS);
  await m.reg.sweep();
  assert.deepEqual(calls.slice(e), [sorted(mem, m2)], 'both party_exits lapsed');
});

test('a held seat no member points at goes at the sweep (the safety net)', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await takesSeat(m, lead);
  lobby.seats.set('stray', { uid: 4242, uname: '', status: 'reserved', expiresAt: m.clock.t, call: 'nope' });
  await m.reg.sweep();
  assert.equal(lobby.seats.has('stray'), false);
  assert.ok(heldOf(lobby, mem.uid), 'the real one stays');
});

test('holds: a party member holds (the guest cull passes them by); join_user is untouched: on a party leader with no seat it is a follow, makes no party, and is seated beside the leader as ever', async () => {
  const m = makeRegistry();
  const [lead, mem, friend] = [player(), player(), player()];
  assert.equal(m.reg.holds(mem.uid), false);
  await makeParty(m, lead, mem);
  assert.deepEqual([m.reg.holds(lead.uid), m.reg.holds(mem.uid)], [true, true]);
  const f = await m.reg.join({ ...friend, mode: 'join_user', inviter: { uid: lead.uid, uname: lead.uname, friend: true } });
  assert.deepEqual([f.result, f.queued.kind], ['queued', 'follow']);
  assert.equal(view(m, friend.uid), null);
  polled(m, lead, mem);
  const lobby = await takesSeat(m, lead);
  assert.equal(m.reg.poll(f.queued.ticket, friend.install).result, 'ok', 'the follower, seated beside the leader');
  assert.ok(heldOf(lobby, mem.uid), 'and the member\'s seat held first');

  const g = await m.reg.join({ ...player(), mode: 'join_user', inviter: { uid: mem.uid, uname: mem.uname, friend: true } });
  assert.deepEqual([g.result, g.queued.kind], ['queued', 'follow'], 'a member holding only a held seat is in no lobby: a JOIN on them follows');
});

test('joining a party gives up the joiner\'s tickets (their own waits are moot once the party decides where they go)', async () => {
  const m = makeRegistry();
  const [lead, friend, joiner] = [player(), player(), player()];
  polled(m, lead, joiner);
  const f = await m.reg.join({ ...joiner, mode: 'join_user', inviter: { uid: friend.uid, uname: friend.uname, friend: true } });
  assert.equal(f.result, 'queued');
  assert.equal((await accept(m, joiner, lead)).result, 'ok');
  assert.equal(m.reg.poll(f.queued.ticket, joiner.install), null, 'gone: QUEUE_TICKET_INVALID at the route');
});

test('the guest cull passes a guest in a party by (holds()), and culls them once they have left', async () => {
  const m = makeRegistry();
  const [lead, guest] = [player(), player()];
  polled(m, lead);
  assert.equal((await accept(m, guest, lead, { guest: true })).result, 'ok');
  const deleted = [];
  const store = { findIdleGuests: async () => [guest.uid], deleteUser: async (uid) => deleted.push(uid) > 0 };
  const cull = createGuestCull({ config: () => ({ server: { guest_cull_days: 30 } }), match: m.reg, store, logger: m.logger });
  assert.deepEqual(await cull.sweep(), { culled: 0, held: 1 });
  await m.reg.leaveParty(guest.uid);
  assert.deepEqual(await cull.sweep(), { culled: 1, held: 0 });
  assert.deepEqual(deleted, [guest.uid]);
});

// --- the review of 2026-12-17 ---------------------------------------------------------------------------------------

test('a party made around an inviter long in the background: their away kick counts from its making, not from their last poll; one who never saw it gets no party_exit', async () => {
  const m = makeRegistry();
  const [inviter, guest, other] = [player({ uname: 'Nova' }), player(), player()];
  polled(m, inviter);
  m.advance(3 * 60 * 1000);
  assert.equal((await accept(m, guest, inviter)).result, 'ok');
  assert.equal(view(m, guest.uid).members.find((x) => x.user_id === inviter.uid).away, true, 'away from its making');
  await m.reg.sweep();
  assert.ok(m.reg.parties.of(guest.uid), 'not kicked at the next sweep');
  await later(m, DEFAULT_AWAY_KICK_SEC * 1000 - 1000, guest);
  assert.ok(m.reg.parties.of(guest.uid), 'the inviter has the whole kick from the party\'s making');
  await later(m, 1000, guest);
  assert.equal(m.reg.parties.of(guest.uid), null, 'then kicked');
  assert.equal(m.reg.partyExitOf(inviter.uid), null, 'the inviter never polled since: no party_exit');
  assert.equal(m.reg.partyExitOf(guest.uid).reason, 'ended');

  // An inviter who polled once since its making saw it: `inactive` as anyone.
  polled(m, inviter);
  m.advance(5 * 60 * 1000);
  assert.equal((await accept(m, other, inviter)).result, 'ok');
  polled(m, inviter);
  await later(m, DEFAULT_AWAY_KICK_SEC * 1000, other);
  assert.deepEqual([m.reg.partyExitOf(inviter.uid).reason, m.reg.partyExitOf(other.uid).reason], ['inactive', 'ended']);

  // The leader who never saw the party is told nothing when it ends without them either (the last member's leave).
  const [x, y] = [player(), player()];
  polled(m, x);
  m.advance(60 * 1000);
  assert.equal((await accept(m, y, x)).result, 'ok');
  await m.reg.leaveParty(y.uid);
  assert.deepEqual([m.reg.partyExitOf(x.uid), m.reg.partyExitOf(y.uid)], [null, null]);
});

test('a leave while in no party forgets no party_exit: a relaunch\'s start leave keeps "Kicked for inactivity." and a kick', async () => {
  const m = makeRegistry();
  const [a, b, c, d] = [player(), player(), player(), player()];
  await makeParty(m, a, b, c);
  m.reg.markAway(b.uid);
  for (let i = 0; i < 5; i++) await later(m, 30 * 1000, a, c);
  assert.equal(m.reg.partyExitOf(b.uid).reason, 'inactive');
  assert.equal(await m.reg.leaveParty(b.uid), false, 'the relaunch\'s start leave: in no party');
  assert.equal(m.reg.partyExitOf(b.uid).reason, 'inactive', 'still there for its first poll');
  polled(m, d);
  assert.equal((await accept(m, d, a)).result, 'ok');
  await m.reg.kickParty(a.uid, d.uid);
  await m.reg.leaveParty(d.uid);
  assert.equal(m.reg.partyExitOf(d.uid).reason, 'kicked');
});

test('a lead change keeps the party in its lobby: a new leader called there, with a stale seat of their own elsewhere, does not pull the party into it; after BRING PARTY, a lead passing before the members have left does not pull it back', async () => {
  const m = makeRegistry();
  const [a, b, c] = [player({ uname: 'A' }), player({ uname: 'B' }), player({ uname: 'C' })];
  const Z = await takesSeat(m, b, { mode: 'create_private' });
  polled(m, a, b, c);
  assert.equal((await accept(m, b, a)).result, 'ok');
  assert.equal((await accept(m, c, a)).result, 'ok');
  const L = await takesSeat(m, a);
  await takesHeld(m, c);
  assert.ok(heldOf(L, b.uid), 'b is called to L; Z still lists b');
  await m.reg.leaveParty(a.uid);
  const v = view(m, c.uid);
  assert.deepEqual([v.leader, v.lobby.ref, 'call' in v], [b.uid, L.ref, false], 'b leads; the party stays in L; c, seated there, is not called');
  assert.ok(heldOf(L, b.uid), 'b\'s held seat in L stays');
  assert.notEqual(Z.ref, L.ref);
  const r = await jp(m, b);
  assert.equal(r.result, 'ok', JSON.stringify(r));
  assert.equal(tokenOf(r.data, m.clock.t).lobby, L.id, 'the new leader takes their seat in L');
  assert.equal(view(m, c.uid).lobby.ref, L.ref);

  // BRING PARTY, then the leader leaves before the others have: the next leader's seat in L is no longer the party's.
  const [x, y, z] = [player(), player(), player()];
  await makeParty(m, x, y, z);
  const M = await takesSeat(m, x);
  await takesHeld(m, y);
  await takesHeld(m, z);
  assert.deepEqual(await m.reg.returnParty(x.uid), { result: 'ok' });
  await m.reg.leaveParty(x.uid);
  const w = view(m, z.uid);
  assert.deepEqual([w.leader, 'lobby' in w, 'call' in w], [y.uid, false, false], 'y leads, in no lobby: not pulled back into M');
  assert.deepEqual(await jp(m, z), { result: 'error', code: 'LOBBY_NOT_FOUND', opts: { message: `${y.uname} isn't in a lobby right now.` } });
  await leaves(m, M, y);
  assert.equal(heldOf(M, y.uid), null, 'y\'s seat there, dropped, is not kept');
});

test('the away kick with a clock that moves between reads: the last member, due as well, is still `inactive`, not `ended`', async () => {
  const clock = { t: Date.UTC(2026, 9, 8, 12, 0, 0) };
  const m = makeRegistry({ clock });
  const [a, b] = [player(), player()];
  await makeParty(m, a, b);
  m.advance(DEFAULT_AWAY_KICK_SEC * 1000 + 5000);
  const base = clock.t;
  let reads = 0;
  Object.defineProperty(clock, 't', { get() { reads++; return base + reads; }, configurable: true });
  await m.reg.sweep();
  Object.defineProperty(clock, 't', { value: base + reads + 1, writable: true, configurable: true });
  assert.ok(reads > 1);
  assert.deepEqual([m.reg.partyExitOf(a.uid).reason, m.reg.partyExitOf(b.uid).reason], ['inactive', 'inactive']);
});

test('join_party changes nothing before a refusal: the leader\'s VALIDATION keeps their Quickplay reservation, a member\'s LOBBY_NOT_FOUND keeps theirs', async () => {
  const m = makeRegistry();
  const [a, b, c] = [player(), player(), player()];
  await makeParty(m, a, b);
  const q = await m.reg.join(a);
  const L = lobbyOfTicket(m, q);
  await m.reg.heartbeat(L.id, { ...beat(L, 'PREGAME'), join_policy: 'friends' });
  assert.equal(m.reg.poll(q.queued.ticket, a.install).result, 'ok');
  assert.deepEqual(seatsOf(L, a.uid).map((s) => s.status), ['reserved']);
  assert.deepEqual(await jp(m, a), { result: 'error', code: 'VALIDATION', opts: { message: PARTY_LEADER } });
  assert.deepEqual(seatsOf(L, a.uid).map((s) => s.status), ['reserved'], 'the leader\'s reservation stays');
  assert.equal(view(m, b.uid).lobby.ref, L.ref);

  // A member with a reservation of their own in another lobby (a join just before they accepted), the leader in none.
  polled(m, c);
  const zHost = player();
  const Z = await takesSeat(m, zHost, { mode: 'create_private' });
  const r0 = await m.reg.join({ ...c, mode: 'join_user', inviter: { uid: zHost.uid, uname: zHost.uname }, invitedBy: [] });
  assert.equal(r0.result, 'ok', JSON.stringify(r0));
  const [d] = [player()];
  polled(m, d);
  assert.equal((await accept(m, c, d)).result, 'ok');
  assert.deepEqual(await jp(m, c), { result: 'error', code: 'LOBBY_NOT_FOUND', opts: { message: `${d.uname} isn't in a lobby right now.` } });
  assert.deepEqual(seatsOf(Z, c.uid).map((s) => s.status), ['reserved'], 'refused: c\'s reservation in Z stays');
});

test('join_party by a caller already seated or reserved in the party\'s lobby: that seat again, a fresh reservation, never a second', async () => {
  const m = makeRegistry();
  const [a, b, c] = [player(), player(), player()];
  await makeParty(m, a, b, c);
  const L = await takesSeat(m, a);
  const tb = await takesHeld(m, b);
  m.advance(5000);
  const r = await jp(m, b);
  assert.equal(r.result, 'ok', JSON.stringify(r));
  assert.equal(tokenOf(r.data, m.clock.t).seat, tb.seat, 'seated: the same seat');
  assert.deepEqual(seatsOf(L, b.uid).map((s) => [s.status, s.expiresAt]), [['reserved', m.clock.t + SEAT_RESERVATION_MS]]);
  m.reg.playerJoined(L.id, { user_id: b.uid, seat: tb.seat });
  assert.deepEqual(seatsOf(L, b.uid).map((s) => s.status), ['seated']);

  const r1 = await jp(m, c);
  assert.equal(r1.result, 'ok');
  const s1 = tokenOf(r1.data, m.clock.t).seat;
  m.advance(20 * 1000);
  const r2 = await jp(m, c);
  assert.equal(r2.result, 'ok');
  assert.equal(tokenOf(r2.data, m.clock.t).seat, s1, 'reserved: the same seat, renewed');
  assert.deepEqual(seatsOf(L, c.uid).map((s) => [s.status, s.expiresAt]), [['reserved', m.clock.t + SEAT_RESERVATION_MS]]);
  assert.equal(L.seats.size, 3);
});

test('a member who cannot be given a seat in the party\'s lobby (their reservation lapsed unused, bots took the room) leaves the party, `removed`', async () => {
  const m = makeRegistry();
  const [a, b, c] = [player(), player(), player()];
  await makeParty(m, a, b, c);
  const L = await takesSeat(m, a);
  await takesHeld(m, b);
  assert.equal((await jp(m, c)).result, 'ok', 'c takes the call: a 60 s reservation');
  await m.reg.heartbeat(L.id, { ...beat(L, 'INGAME', { bots: 2 }), admits_spectators: true });
  await later(m, SEAT_RESERVATION_MS + 1000, a, b, c);
  assert.equal(m.reg.parties.of(c.uid), null, 'no room for c: out of the party');
  assert.equal(m.reg.partyExitOf(c.uid).reason, 'removed');
  assert.deepEqual(view(m, b.uid).members.map((x) => x.user_id), [a.uid, b.uid]);
  assert.match(m.logger.lines.join('\n'), new RegExp(`${c.uid} left \\(no seat for them in lobby ${L.id}\\)`));
  assert.ok(m.reg.parties.of(a.uid), 'the rest stay a party');
});

test('an away mark that comes once a member is already away by silence does not restart the kick: it counts from the last word', async () => {
  const m = makeRegistry();
  m.view.server.party_away_kick_sec = 60;
  const [a, b] = [player(), player()];
  await makeParty(m, a, b);
  await later(m, 45 * 1000, a);
  assert.equal(view(m, a.uid).members[1].away, true, 'b: 45 s without a word');
  m.reg.markAway(b.uid);
  await later(m, 14 * 1000, a);
  assert.ok(m.reg.parties.of(b.uid), '59 s after b\'s last word');
  await later(m, 1000, a);
  assert.equal(m.reg.parties.of(b.uid), null, '60 s after the last word, not 60 s after the late mark');
  assert.equal(m.reg.partyExitOf(b.uid).reason, 'inactive');

  // A mark before the silence counts from the mark, as before.
  const [c, d] = [player(), player()];
  await makeParty(m, c, d);
  await later(m, 20 * 1000, c, d);
  m.reg.markAway(d.uid);
  await later(m, 59 * 1000, c);
  assert.ok(m.reg.parties.of(d.uid), '59 s after the mark');
  await later(m, 1000, c);
  assert.equal(m.reg.parties.of(d.uid), null);
});

test('return {ref}: a late resend naming the lobby the party has left does not take it out of the newer one', async () => {
  const m = makeRegistry();
  const [a, b] = [player(), player()];
  await makeParty(m, a, b);
  const L = await takesSeat(m, a);
  await takesHeld(m, b);
  assert.deepEqual(await m.reg.returnParty(a.uid, L.ref), { result: 'ok' });
  assert.equal('lobby' in view(m, b.uid), false);
  await leaves(m, L, a);
  await leaves(m, L, b);
  const M = await takesSeat(m, a, { mode: 'create_private' });
  assert.notEqual(M, L);
  assert.deepEqual(await m.reg.returnParty(a.uid, L.ref), { result: 'ok' }, 'the old lobby\'s ref, resent late');
  assert.equal(view(m, b.uid).lobby.ref, M.ref, 'still in the newer lobby');
  assert.ok(heldOf(M, b.uid), 'b\'s call there stands');
  assert.deepEqual(await m.reg.returnParty(b.uid, M.ref), { result: 'error', code: 'VALIDATION', opts: { message: NOT_LEADER } });
  assert.deepEqual(await m.reg.returnParty(a.uid), { result: 'ok' }, 'no ref: out of whatever lobby');
  assert.equal('lobby' in view(m, b.uid), false);
});
