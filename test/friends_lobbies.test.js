'use strict';
// RJ 602, friends' lobbies (Wobble Planet specs/friends.md, 2.8): the heartbeat's mode, arena and join policy; the
// lobby each seated player is in, as their friends read it (registry.lobbyOf(), the hub's friend entries); and a
// private INVITE ONLY lobby refusing join_user {friend} with no invite (LOBBY_INVITE_ONLY), directly, on a follow and on
// the lobby wait, while a link, a code and a Quickplay lobby are never refused for it. Last, the same over HTTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublicApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const { CODES } = require('../src/contract/codes');
const { createSocialHub } = require('../src/social/hub');
const { SESSION_KEY, FP_A, ENV, makeRegistry, player, beat, quietLogger } = require('./match_fixture');
const { fakeFriends } = require('./friends_fixture');

const friendOf = (inviter, extra = {}) => player({
  mode: 'join_user', inviter: { uid: inviter.uid, uname: inviter.uname, friend: true }, ...extra,
});
const linkOf = (inviter) => player({ mode: 'join_user', inviter: { uid: inviter.uid, uname: inviter.uname } });

// A private lobby hosted by a new player, booted to PREGAME with the host seated; `policy` its heartbeat's join_policy.
async function privateLobby(m, policy, extra = {}) {
  const host = player({ mode: 'create_private' });
  const q = await m.reg.join(host);
  assert.equal(q.result, 'queued');
  const lobby = [...m.reg.lobbies.values()].find((l) => l.privateCode && ![...l.seats.values()].length);
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), join_policy: policy, ...extra });
  const r = m.reg.poll(q.queued.ticket, host.install);
  assert.equal(r.result, 'ok');
  const seat = [...lobby.seats].find(([, s]) => s.uid === host.uid)[0];
  m.reg.playerJoined(lobby.id, { user_id: host.uid, seat });
  return { host, lobby };
}

test('heartbeat: mode, arena and a private lobby\'s join policy are read and logged on a change; none or a bad value refuses nothing', async () => {
  const m = makeRegistry();
  const { lobby } = await privateLobby(m, 'invite_only', { mode: 'domination', arena: 'rings' });
  assert.deepEqual([lobby.mode, lobby.arena, lobby.joinPolicy], ['domination', 'rings', 'invite_only']);
  assert.match(m.logger.lines.join('\n'), new RegExp(`lobby ${lobby.id} plays domination rings`));
  assert.match(m.logger.lines.join('\n'), new RegExp(`lobby ${lobby.id} join policy friends -> invite_only`));

  const n = m.logger.lines.length;
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), mode: 'domination', arena: 'rings', join_policy: 'invite_only' });
  assert.equal(m.logger.lines.length, n, 'the same again logs nothing');

  for (const bad of [{ mode: 'DOMINATION' }, { mode: 7 }, { arena: 'x'.repeat(40) }, { mode: null, arena: '' }]) {
    assert.equal((await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), join_policy: 'invite_only', ...bad })).result, 'ok', JSON.stringify(bad));
  }
  assert.deepEqual([lobby.mode, lobby.arena], [null, null], 'a value that is no key is none');
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), join_policy: 'closed' });
  assert.equal(lobby.joinPolicy, 'invite_only', 'a policy this brain does not know is the stricter');
  await m.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  assert.equal(lobby.joinPolicy, 'friends', 'an older server (none) is friends, as before');

  const pub = player();
  await m.reg.join(pub);
  const qp = [...m.reg.lobbies.values()].find((l) => !l.privateCode);
  await m.reg.heartbeat(qp.id, { ...beat(qp, 'PREGAME'), join_policy: 'invite_only', mode: 'stock' });
  assert.deepEqual([qp.joinPolicy, qp.mode], ['friends', 'stock'], 'a Quickplay lobby is always open to friends');
});

