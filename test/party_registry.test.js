'use strict';
// RJ 604 stage 1, parties in the lobby registry over a fake box (Wobble Planet specs/friends.md, 2.9): joining (the
// inviter's party, made with the inviter leading; {party: null} for an app without parties; PARTY_FULL; `joined`;
// another party's invite), the call (a held seat in slot order, once per lobby, only seatable with room, only on the
// lobby's protocol and while the app is online, not where the member is until join_party takes it, never a second seat
// for a member waiting there already), Quickplay's count, INVITE ONLY (a held seat is nobody there), join_party's
// outcomes and its lobby wait following the leader (every wait moved before anyone is seated, an admitted one too, and
// failed while the leader holds no seat), a member's own play, LEAVE, gone after a follow window, blocks and
// unfriending, the flags, holds(), the party hook, and join_user unchanged beside it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { verify } = require('../src/auth/tokens');
const {
  ADMITTED_HOLD_MS, SEAT_RESERVATION_MS, FOLLOW_WINDOW_MS, PARTIES_OFF, NOT_IN_PARTY, PARTY_LEADER,
} = require('../src/match/registry');
const { ONLINE_MS, MAX_MEMBERS } = require('../src/match/parties');
const hub = require('../src/social/hub');
const { createGuestCull } = require('../src/guests/cull');
const { JOIN_KEY, FP_B, makeRegistry, player, beat } = require('./match_fixture');

function tokenOf(data, nowMs) {
  const r = verify(data.join_token, { keyHex: JOIN_KEY, typ: 'j', env: 'dev', nowSec: Math.floor(nowMs / 1000) });
  assert.ok(r.ok, `join token does not verify: ${r.reason}`);
  return r.payload;
}

// A poll of GET /v1/me/social by p's app, party=1 unless said otherwise.
function polled(m, p, extra = {}) {
  m.reg.notePoll(p.uid, { wire: p.wire, fp: p.fp, party: true, uname: p.uname, guest: false, ...extra });
}

// p accepts <inviter>'s invite (a link unless said otherwise).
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

const seatOf = (lobby, uid) => [...lobby.seats].find(([, s]) => s.uid === uid) || null;
const slots = (m, uid) => m.reg.partyOf(uid).members.map((x) => [x.user_id, x.slot]);
// The lobby a queued join waits on: its target, or (quickplay) the one booting for it.
function lobbyOfTicket(m, q) {
  const t = m.reg.tickets.get(q.queued.ticket);
  if (t.target.type === 'lobby') return m.reg.lobbies.get(t.target.lobbyId);
  return [...m.reg.lobbies.values()].find((l) => l.state === 'BOOTING');
}

// The leader joins (quickplay, or `mode`); a lobby that boots for it reaches PREGAME; the leader's poll collects the
// seat and the game server reports them joined. Resolves the lobby.
async function leaderTakesSeat(m, leader, mode = 'quickplay') {
  let r = await m.reg.join({ ...leader, mode });
  if (r.result === 'queued') {
    const lobby = lobbyOfTicket(m, r);
    await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
    r = m.reg.poll(r.queued.ticket, leader.install);
  }
  assert.equal(r.result, 'ok', JSON.stringify(r));
  const tok = tokenOf(r.data, m.clock.t);
  m.reg.playerJoined(tok.lobby, { user_id: leader.uid, seat: tok.seat });
  return m.reg.lobbies.get(tok.lobby);
}
const leaderQuickplays = (m, leader) => leaderTakesSeat(m, leader);
const leaderHosts = (m, leader) => leaderTakesSeat(m, leader, 'create_private');

// A private lobby hosted by a new player, booted to PREGAME with the host seated; `policy` its heartbeat's join_policy.
async function privateLobby(m, policy) {
  const host = player({ mode: 'create_private' });
  const q = await m.reg.join(host);
  const lobby = lobbyOfTicket(m, q);
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), join_policy: policy });
  const r = m.reg.poll(q.queued.ticket, host.install);
  m.reg.playerJoined(lobby.id, { user_id: host.uid, seat: tokenOf(r.data, m.clock.t).seat });
  return { host, lobby };
}

test('the online window is the social hub\'s (spec 2.2\'s 40 s); a party is at most 4', () => {
  assert.equal(ONLINE_MS, hub.ONLINE_MS);
  assert.equal(MAX_MEMBERS, 4);
});

