'use strict';
// RJ 496 in the lobby registry over a fake box (Wobble Planet specs/friends.md, 2.2 and 2.5): presence from seats and
// lobby states, told to the hub through onPresence after the change (a hook, not a timer), and a block dropping the
// follow tickets between two players.
const test = require('node:test');
const assert = require('node:assert/strict');
const { verify } = require('../src/auth/tokens');
const { JOIN_KEY, makeRegistry, player, beat } = require('./match_fixture');

function tokenOf(data, nowMs) {
  const r = verify(data.join_token, { keyHex: JOIN_KEY, typ: 'j', env: 'dev', nowSec: Math.floor(nowMs / 1000) });
  assert.ok(r.ok, `join token does not verify: ${r.reason}`);
  return r.payload;
}

function follower(inviter, extra = {}) {
  return player({ mode: 'join_user', inviter: { uid: inviter.uid, uname: inviter.uname }, ...extra });
}

function heard(m) {
  const calls = [];
  m.reg.onPresence((uids) => calls.push([...uids].sort((a, b) => a - b)));
  return calls;
}

test('presence: a reserved or taken seat is lobby in PREGAME, INGAME and POSTGAME are match; each change heard once, after it (RJ 602: a lobby\'s change too)', async () => {
  const m = makeRegistry();
  const calls = heard(m);
  const a = player();
  const b = player();
  const seen = [];
  m.reg.onPresence(() => seen.push(m.reg.presenceOf(a.uid)));

  const q = await m.reg.join(a);
  assert.equal(q.result, 'queued');
  assert.equal(m.reg.presenceOf(a.uid), null, 'queued, no seat');
  assert.deepEqual(calls, [], 'nothing changed');
  const lobby = [...m.reg.lobbies.values()][0];
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.equal(m.reg.presenceOf(a.uid), 'lobby', 'the drain reserved a seat');
  assert.deepEqual(calls, [[a.uid]]);
  assert.deepEqual(seen, ['lobby'], 'told after the change');

  const t = tokenOf(m.reg.poll(q.queued.ticket, a.install).data, m.clock.t);
  m.reg.playerJoined(lobby.id, { user_id: a.uid, seat: t.seat });
  assert.deepEqual(calls, [[a.uid]], 'reserved -> seated in the same lobby changes nothing');
  const rb = await m.reg.join(b);
  assert.equal(rb.result, 'ok');
  assert.deepEqual(calls, [[a.uid], [a.uid, b.uid]], "RJ 602: b's seat changes a's lobby (players 2) too");
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.equal(calls.length, 2, 'a heartbeat that changes nothing is not heard');

  await m.reg.heartbeat(lobby.id, beat(lobby, 'INGAME', { players: [{ user_id: a.uid, seat: t.seat }] }));
  assert.equal(m.reg.presenceOf(a.uid), 'match');
  assert.equal(m.reg.presenceOf(b.uid), 'match', 'a reserved seat in a running match');
  assert.deepEqual(calls[2], [a.uid, b.uid]);
  await m.reg.heartbeat(lobby.id, beat(lobby, 'POSTGAME', { players: [{ user_id: a.uid, seat: t.seat }] }));
  assert.equal(m.reg.presenceOf(a.uid), 'match', 'POSTGAME is still match');
  assert.deepEqual(calls[3], [a.uid, b.uid], "RJ 602: the lobby's state, postmatch, is heard");
  await m.reg.heartbeat(lobby.id, beat(lobby, 'POSTGAME', { players: [{ user_id: a.uid, seat: t.seat }] }));
  assert.equal(calls.length, 4, 'the same again is not');

  assert.equal((await m.reg.playerLeft(lobby.id, { user_id: a.uid, seat: t.seat })).result, 'ok');
  assert.equal(m.reg.presenceOf(a.uid), null);
  assert.deepEqual(calls[4], [a.uid, b.uid], "a's seat going, and b's lobby (players 1)");
  await m.reg.releasePlayer(b.uid);
  assert.equal(m.reg.presenceOf(b.uid), null);
  assert.deepEqual(calls[5], [b.uid], 'DELETE /v1/me releases the reserved seat');
});