test('lobbyOf: kind, state, mode, arena, players, bots, access and members, as of the last change heard; the ref is no lobby id', async () => {
  const m = makeRegistry();
  const calls = [];
  m.reg.onPresence((uids) => calls.push([...uids].sort((a, b) => a - b)));
  const { host, lobby } = await privateLobby(m, 'friends', { mode: 'stock', arena: 'classic' });
  const v = m.reg.lobbyOf(host.uid);
  assert.deepEqual(v, {
    ref: lobby.ref, kind: 'private', state: 'lobby', mode: 'stock', arena: 'classic', players: 1, bots: 0, max: 4,
    access: 'friends', members: [host.uid],
  });
  assert.match(v.ref, /^[A-Za-z0-9_-]{12}$/);
  assert.ok(!lobby.id.includes(v.ref) && v.ref !== lobby.id);
  v.members.push(1);
  assert.deepEqual(m.reg.lobbyOf(host.uid).members, [host.uid], 'a copy');
  assert.equal(m.reg.lobbyOf(424242), null, 'no seat, no lobby');

  calls.length = 0;
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), bots: 2, mode: 'time', arena: 'classic', join_policy: 'invite_only' });
  assert.deepEqual(calls, [[host.uid]], 'the lobby changing is heard as the seated players\' change');
  assert.deepEqual(
    (({ state, mode, bots, access }) => ({ state, mode, bots, access }))(m.reg.lobbyOf(host.uid)),
    { state: 'lobby', mode: 'time', bots: 2, access: 'invite_only' },
  );
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'INGAME'), bots: 2, mode: 'time', arena: 'classic', join_policy: 'invite_only' });
  assert.equal(m.reg.lobbyOf(host.uid).state, 'match');
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'POSTGAME'), bots: 2, mode: 'time', arena: 'classic', join_policy: 'invite_only' });
  assert.deepEqual([m.reg.lobbyOf(host.uid).state, m.reg.presenceOf(host.uid)], ['postmatch', 'match']);

  const q = player();
  await m.reg.join(q);
  const qp = [...m.reg.lobbies.values()].find((l) => !l.privateCode);
  await m.reg.heartbeat(qp.id, beat(qp, 'BOOTING'));
  assert.equal(m.reg.lobbyOf(q.uid), null, 'a queued player, no seat yet');
  await m.reg.heartbeat(qp.id, beat(qp, 'PREGAME'));
  assert.deepEqual(
    (({ kind, state, access }) => ({ kind, state, access }))(m.reg.lobbyOf(q.uid)), { kind: 'quickplay', state: 'lobby', access: 'friends' },
  );
  assert.equal('mode' in m.reg.lobbyOf(q.uid), false, 'an older server names no mode: none shown');
});

test('a player seated in two lobbies (the old server has not yet dropped them) is in the one they took last, for presence and to follow', async () => {
  const m = makeRegistry();
  const mover = player();
  const q = await m.reg.join(mover);
  const qp = [...m.reg.lobbies.values()].find((l) => !l.privateCode);
  await m.reg.heartbeat(qp.id, { ...beat(qp, 'PREGAME'), mode: 'time' });
  assert.equal(m.reg.poll(q.queued.ticket, mover.install).result, 'ok');
  m.reg.playerJoined(qp.id, { user_id: mover.uid, seat: [...qp.seats].find(([, s]) => s.uid === mover.uid)[0] });
  assert.equal(m.reg.lobbyOf(mover.uid).ref, qp.ref);

  const { host, lobby } = await privateLobby(m, 'friends');
  const moved = { ...friendOf(host), uid: mover.uid, uname: mover.uname, install: mover.install };
  assert.equal((await m.reg.join(moved)).result, 'ok');
  m.reg.playerJoined(lobby.id, { user_id: mover.uid, seat: [...lobby.seats].find(([, s]) => s.uid === mover.uid)[0] });
  await m.reg.heartbeat(qp.id, { ...beat(qp, 'PREGAME'), mode: 'time' });
  assert.equal([...qp.seats.values()].filter((s) => s.uid === mover.uid).length, 1, 'the old server still lists them');
  assert.equal(m.reg.lobbyOf(mover.uid).ref, lobby.ref, 'their friends see the lobby they moved to');
  assert.equal(m.reg.presenceOf(mover.uid), 'lobby');

  const follower = friendOf(mover);
  assert.equal((await m.reg.join(follower)).result, 'ok');
  assert.ok([...lobby.seats.values()].some((s) => s.uid === follower.uid), 'a JOIN on them goes where they are now');

  await m.reg.heartbeat(qp.id, { ...beat(qp, 'PREGAME', { players: [] }), mode: 'time' });
  assert.equal(m.reg.lobbyOf(mover.uid).ref, lobby.ref);
});

