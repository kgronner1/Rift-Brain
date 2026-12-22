'use strict';
// The internal API (spec 4.11) over HTTP: the lobby-key check, the heartbeat adopting a lobby after a brain restart,
// and match results and accolades accepted only for seated players. Storage is a stand-in here; internal.db.test.js
// drives the same routes against a real database.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createInternalApp } = require('../src/app');
const { LOBBY_MASTER_KEY, FP_A, ENV, makeRegistry, fakeHost, player, beat, lobbyKey, quietLogger } = require('./match_fixture');

// deleted: user ids whose account is gone (RJ 473).
function fakeStore() {
  const calls = [];
  const deleted = new Set();
  return {
    calls,
    deleted,
    async existingUserIds(ids) { return ids.filter((id) => !deleted.has(id)); },
    async userExists(id) { return !deleted.has(id); },
    async postMatchPlayerStatsUpdate(body) { calls.push(['results', body]); return body.map((p) => ({ user_id: p.user_id, numJumps: 1 })); },
    async playerAccoladesSync(body) { calls.push(['accolades', body]); return { user_accolades: { user_id: body.user_id }, ignored_keys: [] }; },
    // RJ 601: the shop's unlock reconcile after the accolade sync (test/shop_http.test.js covers its answers).
    async reconcileUnlocks(uid, opts) { calls.push(['reconcile', uid, opts.via]); return []; },
    async getUserAccolades(uid) { return { Rookie: { earnRate: 50, earned: uid } }; },
    async getPlayerCard(uid) { return uid === 404 ? null : { user_id: uid, equipped_accolade_key: 'Rookie' }; },
  };
}