test('joinParty: {party: null} until the inviter\'s app polls with party=1; then the inviter\'s party, they lead in slot 1; a member\'s invite brings the next in under the same leader', async () => {
  const m = makeRegistry();
  const [a, b, c, d] = [player(), player(), player(), player()];
  assert.deepEqual(await accept(m, b, a), { result: 'ok', party: null, joined: false }, 'a never polled');
  polled(m, a, { party: false });
  assert.deepEqual(await accept(m, b, a), { result: 'ok', party: null, joined: false }, 'a poll without party=1: a build without parties');
  polled(m, a);
  const r = await accept(m, b, a);
  assert.equal(r.result, 'ok');
  assert.match(r.party, /^[0-9a-f]{16}$/);
  const v = m.reg.partyOf(b.uid);
  assert.deepEqual([v.id, v.leader, slots(m, b.uid)], [r.party, a.uid, [[a.uid, 1], [b.uid, 2]]]);
  assert.deepEqual(v.members[0], { user_id: a.uid, username: a.uname, slot: 1, guest: false, with_leader: false, other_version: false });
  assert.equal('lobby' in v || 'call' in v, false, 'no seat: no lobby, no call');
  assert.deepEqual(m.reg.partyOf(a.uid).members, v.members, 'every member sees the same party');

  assert.equal((await accept(m, c, b)).party, r.party, 'b, a member, brings c into a\'s party');
  assert.deepEqual(slots(m, c.uid), [[a.uid, 1], [b.uid, 2], [c.uid, 3]]);
  assert.deepEqual(await accept(m, c, a), { result: 'ok', party: r.party, joined: false }, 'joining a party you are in answers it again');
  assert.deepEqual(slots(m, a.uid), [[a.uid, 1], [b.uid, 2], [c.uid, 3]]);
  assert.deepEqual(m.reg.partyMates(c.uid), [a.uid, b.uid, c.uid]);
  assert.equal(m.reg.partyMates(d.uid), null);

  await m.reg.leaveParty(b.uid);
  assert.equal((await accept(m, d, a)).party, r.party);
  assert.deepEqual(slots(m, a.uid), [[a.uid, 1], [d.uid, 2], [c.uid, 3]], 'the lowest free slot; the others keep theirs');

  m.advance(FOLLOW_WINDOW_MS);
  const e = player();
  const f = player();
  polled(m, f);
  m.advance(FOLLOW_WINDOW_MS);
  assert.deepEqual(await accept(m, e, f), { result: 'ok', party: null, joined: false }, 'a party=1 poll counts for a follow window');
});

test('joinParty: PARTY_FULL at 4, by a member\'s invite too; `joined` says whether this call put them in; a refused join leaves the old party alone; partyMates() is what the route reads its blocks against', async () => {
  const m = makeRegistry();
  const [a, b, c, d, e] = [player(), player(), player(), player(), player()];
  await makeParty(m, a, b, c);
  await makeParty(m, e);
  polled(m, d);
  const r = await accept(m, d, e);
  assert.deepEqual([r.result, r.joined], ['ok', true]);
  assert.deepEqual(m.reg.partyMates(a.uid), [a.uid, b.uid, c.uid], 'the members a join through a\'s invite is read against');
  assert.deepEqual(m.reg.partyMates(b.uid), [a.uid, b.uid, c.uid], 'through a member\'s invite: the same party');

  assert.equal((await accept(m, d, a)).joined, true);
  assert.equal(m.reg.parties.of(e.uid), null, 'e\'s party had only e left: it ended');
  assert.equal(m.reg.parties.of(a.uid).members.size, MAX_MEMBERS);
  assert.deepEqual(await accept(m, e, a), { result: 'error', code: 'PARTY_FULL', opts: {} });
  assert.deepEqual(await accept(m, e, b), { result: 'error', code: 'PARTY_FULL', opts: {} }, 'by a member\'s invite too');
  await makeParty(m, e, player());
  const was = m.reg.parties.of(e.uid);
  assert.equal((await accept(m, e, c)).code, 'PARTY_FULL');
  assert.equal(m.reg.parties.of(e.uid), was, 'refused: e still leads its own party');
});

test('another party\'s invite leaves the old party first: a member just leaves it; a leader\'s ends for everyone', async () => {
  const m = makeRegistry();
  const [a, b, c, x, y] = [player(), player(), player(), player(), player()];
  await makeParty(m, a, b, c);
  await makeParty(m, x);
  assert.equal((await accept(m, c, x)).result, 'ok');
  assert.deepEqual(slots(m, a.uid), [[a.uid, 1], [b.uid, 2]]);
  assert.deepEqual(slots(m, x.uid), [[x.uid, 1], [c.uid, 2]]);
  polled(m, y);
  assert.equal((await accept(m, a, y)).result, 'ok', 'a leader accepts another party\'s invite');
  assert.equal(m.reg.partyOf(b.uid), null, 'a\'s party ended');
  assert.deepEqual(slots(m, a.uid), [[y.uid, 1], [a.uid, 2]]);
});

test('the call: the leader quickplays; an online member on the protocol gets a seat held 15 s, which is not where they are; join_party takes it as a 60 s reservation', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const q = await m.reg.join(lead);
  assert.equal(q.result, 'queued');
  assert.equal(m.host.started.length, 1, 'one lobby spawned for the two of them');
  const lobby = [...m.reg.lobbies.values()][0];
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  const [heldSeat, held] = seatOf(lobby, mem.uid);
  assert.deepEqual([held.status, held.call, held.expiresAt], ['reserved', m.reg.parties.of(lead.uid).id, m.clock.t + ADMITTED_HOLD_MS]);
  assert.equal(m.reg.presenceOf(lead.uid), 'lobby');
  assert.equal(m.reg.presenceOf(mem.uid), null, 'a held seat is not where the member is');
  assert.equal(m.reg.lobbyOf(mem.uid), null);
  assert.deepEqual([m.reg.lobbyOf(lead.uid).members, m.reg.lobbyOf(lead.uid).players], [[lead.uid], 2], 'it takes room, not presence');
  assert.equal(m.reg.holds(mem.uid), true);

  const v = m.reg.partyOf(mem.uid);
  assert.deepEqual(v.call, { ref: lobby.ref, expiresAt: m.clock.t + ADMITTED_HOLD_MS });
  assert.deepEqual(v.lobby, { ref: lobby.ref, kind: 'quickplay', state: 'lobby', players: 2, bots: 0, max: 4, access: 'friends' });
  assert.equal(m.reg.partyOf(lead.uid).call, undefined, 'the call is the member\'s own');
  assert.deepEqual(v.members.map((x) => x.with_leader), [true, false], 'the leader holds a seat in their own lobby; the member not yet');

  m.advance(5000);
  const r = await m.reg.join({ ...mem, mode: 'join_party' });
  assert.equal(r.result, 'ok', JSON.stringify(r));
  const tok = tokenOf(r.data, m.clock.t);
  assert.deepEqual([tok.lobby, tok.seat, tok.uid, tok.host], [lobby.id, heldSeat, mem.uid, false]);
  assert.deepEqual([held.call, held.expiresAt], [undefined, m.clock.t + SEAT_RESERVATION_MS], 'the held seat, now a 60 s reservation');
  assert.equal(m.reg.presenceOf(mem.uid), 'lobby');
  assert.deepEqual(m.reg.partyOf(mem.uid).members.map((x) => x.with_leader), [true, true]);
  assert.equal(m.reg.partyOf(mem.uid).call, undefined);
  assert.match(m.logger.lines.join('\n'), /\[party\] [0-9a-f]{16}: \d+ called to lobby/);
});