test('INVITE ONLY: join_user {friend} is LOBBY_INVITE_ONLY unless someone seated there invited the joiner; a link and a code are not refused', async () => {
  const m = makeRegistry();
  const { host, lobby } = await privateLobby(m, 'invite_only');

  const uninvited = friendOf(host);
  assert.deepEqual(await m.reg.join(uninvited), { result: 'error', code: 'LOBBY_INVITE_ONLY', opts: {} });
  const otherInvite = friendOf(host, { invitedBy: [999] });
  assert.equal((await m.reg.join(otherInvite)).code, 'LOBBY_INVITE_ONLY', 'an invite from someone not there does not count');

  const invited = friendOf(host, { invitedBy: [host.uid] });
  const r = await m.reg.join(invited);
  assert.equal(r.result, 'ok', JSON.stringify(r));

  // Someone else in the lobby invited them: following the host is fine too.
  const third = friendOf(host, { invitedBy: [invited.uid] });
  assert.equal((await m.reg.join(third)).result, 'ok');

  const byLink = linkOf(host);
  assert.equal((await m.reg.join(byLink)).result, 'ok', 'an invite link is an invite');
  assert.equal(lobby.seats.size, 4);

  const m2 = makeRegistry();
  const p2 = await privateLobby(m2, 'invite_only');
  const byCode = player({ mode: 'join_private', code: p2.lobby.privateCode });
  assert.equal((await m2.reg.join(byCode)).result, 'ok', 'join_private (old builds) keeps working');
  await m2.reg.heartbeat(p2.lobby.id, { ...beat(p2.lobby, 'PREGAME'), join_policy: 'friends' });
  assert.equal((await m2.reg.join(friendOf(p2.host))).result, 'ok', 'FRIENDS: any friend');
});

test('INVITE ONLY: a follow is refused when the friend it follows takes a seat there, unless they had invited the follower', async () => {
  const m = makeRegistry();
  const leader = player({ mode: 'create_private' });
  const uninvited = friendOf(leader);
  const invited = friendOf(leader, { invitedBy: [leader.uid] });
  const fu = await m.reg.join(uninvited);
  const fi = await m.reg.join(invited);
  assert.deepEqual([fu.queued.kind, fi.queued.kind], ['follow', 'follow']);

  const q = await m.reg.join(leader);
  const lobby = [...m.reg.lobbies.values()][0];
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), join_policy: 'invite_only' });
  assert.equal(m.reg.poll(q.queued.ticket, leader.install).result, 'ok');
  assert.deepEqual(m.reg.poll(fu.queued.ticket, uninvited.install), { result: 'error', code: 'LOBBY_INVITE_ONLY', opts: {} });
  assert.equal(m.reg.poll(fi.queued.ticket, invited.install).result, 'ok');
});

test('INVITE ONLY: the lobby wait of a friend nobody invited ends LOBBY_INVITE_ONLY once the host turns it on', async () => {
  const m = makeRegistry();
  const { host, lobby } = await privateLobby(m, 'friends');
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'INGAME'), join_policy: 'friends' });
  const waiter = friendOf(host);
  const w = await m.reg.join(waiter);
  assert.equal(w.queued.kind, 'lobby', 'mid-match on a server with no spectators: the lobby wait');
  const asked = friendOf(host, { invitedBy: [host.uid] });
  const wa = await m.reg.join(asked);
  assert.equal(wa.queued.kind, 'lobby');

  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'INGAME'), join_policy: 'invite_only' });
  await m.reg.sweep();
  assert.equal(m.reg.poll(w.queued.ticket, waiter.install).code, 'LOBBY_INVITE_ONLY');
  assert.equal(m.reg.poll(wa.queued.ticket, asked.install).result, 'queued', 'invited: still waiting');
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), join_policy: 'invite_only' });
  assert.equal(m.reg.poll(wa.queued.ticket, asked.install).result, 'ok');
});

test('hub: a friend in a lobby carries it, without members, and `invited` while a player there has a live invite out to the viewer', async () => {
  const m = makeRegistry();
  const store = fakeFriends({ 1: { username: 'nova' }, 2: { username: 'vega' }, 3: { username: 'rigel' } });
  const hub = createSocialHub({ store, now: () => m.clock.t, presenceOf: m.reg.presenceOf, lobbyOf: m.reg.lobbyOf, logger: quietLogger(), epoch: 'e' });
  m.reg.onPresence(hub.presenceChanged);
  store.befriend(1, 2);
  const two = { mode: 'create_private', uid: 2, uname: 'vega', install: 'i-2', wire: 17, fp: FP_A };
  const q = await m.reg.join(two);
  const lobby = [...m.reg.lobbies.values()][0];
  await m.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), mode: 'domination', arena: 'rings', join_policy: 'invite_only' });
  m.reg.poll(q.queued.ticket, two.install);

  const a = await hub.poll(1);
  assert.deepEqual(a.friends, [{
    user_id: 2, username: 'vega', presence: 'lobby',
    lobby: { ref: lobby.ref, kind: 'private', state: 'lobby', mode: 'domination', arena: 'rings', players: 1, bots: 0, max: 4, access: 'invite_only', invited: false },
  }]);
  assert.deepEqual(hub.invitersOf(1), []);
  hub.invite(2, 'vega', 1);
  hub.invite(3, 'rigel', 1);
  assert.deepEqual(hub.invitersOf(1).sort(), [2, 3]);
  const b = await hub.poll(1);
  assert.equal(b.friends[0].lobby.invited, true);
  assert.notEqual(b.version, a.version);

  const c = await hub.poll(3);
  assert.deepEqual(c.friends, [], 'not friends: nothing of the lobby');
  hub.dropInvite(2, 1);
  assert.equal((await hub.poll(1)).friends[0].lobby.invited, false, 'rigel invited, but is not in the lobby');
});