async function start(t, m = makeRegistry({ logger: quietLogger() })) {
  const lines = [];
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, (...a) => lines.push(a.join(' ')));
  const store = fakeStore();
  const app = createInternalApp({ env: { LOBBY_MASTER_KEY }, match: m.reg, store });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/internal/v1`;
  const call = async (method, path, { lobby, key, body } = {}) => {
    const h = { 'X-RJ-Wire': '17' };
    if (lobby) h['X-RJ-Lobby'] = lobby;
    if (lobby || key) h['X-RJ-Lobby-Key'] = key === undefined ? lobbyKey(lobby) : key;
    const init = { method, headers: h };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      h['Content-Type'] = 'application/json';
    }
    const r = await fetch(base + path, init);
    return { status: r.status, body: await r.json() };
  };
  return { ...m, call, store, lines };
}

async function seatedLobby(s, n = 1) {
  const players = [];
  for (let i = 0; i < n; i++) {
    const p = player();
    players.push(p);
    const r = await s.reg.join(p);
    const lobby = [...s.reg.lobbies.values()][0];
    if (lobby.state === 'BOOTING') await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
    if (r.result === 'queued') s.reg.poll(r.queued.ticket, p.install);
  }
  const lobby = [...s.reg.lobbies.values()][0];
  return { lobby, players };
}

test('every internal route needs the lobby key derived for that lobby id', async (t) => {
  const s = await start(t);
  const { lobby } = await seatedLobby(s);
  const hb = beat(lobby, 'PREGAME');
  const r0 = await s.call('POST', '/lobby/heartbeat', { body: hb });
  assert.equal(r0.status, 401);
  assert.equal(r0.body.error.code, 'AUTH_REQUIRED');
  const other = 'b'.repeat(24);
  assert.equal((await s.call('POST', '/lobby/heartbeat', { lobby: lobby.id, key: lobbyKey(other), body: hb })).status, 401, 'another lobby\'s key');
  assert.equal((await s.call('POST', '/lobby/heartbeat', { lobby: lobby.id, key: 'zz', body: hb })).status, 401);
  assert.equal((await s.call('POST', '/lobby/heartbeat', { lobby: 'short', body: hb })).status, 401);
  assert.equal((await s.call('GET', '/users/7/player-card', { lobby: lobby.id, key: '00'.repeat(32) })).status, 401);
  const ok = await s.call('POST', '/lobby/heartbeat', { lobby: lobby.id, body: hb });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { result: 'ok', data: {} });
  assert.ok(!s.lines.join('\n').includes(lobbyKey(lobby.id)), 'the lobby key reached a log line');
  assert.match(s.lines.join('\n'), /POST \/internal\/v1\/lobby\/heartbeat 401 AUTH_REQUIRED/, 'the log capture works');
});

test('player-joined and player-left; results and accolades only for seated players', async (t) => {
  const s = await start(t);
  const { lobby, players } = await seatedLobby(s, 2);
  const [a, b] = players;
  const seatOf = (uid) => [...lobby.seats].find(([, x]) => x.uid === uid)[0];
  const lobbyOpts = { lobby: lobby.id };

  const wrong = await s.call('POST', '/lobby/player-joined', { ...lobbyOpts, body: { user_id: b.uid, seat: seatOf(a.uid) } });
  assert.equal(wrong.status, 409);
  assert.equal((await s.call('POST', '/lobby/player-joined', { ...lobbyOpts, body: { user_id: a.uid, seat: seatOf(a.uid) } })).status, 200);

  const results = [
    { user_id: a.uid, stats: { numJumps: 3 } },
    { user_id: b.uid, stats: { numJumps: 4 } },
    { user_id: 424242, stats: { numJumps: 99 } },
  ];
  const r = await s.call('POST', '/match/results', { ...lobbyOpts, body: results });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.ignored_user_ids, [b.uid, 424242], 'b holds only a reservation; 424242 never joined');
  assert.deepEqual(s.store.calls[0], ['results', [{ user_id: a.uid, stats: { numJumps: 3 } }]]);
  assert.deepEqual(r.body.data.players, [{ user_id: a.uid, numJumps: 1 }]);

  const acc = await s.call('POST', '/match/accolades', { ...lobbyOpts, body: { user_id: b.uid, accolades: { Rookie: 1 } } });
  assert.equal(acc.status, 403);
  const accOk = await s.call('POST', '/match/accolades', { ...lobbyOpts, body: { user_id: a.uid, accolades: { Rookie: 1 } } });
  assert.deepEqual(accOk.body.data, { user_accolades: { user_id: a.uid }, ignored_keys: [], unlocked_items: [] });

  // Leaving frees the seat, and the player's results from this lobby still count (they played in it).
  assert.equal((await s.call('POST', '/lobby/player-left', { ...lobbyOpts, body: { user_id: a.uid, seat: seatOf(a.uid) } })).status, 200);
  assert.equal(lobby.seats.has(seatOf(b.uid)), true);
  assert.equal([...lobby.seats.values()].some((x) => x.uid === a.uid), false);
  const after = await s.call('POST', '/match/results', { ...lobbyOpts, body: [{ user_id: a.uid, stats: {} }] });
  assert.deepEqual(after.body.data.ignored_user_ids, []);

  // Another lobby's key cannot write for this lobby's players.
  const other = 'c'.repeat(24);
  const cross = await s.call('POST', '/match/results', { lobby: other, body: results });
  assert.deepEqual(cross.body.data.ignored_user_ids, [a.uid, b.uid, 424242]);
});

test('RJ 473: a seated player whose account was deleted mid-match is ignored by results and accolades', async (t) => {
  const s = await start(t);
  const { lobby, players } = await seatedLobby(s, 2);
  const [a, b] = players;
  for (const p of [a, b]) {
    const seat = [...lobby.seats].find(([, x]) => x.uid === p.uid)[0];
    assert.equal((await s.call('POST', '/lobby/player-joined', { lobby: lobby.id, body: { user_id: p.uid, seat } })).status, 200);
  }
  s.store.deleted.add(b.uid);

  const r = await s.call('POST', '/match/results', {
    lobby: lobby.id, body: [{ user_id: a.uid, stats: { numJumps: 3 } }, { user_id: b.uid, stats: { numJumps: 4 } }],
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.ignored_user_ids, [b.uid]);
  assert.deepEqual(s.store.calls, [['results', [{ user_id: a.uid, stats: { numJumps: 3 } }]]], 'the deleted player never reaches storage');

  const acc = await s.call('POST', '/match/accolades', { lobby: lobby.id, body: { user_id: b.uid, accolades: { _last_updated: 5, Rookie: 1, Ghost: 2 } } });
  assert.equal(acc.status, 200);
  assert.deepEqual(acc.body.data, { user_accolades: {}, ignored_keys: ['Rookie', 'Ghost'], unlocked_items: [] });
  assert.equal(s.store.calls.length, 1, 'no accolade sync for the deleted player');

  s.store.deleted.add(a.uid);
  const none = await s.call('POST', '/match/results', { lobby: lobby.id, body: [{ user_id: a.uid, stats: {} }] });
  assert.deepEqual([none.body.data.players, none.body.data.ignored_user_ids], [[], [a.uid]]);
  assert.equal(s.store.calls.length, 1, 'nothing left to write: storage is not called');
});

test('reads: accolades (0 is the global earn rates) and the player card', async (t) => {
  const s = await start(t);
  const id = 'd'.repeat(24);
  assert.deepEqual((await s.call('GET', '/users/0/accolades', { lobby: id })).body.data, { Rookie: { earnRate: 50, earned: 0 } });
  assert.deepEqual((await s.call('GET', '/users/7/player-card', { lobby: id })).body.data, { user_id: 7, equipped_accolade_key: 'Rookie' });
  assert.equal((await s.call('GET', '/users/404/player-card', { lobby: id })).status, 404);
  assert.equal((await s.call('GET', '/users/abc/player-card', { lobby: id })).body.error.code, 'VALIDATION');
  assert.equal((await s.call('GET', '/nope', { lobby: id })).status, 404);
});

test('RJ 622: GET /users/:id/party lists the others in the account\'s party, as it is now; none outside one', async (t) => {
  const s = await start(t);
  const id = 'e'.repeat(24);
  const [a, b, c, d] = [player(), player(), player(), player()];
  const join = (p, inviter) => s.reg.joinParty({
    uid: p.uid, uname: p.uname, guest: false, inviter: { uid: inviter.uid, uname: inviter.uname }, via: 'link', wire: p.wire, fp: p.fp,
  });
  const partyOf = async (uid) => (await s.call('GET', `/users/${uid}/party`, { lobby: id })).body.data;
  for (const p of [a, b, c]) s.reg.notePoll(p.uid, { wire: p.wire, fp: p.fp, party: true, uname: p.uname, guest: false });
  assert.deepEqual(await partyOf(a.uid), { user_id: a.uid, party_user_ids: [] }, 'in no party');
  assert.equal((await join(c, a)).result, 'ok');
  assert.equal((await join(b, a)).result, 'ok');
  assert.deepEqual(await partyOf(a.uid), { user_id: a.uid, party_user_ids: [b.uid, c.uid] }, 'ascending, whatever order they joined in');
  assert.deepEqual(await partyOf(c.uid), { user_id: c.uid, party_user_ids: [a.uid, b.uid] });
  assert.deepEqual(await partyOf(d.uid), { user_id: d.uid, party_user_ids: [] });
  await s.reg.leaveParty(a.uid);
  assert.deepEqual(await partyOf(a.uid), { user_id: a.uid, party_user_ids: [] }, 'a leader who left');
  assert.deepEqual(await partyOf(b.uid), { user_id: b.uid, party_user_ids: [c.uid] });

  assert.equal((await s.call('GET', '/users/x/party', { lobby: id })).body.error.code, 'VALIDATION');
  assert.equal((await s.call('GET', '/users/0/party', { lobby: id })).body.error.code, 'VALIDATION', 'nobody is in no party');
  assert.equal((await s.call('GET', `/users/${b.uid}/party`, { lobby: id, key: '00'.repeat(32) })).status, 401);
});

test('a brain restart: the new brain verifies and adopts a lobby it never spawned, with its seats', async (t) => {
  const host = fakeHost();
  const clock = { t: Date.UTC(2026, 9, 8, 15, 0, 0) };
  const before = makeRegistry({ host, clock, logger: quietLogger() });
  const p = player();
  const q = await before.reg.join(p);
  const lobby = [...before.reg.lobbies.values()][0];
  await before.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  before.reg.poll(q.queued.ticket, p.install);
  const seat = [...lobby.seats.keys()][0];
  before.reg.playerJoined(lobby.id, { user_id: p.uid, seat });
  const hb = beat(lobby, 'INGAME', { bots: 1 });

  const s = await start(t, makeRegistry({ host, clock, bootGraceMs: 30000, logger: quietLogger() }));
  assert.equal(s.reg.lobbies.size, 0);
  assert.equal((await s.call('POST', '/lobby/player-joined', { lobby: lobby.id, body: { user_id: p.uid, seat } })).body.error.code,
    'LOBBY_NOT_FOUND', 'only a heartbeat adopts');
  const r = await s.call('POST', '/lobby/heartbeat', { lobby: lobby.id, body: hb });
  assert.equal(r.status, 200);
  const adopted = s.reg.lobbies.get(lobby.id);
  assert.deepEqual([adopted.port, adopted.wire, adopted.fp, adopted.state, adopted.bots], [8100, 17, FP_A, 'INGAME', 1]);
  const results = await s.call('POST', '/match/results', { lobby: lobby.id, body: [{ user_id: p.uid, stats: { numJumps: 1 } }] });
  assert.deepEqual(results.body.data.ignored_user_ids, [], 'the adopted seat is a verified seat');

  s.advance(30000);
  await s.reg.sweep();
  assert.deepEqual(host.stopped, [], 'an adopted lobby is not a stray');
  assert.equal(ENV.GAME_PORTS.includes(adopted.port), true);
});

test('RJ 539: the heartbeat\'s admits_spectators, a boolean when present, over HTTP', async (t) => {
  const s = await start(t);
  const { lobby } = await seatedLobby(s);
  const bad = await s.call('POST', '/lobby/heartbeat', { lobby: lobby.id, body: { ...beat(lobby, 'INGAME'), admits_spectators: 'yes' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'VALIDATION');
  assert.match(bad.body.error.message, /admits_spectators must be a boolean/);
  assert.equal(lobby.state, 'PREGAME');
  const ok = await s.call('POST', '/lobby/heartbeat', { lobby: lobby.id, body: beat(lobby, 'INGAME', { admits: true }) });
  assert.deepEqual([ok.status, ok.body], [200, { result: 'ok', data: {} }]);
  assert.deepEqual([lobby.state, lobby.admitsSpectators], ['INGAME', true]);
  assert.equal((await s.call('POST', '/lobby/heartbeat', { lobby: lobby.id, body: beat(lobby, 'INGAME') })).status, 200);
  assert.equal(lobby.admitsSpectators, false, 'absent: an older server');
});

test('RJ 585: each entry\'s mode reaches storage when it is a known key; none, or an unknown one, counts toward no mode', async (t) => {
  const s = await start(t);
  const { lobby, players } = await seatedLobby(s, 4);
  for (const p of players) {
    const seat = [...lobby.seats].find(([, x]) => x.uid === p.uid)[0];
    assert.equal((await s.call('POST', '/lobby/player-joined', { lobby: lobby.id, body: { user_id: p.uid, seat } })).status, 200);
  }
  const [a, b, c, d] = players;
  const r = await s.call('POST', '/match/results', {
    lobby: lobby.id,
    body: [
      { user_id: a.uid, stats: { matchOutcome: 1 }, mode: 'domination' },
      { user_id: b.uid, stats: { matchOutcome: -1 }, mode: 'DOMINATION' },
      { user_id: c.uid, stats: { matchOutcome: 1 }, mode: 7 },
      { user_id: d.uid, stats: { matchOutcome: 1 } },
    ],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.ignored_user_ids, []);
  assert.deepEqual(s.store.calls, [['results', [
    { user_id: a.uid, stats: { matchOutcome: 1 }, mode: 'domination' },
    { user_id: b.uid, stats: { matchOutcome: -1 } },
    { user_id: c.uid, stats: { matchOutcome: 1 } },
    { user_id: d.uid, stats: { matchOutcome: 1 } },
  ]]], 'only a known key travels on; an entry without one is today\'s entry exactly');
  const line = s.lines.find((l) => l.includes(`[match] lobby ${lobby.id}: results for 4 seated player(s)`));
  assert.ok(line, s.lines.join('\n'));
  assert.match(line, /mode domination, "DOMINATION" \(not a mode the brain counts\), 7 \(not a mode the brain counts\)$/);

  const old = await s.call('POST', '/match/results', { lobby: lobby.id, body: [{ user_id: a.uid, stats: { matchOutcome: 1 } }] });
  assert.equal(old.status, 200);
  assert.deepEqual(s.store.calls[1], ['results', [{ user_id: a.uid, stats: { matchOutcome: 1 } }]], 'a wire-13 report, as it was');
  assert.ok(s.lines.some((l) => l.endsWith(`[match] lobby ${lobby.id}: results for 1 seated player(s), mode none named`)), s.lines.join('\n'));
});

test('RJ 585 / RJ 498: a private lobby\'s results are ignored, its seated players\' included, and storage is never called', async (t) => {
  const s = await start(t);
  const host = player({ mode: 'create_private' });
  const made = await s.reg.join(host);
  assert.equal(made.result, 'queued');
  const lobby = [...s.reg.lobbies.values()][0];
  assert.ok(lobby.privateCode, 'the lobby is private');
  await s.reg.heartbeat(lobby.id, beat(lobby, 'PREGAME'));
  const ready = s.reg.poll(made.queued.ticket, host.install);
  assert.equal(ready.result, 'ok', JSON.stringify(ready));
  const seat = [...lobby.seats].find(([, x]) => x.uid === host.uid)[0];
  assert.equal((await s.call('POST', '/lobby/player-joined', { lobby: lobby.id, body: { user_id: host.uid, seat } })).status, 200);
  assert.equal(s.reg.verifiedSeat(lobby.id, host.uid), true, 'the measurement: a public lobby would count this player');
  assert.equal(s.reg.isPrivate(lobby.id), true);

  const r = await s.call('POST', '/match/results', { lobby: lobby.id, body: [{ user_id: host.uid, stats: { matchOutcome: 1 }, mode: 'stock' }] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data, { players: [], ignored_user_ids: [host.uid] });
  assert.deepEqual(s.store.calls, [], 'nothing written');
  assert.ok(s.lines.some((l) => l.includes(`[match] lobby ${lobby.id}: results from a private lobby ignored (1 entry)`)), s.lines.join('\n'));

  // A restarted brain adopts it from a heartbeat naming its code, and ignores its results the same way.
  const again = await start(t, makeRegistry({ clock: s.clock, bootGraceMs: 30000, logger: quietLogger() }));
  assert.equal((await again.call('POST', '/lobby/heartbeat', { lobby: lobby.id, body: beat(lobby, 'INGAME') })).status, 200);
  assert.equal(again.reg.verifiedSeat(lobby.id, host.uid), true, 'adopted with its seat');
  assert.equal(again.reg.isPrivate(lobby.id), true, 'adopted as private');
  const r2 = await again.call('POST', '/match/results', { lobby: lobby.id, body: [{ user_id: host.uid, stats: { matchOutcome: 1 }, mode: 'stock' }] });
  assert.deepEqual(r2.body.data, { players: [], ignored_user_ids: [host.uid] });
  assert.deepEqual(again.store.calls, []);

  // A public lobby's are not (the same call, the same player shape).
  const pub = await start(t);
  const { lobby: open, players: [p] } = await seatedLobby(pub, 1);
  const pseat = [...open.seats].find(([, x]) => x.uid === p.uid)[0];
  await pub.call('POST', '/lobby/player-joined', { lobby: open.id, body: { user_id: p.uid, seat: pseat } });
  assert.equal(pub.reg.isPrivate(open.id), false);
  await pub.call('POST', '/match/results', { lobby: open.id, body: [{ user_id: p.uid, stats: { matchOutcome: 1 }, mode: 'stock' }] });
  assert.equal(pub.store.calls.length, 1);
});