test('once per lobby: a lapsed call is not made again there; join_party then takes a seat while there is room; the leader\'s next lobby calls again', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await leaderQuickplays(m, lead);
  assert.ok(seatOf(lobby, mem.uid), 'called');
  m.advance(ADMITTED_HOLD_MS);
  polled(m, mem);
  polled(m, lead);
  await m.reg.sweep();
  assert.equal(seatOf(lobby, mem.uid), null, 'the call lapsed');
  assert.equal(m.reg.partyOf(mem.uid).call, undefined);
  await m.reg.sweep();
  assert.equal(seatOf(lobby, mem.uid), null, 'and is not made again for this lobby');

  const r = await m.reg.join({ ...mem, mode: 'join_party' });
  assert.equal(r.result, 'ok', 'the strip\'s JOIN');
  assert.equal(tokenOf(r.data, m.clock.t).lobby, lobby.id);
  assert.equal(seatOf(lobby, mem.uid)[1].call, undefined);

  // The member leaves that lobby; no call again there. The leader moves on (HOST): the new lobby calls them.
  await m.reg.playerLeft(lobby.id, { user_id: mem.uid, seat: seatOf(lobby, mem.uid)[0] });
  assert.equal(seatOf(lobby, mem.uid), null);
  const lobby2 = await leaderHosts(m, lead);
  assert.notEqual(lobby2, lobby);
  assert.ok(seatOf(lobby2, mem.uid)[1].call, 'called to the new lobby');
});

test('calls go in slot order while the lobby is seatable with room: none while booting; a full lobby calls as seats open', async () => {
  const m = makeRegistry();
  const [lead, m1, m2, m3] = [player({ mode: 'create_private' }), player(), player(), player()];
  await makeParty(m, lead, m1, m2, m3);
  const q = await m.reg.join(lead);
  const lobby = lobbyOfTicket(m, q);
  assert.equal(lobby.seats.size, 0, 'booting: the leader holds no seat yet, nobody is called');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { bots: 2 }));
  const called = () => [m1, m2, m3].filter((x) => seatOf(lobby, x.uid)).map((x) => x.uid);
  assert.deepEqual(called(), [m1.uid], 'room for one: slot 2 first');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME', { bots: 1 }));
  assert.deepEqual(called(), [m1.uid, m2.uid], 'a seat opens: slot 3');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'INGAME', { bots: 0 }));
  assert.deepEqual(called(), [m1.uid, m2.uid], 'mid-match on a server that admits no spectators: not seatable');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'INGAME', { bots: 0, admits: true }));
  assert.deepEqual(called(), [m1.uid, m2.uid, m3.uid], 'one that admits spectators is');
  assert.equal(m.reg.partyOf(m3.uid).lobby.state, 'match');
});

test('a member is never called on another protocol (their entry says other_version), nor while their app is away; an away member is called once back', async () => {
  const m = makeRegistry();
  const [lead, same, other, away] = [player(), player(), player({ fp: FP_B }), player()];
  await makeParty(m, lead, same, other, away);
  m.advance(ONLINE_MS);
  for (const x of [lead, same, other]) polled(m, x);
  const lobby = await leaderQuickplays(m, lead);
  assert.ok(seatOf(lobby, same.uid));
  assert.equal(seatOf(lobby, other.uid), null, 'another protocol: never called');
  assert.equal(seatOf(lobby, away.uid), null, 'away: not called yet');
  assert.deepEqual(m.reg.partyOf(lead.uid).members.map((x) => [x.user_id, x.other_version]),
    [[lead.uid, false], [same.uid, false], [other.uid, true], [away.uid, false]]);
  assert.equal(m.reg.parties.of(other.uid).id, m.reg.parties.of(lead.uid).id, 'they stay in the party');

  polled(m, away);
  await m.reg.sweep();
  assert.ok(seatOf(lobby, away.uid)[1].call, 'back: called while the lobby has room');
  polled(m, other, { fp: lead.fp });
  assert.equal(m.reg.partyOf(lead.uid).members[2].other_version, false, 'their latest poll is the leader\'s protocol');
  await m.reg.sweep();
  assert.ok(seatOf(lobby, other.uid)[1].call, 'on the lobby\'s protocol now: called');
});