// --- over HTTP ---------------------------------------------------------------------------------------------------------

const USERS = { 7: { username: 'nova' }, 8: { username: 'vega' }, 9: { username: 'rigel' }, 10: { username: 'deneb' } };

async function start(t) {
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, () => {});
  const m = makeRegistry({ logger: quietLogger() });
  const remote = createRemoteConfig({ env: 'dev', url: null });
  remote._set(m.view);
  const now = () => m.clock.t;
  const friends = fakeFriends(USERS);
  const social = createSocialHub({ store: friends, now, presenceOf: m.reg.presenceOf, lobbyOf: m.reg.lobbyOf, logger: quietLogger(), epoch: 'h' });
  m.reg.onPresence(social.presenceChanged);
  const findUser = async (uid) => {
    const a = friends.accounts.get(uid);
    return a ? { user_id: uid, username: a.username, guest: !!a.guest } : null;
  };
  const app = createPublicApp(null, { v1: {
    env: { ...ENV, SESSION_KEY }, remote, now, match: m.reg, findUser, friendStore: friends, accountStore: friends, social,
  } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { uid = 7, body } = {}) => {
    const h = {
      'X-RJ-Api': '1', 'X-RJ-Build': '29612345', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
      'X-RJ-Platform': 'android', 'X-RJ-Install': `install-${uid}`,
      Authorization: `Bearer ${signSession({ uid, env: 'dev', nowSec: Math.floor(m.clock.t / 1000), keyHex: SESSION_KEY }).token}`,
    };
    const init = { method, headers: h };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const r = await fetch(base + path, init);
    return { status: r.status, body: await r.json() };
  };
  return { ...m, call, friends, social };
}

test('HTTP: the social view names a friend\'s lobby; INVITE ONLY refuses join_user {friend} 403 LOBBY_INVITE_ONLY until the host\'s in-app invite', async (t) => {
  const s = await start(t);
  s.friends.befriend(7, 8);
  s.friends.befriend(7, 9);
  const host = await s.call('POST', '/v1/match/join', { body: { mode: 'create_private' } });
  const lobby = [...s.reg.lobbies.values()][0];
  await s.reg.heartbeat(lobby.id, { ...beat(lobby, 'PREGAME'), mode: 'time', arena: 'classic', join_policy: 'invite_only' });
  assert.equal((await s.call('GET', `/v1/queue/${host.body.queued.ticket}`)).body.result, 'ok');

  const view = (await s.call('GET', '/v1/me/social', { uid: 8 })).body.data;
  assert.deepEqual(view.friends[0].lobby, {
    ref: lobby.ref, kind: 'private', state: 'lobby', mode: 'time', arena: 'classic', players: 1, bots: 0, max: 4,
    access: 'invite_only', invited: false,
  });

  const refused = await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_user', friend: 7 } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'LOBBY_INVITE_ONLY');
  assert.equal(refused.body.error.message, CODES.LOBBY_INVITE_ONLY.message);
  assert.deepEqual([refused.body.error.retry.kind, refused.body.error.scope, refused.body.error.action.kind], ['never', 'request', 'dismiss']);

  assert.equal((await s.call('POST', '/v1/friends/8/invite')).body.result, 'ok');
  assert.equal((await s.call('GET', '/v1/me/social', { uid: 8 })).body.data.friends[0].lobby.invited, true);
  const admitted = await s.call('POST', '/v1/match/join', { uid: 8, body: { mode: 'join_user', friend: 7 } });
  assert.equal(admitted.body.result, 'ok', JSON.stringify(admitted.body));
  assert.equal(s.social.invites.size, 0, 'the join used the invite up');

  // 9, a friend of 7's with no invite, is refused; then 8 (now seated) invites 9, and 9 may follow 7.
  assert.equal((await s.call('POST', '/v1/match/join', { uid: 9, body: { mode: 'join_user', friend: 7 } })).body.error.code, 'LOBBY_INVITE_ONLY');
  s.friends.befriend(8, 9);
  assert.equal((await s.call('POST', '/v1/friends/9/invite', { uid: 8 })).body.result, 'ok');
  assert.equal((await s.call('POST', '/v1/match/join', { uid: 9, body: { mode: 'join_user', friend: 7 } })).body.result, 'ok');
});