test('presence: leaving the queue with an admitted seat, and the seat lapsing are heard; a listener that throws does not stop the rest', async () => {
  const lines = [];
  const m = makeRegistry({ logger: { info() {}, warn() {}, error: (s) => lines.push(s) } });
  m.reg.onPresence(() => { throw new Error('boom'); });
  const calls = heard(m);
  const a = player();
  const q = await m.reg.join(a);
  const lobby = [...m.reg.lobbies.values()][0];
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.deepEqual(calls, [[a.uid]], 'heard despite the first listener throwing');
  assert.match(lines.join('\n'), /a presence listener failed: boom/);
  assert.deepEqual(m.reg.leave(q.queued.ticket, a.install), { result: 'ok', data: {} });
  assert.equal(m.reg.presenceOf(a.uid), null);
  assert.deepEqual(calls[1], [a.uid], 'leave() is outside the lock, and still heard');

  const b = player();
  const rb = await m.reg.join(b);
  assert.equal(rb.result, 'ok');
  assert.equal(m.reg.presenceOf(b.uid), 'lobby');
  m.advance(60 * 1000);
  await m.reg.sweep();
  assert.equal(m.reg.presenceOf(b.uid), null, 'a reservation never taken lapses');
  assert.deepEqual(calls[3], [b.uid]);
});

test('dropFollowsBetween: drops the follows either way (and an admitted seat), not other tickets; resolves how many', async () => {
  const m = makeRegistry();
  const a = player();
  const b = follower(a);
  const c = follower(a);
  const qb = await m.reg.join(b);
  const qc = await m.reg.join(c);
  assert.deepEqual([qb.queued.kind, qc.queued.kind], ['follow', 'follow']);
  const other = player();
  const qo = await m.reg.join(other);
  assert.equal(qo.result, 'queued');

  assert.equal(await m.reg.dropFollowsBetween(a.uid, other.uid), 0, 'no follow between them');
  assert.equal(await m.reg.dropFollowsBetween(b.uid, c.uid), 0);
  assert.equal(await m.reg.dropFollowsBetween(a.uid, b.uid), 1, 'the blocker is the one followed');
  assert.equal(m.reg.poll(qb.queued.ticket, b.install), null, 'gone: the route answers QUEUE_TICKET_INVALID');
  assert.equal(m.reg.poll(qc.queued.ticket, c.install).result, 'queued', 'another follower of the same inviter stays');
  assert.equal(m.reg.poll(qo.queued.ticket, other.install).result, 'queued');

  // a takes a seat; c's follow is admitted to a seat beside them; a block (c blocks a) frees that seat too.
  const lobby = [...m.reg.lobbies.values()][0];
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  const ra = await m.reg.join(a);
  assert.equal(ra.result, 'ok');
  assert.equal(m.reg.presenceOf(c.uid), 'lobby', 'c holds a reserved seat for the follow');
  const calls = heard(m);
  assert.equal(await m.reg.dropFollowsBetween(c.uid, a.uid), 1);
  assert.equal(m.reg.presenceOf(c.uid), null);
  assert.ok(![...lobby.seats.values()].some((s) => s.uid === c.uid), 'the seat went with the ticket');
  const inLobby = [...new Set([...lobby.seats.values()].map((s) => s.uid))];
  assert.deepEqual(calls, [[c.uid, ...inLobby].sort((x, y) => x - y)], "c's seat, and (RJ 602) the lobby of those left in it");
  assert.equal(m.reg.poll(qc.queued.ticket, c.install), null);
});

test('dropFollowsBetween friendOnly (the end of a friendship): only join_user {friend}\'s tickets go; an invite link\'s follow stands', async () => {
  const m = makeRegistry();
  const a = player();
  const byLink = follower(a);
  const byFriend = player({ mode: 'join_user', inviter: { uid: a.uid, uname: a.uname, friend: true } });
  const ql = await m.reg.join(byLink);
  const qf = await m.reg.join(byFriend);
  assert.deepEqual([ql.queued.kind, qf.queued.kind], ['follow', 'follow']);
  assert.equal(await m.reg.dropFollowsBetween(a.uid, byLink.uid, { friendOnly: true }), 0);
  assert.equal(await m.reg.dropFollowsBetween(byFriend.uid, a.uid, { friendOnly: true }), 1);
  assert.equal(m.reg.poll(qf.queued.ticket, byFriend.install), null);
  assert.equal(m.reg.poll(ql.queued.ticket, byLink.install).result, 'queued');
  assert.equal(await m.reg.dropFollowsBetween(a.uid, byLink.uid), 1, 'a block drops it');
});