test('Quickplay counts the members online on the leader\'s protocol: only a lobby with room for all of them, else a spawn for that many', async () => {
  const m = makeRegistry();
  const strangers = [player(), player()];
  const q0 = await m.reg.join(strangers[0]);
  const x = lobbyOfTicket(m, q0);
  await m.reg.heartbeat(x.id, beat(x, 'PREGAME'));
  assert.equal((await m.reg.join(strangers[1])).result, 'ok', 'lobby x: 2 of 4');

  const [lead, m1, m2, off] = [player(), player(), player({ fp: FP_B }), player()];
  await makeParty(m, lead, m1, m2, off);
  m.advance(ONLINE_MS);
  for (const p of [lead, m1, m2]) polled(m, p);
  // lead + m1 (m2 on another protocol, `off` away) need 2 seats: x has them.
  const r = await m.reg.join(lead);
  assert.equal(r.result, 'ok');
  assert.equal(tokenOf(r.data, m.clock.t).lobby, x.id);
  assert.ok(seatOf(x, m1.uid)[1].call, 'm1 called beside them');
  assert.equal(x.seats.size, 4);

  // Everyone online on the protocol: 4 seats. x is full: a spawn for all of them.
  for (const p of [m2, off]) polled(m, p, { fp: lead.fp });
  polled(m, m1);
  const before = m.host.started.length;
  const q = await m.reg.join(lead);
  assert.equal(q.result, 'queued');
  assert.equal(m.host.started.length, before + 1, 'one lobby, for four');
  assert.equal(seatOf(x, m1.uid), null, 'the call in the lobby the leader left goes at the next drain');
});

test('INVITE ONLY: a lobby the leader is in never refuses a member, called or by join_party', async () => {
  const m = makeRegistry();
  const { host, lobby } = await privateLobby(m, 'invite_only');
  const [lead, m1, m2] = [player(), player(), player()];
  await makeParty(m, lead, m1, m2);
  const r = await m.reg.join({ ...lead, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname, friend: true }, invitedBy: [host.uid] });
  assert.equal(r.result, 'ok', 'the leader was invited');
  assert.ok(seatOf(lobby, m1.uid)[1].call, 'm1 called');
  assert.ok(seatOf(lobby, m2.uid)[1].call, 'm2 called');
  for (const x of [m1, m2]) {
    const j = await m.reg.join({ ...x, mode: 'join_party' });
    assert.equal(j.result, 'ok', JSON.stringify(j));
  }
  // A fourth member, no room to call them: join_party's lobby wait, seated when a seat opens, never refused.
  const m3 = player();
  polled(m, m3);
  assert.equal((await accept(m, m3, lead)).result, 'ok');
  assert.equal(seatOf(lobby, m3.uid), null, 'full (4 with the host): not called');
  assert.equal((await m.reg.join({ ...m3, mode: 'join_party' })).result, 'queued', 'the lobby wait');
  await m.reg.playerLeft(lobby.id, { user_id: host.uid, seat: seatOf(lobby, host.uid)[0] });
  assert.equal(seatOf(lobby, m3.uid)[1].status, 'reserved', 'seated when a seat opens, never refused for the policy');
});

test('join_party: VALIDATION outside a party, for its leader and while parties are off; LOBBY_NOT_FOUND naming the leader; LOBBY_WRONG_VERSION', async () => {
  const m = makeRegistry();
  const [lead, mem, loner] = [player({ uname: 'Nova' }), player(), player()];
  const jp = (p, extra = {}) => m.reg.join({ ...p, mode: 'join_party', ...extra });
  assert.deepEqual(await jp(loner), { result: 'error', code: 'VALIDATION', opts: { message: NOT_IN_PARTY } });
  await makeParty(m, lead, mem);
  assert.deepEqual(await jp(lead), { result: 'error', code: 'VALIDATION', opts: { message: PARTY_LEADER } });
  assert.deepEqual(await jp(mem), { result: 'error', code: 'LOBBY_NOT_FOUND', opts: { message: "Nova isn't in a lobby right now." } });
  m.view.flags.parties = false;
  assert.deepEqual(await jp(mem), { result: 'error', code: 'VALIDATION', opts: { message: PARTIES_OFF } });
  m.view.flags.parties = true;
  m.view.flags.friends = false;
  assert.equal((await jp(mem)).opts.message, PARTIES_OFF, 'parties need friends (the long-poll)');
  m.view.flags.friends = true;

  const lobby = await leaderQuickplays(m, lead);
  assert.ok(seatOf(lobby, mem.uid)[1].call);
  assert.deepEqual(await jp(mem, { fp: FP_B }), { result: 'error', code: 'LOBBY_WRONG_VERSION', opts: {} });
  assert.equal(seatOf(lobby, mem.uid), null, 'a join from another protocol gave up the held seat, as any join does');
  const r = await jp(mem);
  assert.equal(r.result, 'ok', 'from the leader\'s protocol: a seat while there is room');
  assert.equal(tokenOf(r.data, m.clock.t).lobby, lobby.id);
});

test('join_party\'s lobby wait: a follow window long, never refused, it follows the leader to their next lobby and is seated there in slot order', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await leaderQuickplays(m, lead);
  m.advance(ADMITTED_HOLD_MS);
  polled(m, lead);
  polled(m, mem);
  await m.reg.sweep();
  await m.reg.heartbeat(lobby.id, beat(lobby, 'INGAME'));
  const q = await m.reg.join({ ...mem, mode: 'join_party' });
  assert.equal(q.result, 'queued', JSON.stringify(q));
  assert.deepEqual([q.queued.kind, q.queued.expires_in_sec], ['lobby', FOLLOW_WINDOW_MS / 1000]);
  const t = m.reg.tickets.get(q.queued.ticket);
  assert.equal(t.party, m.reg.parties.of(lead.uid).id);

  // The leader moves to a new lobby: the wait follows and is seated there.
  const lobby2 = await leaderQuickplays(m, lead);
  assert.equal(t.target.lobbyId, lobby2.id);
  const p = m.reg.poll(q.queued.ticket, mem.install);
  assert.equal(p.result, 'ok', JSON.stringify(p));
  assert.equal(tokenOf(p.data, m.clock.t).lobby, lobby2.id);
});

// <host> hosts a private lobby that reaches PREGAME with <bots> bots, the host seated in it. Resolves the lobby.
async function hostsWithBots(m, host, bots) {
  const q = await m.reg.join({ ...host, mode: 'create_private' });
  const lobby = lobbyOfTicket(m, q);
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME', { bots }), join_policy: 'friends' });
  const r = m.reg.poll(q.queued.ticket, host.install);
  assert.equal(r.result, 'ok', JSON.stringify(r));
  await m.reg.playerJoined(lobby.id, { user_id: host.uid, seat: tokenOf(r.data, m.clock.t).seat });
  return lobby;
}
const seatsOf = (lobby, uid) => [...lobby.seats.values()].filter((s) => s.uid === uid);

test('the leader moves into a lobby with no room for the party: every join_party wait follows first, so none is seated in the lobby the leader left; seats then go in slot order', async () => {
  const m = makeRegistry();
  const [lead, m2, m3, f] = [player(), player(), player(), player()];
  await makeParty(m, lead, m2, m3);
  const a = await hostsWithBots(m, lead, 3);
  assert.equal(seatOf(a, m2.uid), null, 'a is full: nobody called');
  const q3 = await m.reg.join({ ...m3, mode: 'join_party' });
  assert.equal(q3.result, 'queued', JSON.stringify(q3));
  const t3 = m.reg.tickets.get(q3.queued.ticket);
  assert.equal(t3.target.lobbyId, a.id);

  // f's lobby b has room for the leader alone; the leader follows f there.
  const b = await hostsWithBots(m, f, 2);
  const r = await m.reg.join({ ...lead, mode: 'join_user', inviter: { uid: f.uid, uname: f.uname, friend: true }, invitedBy: [] });
  assert.equal(r.result, 'ok', JSON.stringify(r));
  assert.equal(t3.target.lobbyId, b.id, 'm3\'s wait moved to b, though m2 (slot 2) could not be called there');
  assert.equal(seatOf(b, m2.uid), null);

  await m.reg.playerLeft(a.id, { user_id: lead.uid, seat: seatOf(a, lead.uid)[0] });
  assert.equal(seatOf(a, m3.uid), null, 'a seat opens in a: m3 is not seated where the leader was');
  assert.equal(m.reg.poll(q3.queued.ticket, m3.install).result, 'queued');

  await m.reg.heartbeat(b.id, beat(b, 'PREGAME', { bots: 1 }));
  assert.ok(seatOf(b, m2.uid)[1].call, 'one seat opens in b: slot 2 first, called');
  assert.equal(t3.admitted, null, 'slot 3 waits');
  await m.reg.heartbeat(b.id, beat(b, 'PREGAME', { bots: 0 }));
  const p = m.reg.poll(q3.queued.ticket, m3.install);
  assert.equal(p.result, 'ok', JSON.stringify(p));
  assert.equal(tokenOf(p.data, m.clock.t).lobby, b.id);
});

test('an admitted join_party seat not yet collected moves with the leader too: its seat in the old lobby goes back', async () => {
  const m = makeRegistry();
  const [lead, m2, m3, f] = [player(), player(), player(), player()];
  await makeParty(m, lead, m2, m3);
  const a = await hostsWithBots(m, lead, 3);
  const q3 = await m.reg.join({ ...m3, mode: 'join_party' });
  const t3 = m.reg.tickets.get(q3.queued.ticket);
  m.advance(ONLINE_MS);
  polled(m, lead);
  polled(m, m3);
  await m.reg.heartbeat(a.id, beat(a, 'PREGAME', { bots: 2 }));
  assert.equal(t3.admitted.lobbyId, a.id, 'a seat opened: m3 admitted (m2, away, not called)');
  assert.equal(seatOf(a, m3.uid)[1].status, 'reserved');

  const b = await hostsWithBots(m, f, 2);
  const r = await m.reg.join({ ...lead, mode: 'join_user', inviter: { uid: f.uid, uname: f.uname, friend: true }, invitedBy: [] });
  assert.equal(r.result, 'ok', JSON.stringify(r));
  assert.equal(seatOf(a, m3.uid), null, 'the uncollected seat in a went back');
  assert.deepEqual([t3.admitted, t3.target.lobbyId], [null, b.id], 'the wait follows the leader to b');
  assert.deepEqual(seatsOf(b, m3.uid), [], 'b has no room: m3 waits, holding no seat anywhere');
  assert.equal(m.reg.poll(q3.queued.ticket, m3.install).result, 'queued');
});

test('a join_party wait while the leader holds no seat at all fails LOBBY_NOT_FOUND naming the leader (gap-fill), admitted or waiting, rather than seating them where the leader was', async () => {
  const m = makeRegistry();
  const [lead, m2, m3] = [player({ uname: 'Nova' }), player(), player()];
  await makeParty(m, lead, m2, m3);
  const a = await hostsWithBots(m, lead, 3);
  const q2 = await m.reg.join({ ...m2, mode: 'join_party' });
  const q3 = await m.reg.join({ ...m3, mode: 'join_party' });
  await m.reg.heartbeat(a.id, beat(a, 'PREGAME', { bots: 2 }));
  assert.equal(m.reg.tickets.get(q2.queued.ticket).admitted.lobbyId, a.id, 'slot 2 admitted, not yet collected');
  assert.equal(m.reg.tickets.get(q3.queued.ticket).admitted, null, 'slot 3 waits');

  await m.reg.playerLeft(a.id, { user_id: lead.uid, seat: seatOf(a, lead.uid)[0] });
  assert.deepEqual([seatOf(a, m2.uid), seatOf(a, m3.uid)], [null, null], 'neither is seated where the leader was');
  for (const [q, x] of [[q2, m2], [q3, m3]]) {
    assert.deepEqual(m.reg.poll(q.queued.ticket, x.install),
      { result: 'error', code: 'LOBBY_NOT_FOUND', opts: { message: "Nova isn't in a lobby right now." } });
  }
  assert.equal(m.reg.parties.of(m3.uid).leader, lead.uid, 'both still in the party');
});

test('one member, one seat: a member waiting on their leader\'s full lobby by join_user is not called there as well when seats open', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const a = await hostsWithBots(m, lead, 3);
  const q = await m.reg.join({ ...mem, mode: 'join_user', inviter: { uid: lead.uid, uname: lead.uname, friend: true }, invitedBy: [] });
  assert.equal(q.result, 'queued', 'the FRIENDS tab\'s JOIN on a full lobby: a plain lobby wait');
  await m.reg.heartbeat(a.id, beat(a, 'PREGAME', { bots: 1 }));
  const mine = seatsOf(a, mem.uid);
  assert.equal(mine.length, 1, `one seat, not two: ${JSON.stringify(mine)}`);
  assert.equal(mine[0].call, undefined, 'the lobby wait\'s, not a call');
  assert.equal(m.reg.poll(q.queued.ticket, mem.install).result, 'ok');
  assert.equal(m.reg.partyOf(mem.uid).call, undefined);
});

test('INVITE ONLY: a call\'s held seat is not someone there -- a member whose invite a joiner holds counts once they take their seat', async () => {
  const m = makeRegistry();
  const { host, lobby } = await privateLobby(m, 'invite_only');
  const [lead, mem, j] = [player(), player(), player()];
  await makeParty(m, lead, mem);
  assert.equal((await m.reg.join({ ...lead, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname, friend: true }, invitedBy: [host.uid] })).result, 'ok');
  assert.ok(seatOf(lobby, mem.uid)[1].call, 'mem called: a held seat');
  const byMem = { ...j, mode: 'join_user', inviter: { uid: host.uid, uname: host.uname, friend: true }, invitedBy: [mem.uid] };
  assert.deepEqual(await m.reg.join(byMem), { result: 'error', code: 'LOBBY_INVITE_ONLY', opts: {} }, 'mem is not there yet');
  assert.equal((await m.reg.join({ ...mem, mode: 'join_party' })).result, 'ok');
  assert.equal((await m.reg.join(byMem)).result, 'ok', 'mem holds their seat now: their invite admits j');
});

test('a member\'s own play drops their call and keeps them in the party; the leader\'s next lobby calls them', async () => {
  const m = makeRegistry();
  const [lead, mem] = [player(), player()];
  await makeParty(m, lead, mem);
  const lobby = await leaderQuickplays(m, lead);
  assert.ok(seatOf(lobby, mem.uid));
  const own = await m.reg.join({ ...mem, mode: 'create_private' });
  assert.equal(own.result, 'queued');
  assert.equal(seatOf(lobby, mem.uid), null, 'the held seat went with their own join');
  assert.equal(m.reg.parties.of(mem.uid).leader, lead.uid, 'still in the party');
  assert.equal(m.reg.partyOf(mem.uid).call, undefined);
  const lobby2 = await leaderHosts(m, lead);
  assert.notEqual(lobby2, lobby);
  assert.ok(seatOf(lobby2, mem.uid)[1].call);
});

test('LEAVE: a member\'s call and lobby wait go; a party left with one ends; the leader leaving ends it for everyone, who stay where they are', async () => {
  const m = makeRegistry();
  const [lead, m1, m2, m3] = [player(), player(), player(), player()];
  const party = await makeParty(m, lead, m1, m2, m3);
  const lobby = await leaderQuickplays(m, lead);
  assert.equal((await m.reg.join({ ...m1, mode: 'join_party' })).result, 'ok');
  assert.ok(seatOf(lobby, m2.uid) && seatOf(lobby, m3.uid));
  assert.equal(await m.reg.leaveParty(m2.uid), true);
  assert.equal(seatOf(lobby, m2.uid), null, 'm2\'s call went');
  assert.deepEqual(slots(m, lead.uid), [[lead.uid, 1], [m1.uid, 2], [m3.uid, 4]]);
  assert.equal(await m.reg.leaveParty(m2.uid), false, 'not in a party: nothing');

  assert.equal(await m.reg.leaveParty(lead.uid), true);
  assert.equal(m.reg.parties.size, 0, 'the leader left: the party ended');
  assert.equal(seatOf(lobby, m3.uid), null, 'm3\'s call went');
  assert.equal(seatOf(lobby, m1.uid)[1].status, 'reserved', 'm1, already in the lobby, stays');
  assert.equal(m.reg.partyOf(m1.uid), null);
  assert.match(m.logger.lines.join('\n'), new RegExp(`\\[party\\] ${party.id} ended: its leader ${lead.uid} left \\(LEAVE\\)`));

  const [a, b] = [player(), player()];
  await makeParty(m, a, b);
  await m.reg.leaveParty(b.uid);
  assert.equal(m.reg.partyOf(a.uid), null, 'only its leader left: it ended');
});

test('LEAVE drops join_party\'s lobby wait; a lobby wait another member holds outlives the party', async () => {
  const m = makeRegistry();
  const [lead, m1, m2] = [player(), player(), player()];
  await makeParty(m, lead, m1, m2);
  const lobby = await leaderQuickplays(m, lead);
  m.advance(ADMITTED_HOLD_MS);
  for (const p of [lead, m1, m2]) polled(m, p);
  await m.reg.sweep();
  await m.reg.heartbeat(lobby.id, beat(lobby, 'INGAME'));
  const q1 = await m.reg.join({ ...m1, mode: 'join_party' });
  const q2 = await m.reg.join({ ...m2, mode: 'join_party' });
  assert.deepEqual([q1.result, q2.result], ['queued', 'queued']);
  await m.reg.leaveParty(m1.uid);
  assert.equal(m.reg.poll(q1.queued.ticket, m1.install), null, 'gone: QUEUE_TICKET_INVALID at the route');
  await m.reg.leaveParty(lead.uid);
  assert.equal(m.reg.poll(q2.queued.ticket, m2.install).result, 'queued', 'a plain lobby wait now');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.equal(m.reg.poll(q2.queued.ticket, m2.install).result, 'ok');
});

test('gone: a member unseen for a follow window leaves; a poll, a party call or a seat keeps them; an unseen leader ends the party', async () => {
  const m = makeRegistry({ followWindowMs: 100 * 1000 });
  const [lead, polls, calls, sits] = [player(), player(), player(), player()];
  await makeParty(m, lead, polls, calls, sits);
  m.advance(10 * 1000);
  const lobby = await leaderQuickplays(m, lead);
  assert.equal((await m.reg.join({ ...sits, mode: 'join_party' })).result, 'ok');
  m.reg.playerJoined(lobby.id, { user_id: sits.uid, seat: seatOf(lobby, sits.uid)[0] });
  for (let i = 0; i < 9; i++) {
    m.advance(10 * 1000);
    polled(m, polls, { party: false });
    await m.reg.join({ ...calls, mode: 'join_party' });
    await m.reg.sweep();
  }
  m.advance(1000);
  await m.reg.sweep();
  assert.deepEqual(m.reg.partyOf(lead.uid).members.map((x) => x.user_id).sort((a, b) => a - b),
    [lead.uid, polls.uid, calls.uid, sits.uid].sort((a, b) => a - b), 'the leader sits; polls polled; calls called');
  await m.reg.playerLeft(lobby.id, { user_id: lead.uid, seat: seatOf(lobby, lead.uid)[0] });
  m.advance(100 * 1000);
  polled(m, polls);
  await m.reg.sweep();
  assert.equal(m.reg.partyOf(polls.uid), null, 'the leader, unseen for the window, left: the party ended');
  assert.match(m.logger.lines.join('\n'), /left \(not seen for 100 s\)/);
});

test('blocks: the blocker leaves, unless they lead, then the blocked one goes; unfriending takes out a member who came by that friend\'s in-app invite, not a link\'s', async () => {
  const m = makeRegistry();
  const [lead, m1, m2, m3] = [player(), player(), player(), player()];
  await makeParty(m, lead, m1);
  polled(m, m2);
  polled(m, m3);
  assert.equal((await accept(m, m2, m1, { via: 'friend' })).result, 'ok', 'm2 by m1\'s in-app invite');
  assert.equal((await accept(m, m3, lead, { via: 'friend' })).result, 'ok', 'm3 by the leader\'s');
  assert.deepEqual(m.reg.parties.member(m2.uid).via, 'friend');

  assert.equal(await m.reg.partyBlock(m1.uid, 4040), false, 'not a member: nothing');
  assert.equal(await m.reg.partyUnfriend(lead.uid, m1.uid), 0, 'm1 came by the leader\'s link: stays');
  assert.equal(await m.reg.partyUnfriend(m2.uid, m1.uid), 1, 'm2 came by m1\'s in-app invite');
  assert.equal(m.reg.partyOf(m2.uid), null);

  assert.equal(await m.reg.partyBlock(m3.uid, m1.uid), true);
  assert.equal(m.reg.partyOf(m3.uid), null, 'm3 blocked m1: the blocker leaves');
  assert.ok(m.reg.partyOf(m1.uid));
  assert.equal(await m.reg.partyBlock(lead.uid, m1.uid), true);
  assert.equal(m.reg.partyOf(lead.uid), null, 'the leader blocked m1: m1 goes, and a party of one ends');
});

test('flags.parties off: no Quickplay count, no calls, joinParty {party: null}, until the next sweep ends the party', async () => {
  const m = makeRegistry();
  const stranger = player();
  const q0 = await m.reg.join(stranger);
  const x = lobbyOfTicket(m, q0);
  await m.reg.heartbeat(x.id, beat(x, 'PREGAME', { bots: 2 }));
  const [lead, mem, other] = [player(), player(), player()];
  await makeParty(m, lead, mem);
  m.view.flags.parties = false;
  polled(m, other);
  assert.deepEqual(await accept(m, other, lead), { result: 'ok', party: null, joined: false });
  const r = await m.reg.join(lead);
  assert.equal(r.result, 'ok', 'one seat is enough: the member is not counted');
  assert.equal(tokenOf(r.data, m.clock.t).lobby, x.id);
  assert.equal(seatOf(x, mem.uid), null, 'and not called');
  assert.equal(m.reg.parties.size, 1, 'the party lasts until the sweep');
  m.view.flags.parties = true;
  await m.reg.sweep();
  assert.equal(seatOf(x, mem.uid), null, 'x is full now');
});

test('flags off: the sweep ends every party and its calls, logging once', async () => {
  for (const flag of ['parties', 'friends']) {
    const m = makeRegistry();
    const [lead, mem] = [player(), player()];
    await makeParty(m, lead, mem);
    const lobby = await leaderQuickplays(m, lead);
    assert.ok(seatOf(lobby, mem.uid));
    m.view.flags[flag] = false;
    assert.ok(m.reg.partyOf(mem.uid), 'until the sweep');
    await m.reg.sweep();
    await m.reg.sweep();
    assert.deepEqual([m.reg.parties.size, m.reg.partyOf(mem.uid), seatOf(lobby, mem.uid)], [0, null, null], flag);
    assert.equal(m.logger.lines.filter((l) => /parties are off \(flags.parties or flags.friends\): ending 1/.test(l)).length, 1, flag);
    assert.equal(m.reg.holds(mem.uid), false);
  }
});

test('onParty hears every member when their view changes (a join, a call made, a call lapsing, a leave), nothing when it does not; a listener that throws does not stop the rest', async () => {
  const lines = [];
  const m = makeRegistry({ logger: { info() {}, warn() {}, error: (s) => lines.push(s) } });
  m.reg.onParty(() => { throw new Error('boom'); });
  const calls = [];
  m.reg.onParty((uids) => calls.push([...uids].sort((a, b) => a - b)));
  const [lead, mem] = [player(), player()];
  const sorted = (...p) => p.map((y) => y.uid).sort((a, b) => a - b);
  polled(m, lead);
  assert.deepEqual(calls, [], 'a poll of someone in no party');
  polled(m, mem);
  await accept(m, mem, lead);
  assert.deepEqual(calls, [sorted(lead, mem)]);
  assert.match(lines.join('\n'), /a party listener failed: boom/);
  polled(m, mem);
  await m.reg.sweep();
  assert.equal(calls.length, 1, 'nothing changed');
  const lobby = await leaderQuickplays(m, lead);
  assert.deepEqual(calls.slice(1), [sorted(lead, mem)], 'the call made');
  m.advance(ADMITTED_HOLD_MS);
  polled(m, lead);
  polled(m, mem);
  await m.reg.sweep();
  assert.deepEqual(calls.slice(2), [sorted(lead, mem)], 'the call lapsed');
  polled(m, mem, { uname: 'renamed' });
  assert.deepEqual(calls.slice(3), [sorted(lead, mem)], 'a name (a guest\'s upgrade) moves the view');
  assert.equal(m.reg.partyOf(lead.uid).members[1].username, 'renamed');
  polled(m, mem, { fp: FP_B });
  assert.deepEqual(calls.slice(4), [sorted(lead, mem)], 'other_version');
  await m.reg.leaveParty(mem.uid);
  assert.deepEqual(calls.slice(5), [sorted(lead, mem)], 'a leave (and the party\'s end) is heard by those who left too');
  assert.ok(lobby);
});

test('holds: a party member holds (the guest cull passes them by); join_user is untouched: on a party leader with no seat it is a follow, and makes no party', async () => {
  const m = makeRegistry();
  const [lead, mem, friend] = [player(), player(), player()];
  assert.equal(m.reg.holds(mem.uid), false);
  await makeParty(m, lead, mem);
  assert.deepEqual([m.reg.holds(lead.uid), m.reg.holds(mem.uid)], [true, true]);
  const f = await m.reg.join({ ...friend, mode: 'join_user', inviter: { uid: lead.uid, uname: lead.uname, friend: true } });
  assert.deepEqual([f.result, f.queued.kind], ['queued', 'follow']);
  assert.equal(m.reg.partyOf(friend.uid), null);

  // The leader takes a seat: the follower is seated beside them, as ever; the member is called.
  const lobby = await leaderQuickplays(m, lead);
  assert.equal(m.reg.poll(f.queued.ticket, friend.install).result, 'ok');
  assert.ok(seatOf(lobby, mem.uid)[1].call);

  // A member holding only a call's seat is not in a lobby: a JOIN on them is a follow, not a seat there.
  const g = await m.reg.join({ ...player(), mode: 'join_user', inviter: { uid: mem.uid, uname: mem.uname, friend: true } });
  assert.deepEqual([g.result, g.queued.kind], ['queued', 'follow']);
});

test('the guest cull passes a guest in a party by (holds()), and culls them once they have left', async () => {
  const m = makeRegistry();
  const [lead, guest] = [player(), player()];
  polled(m, lead);
  assert.equal((await accept(m, { ...guest }, lead, { guest: true })).result, 'ok');
  const deleted = [];
  const store = { findIdleGuests: async () => [guest.uid], deleteUser: async (uid) => deleted.push(uid) > 0 };
  const cull = createGuestCull({ config: () => ({ server: { guest_cull_days: 30 } }), match: m.reg, store, logger: m.logger });
  assert.deepEqual(await cull.sweep(), { culled: 0, held: 1 });
  await m.reg.leaveParty(guest.uid);
  assert.deepEqual(await cull.sweep(), { culled: 1, held: 0 });
  assert.deepEqual(deleted, [guest.uid]);
});
