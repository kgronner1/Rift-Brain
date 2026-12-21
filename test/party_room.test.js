'use strict';
// RJ 614: the party room (GET /v1/party/room as a WebSocket, social/partyRoom.js) over a real listener with real `ws`
// clients, no database: what a member hears on connecting and of each other's `at` and `jump`; every close code; members
// taken out by LEAVE, KICK, the party's end, another party and an account's delete; a member taken out while the
// registry is still busy; two parties; the newest connection; messages that can't be read, are too big or too many;
// connects a minute; missed pongs; a client that does not read; the brain's stop. That nothing comes is always shown by
// what comes next: a message sent after it arrives first.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocket } = require('ws');
const { createPublicApp } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const {
  createPartyRoom, ROOM_PATH, CLOSE, MESSAGE_MAX, BURST, PER_SEC, DROP_LOG_MS, CONNECTS_PER_MIN, MISSED_PONGS, BUFFERED_MAX,
} = require('../src/social/partyRoom');
const { DEFAULT_AWAY_KICK_SEC } = require('../src/match/registry');
const { SESSION_KEY, JOIN_KEY, FP_A, ENV, makeRegistry, player, quietLogger } = require('./match_fixture');
const { fakeFriends } = require('./friends_fixture');

const WAIT_MS = 3000;

function within(promise, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no ${what} within ${WAIT_MS} ms`)), WAIT_MS); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// A `ws` client: opened (the handshake done), next() (its next message not read yet), closed ({code, reason}), say().
function client(url, headers, opts = {}) {
  const ws = new WebSocket(url, { headers, ...opts });
  const got = [];
  const waiting = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    if (waiting.length) waiting.shift()(m);
    else got.push(m);
  });
  ws.on('error', () => {});
  const closed = new Promise((resolve) => { ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })); });
  const opened = new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  opened.catch(() => {});
  return {
    ws,
    unread: got,
    opened: () => within(opened, 'handshake'),
    next: () => (got.length ? Promise.resolve(got.shift()) : within(new Promise((resolve) => waiting.push(resolve)), 'message')),
    closed: () => within(closed, 'close'),
    say: (m) => ws.send(typeof m === 'string' || Buffer.isBuffer(m) ? m : JSON.stringify(m)),
  };
}

async function start(t, { flags = {}, host } = {}) {
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, () => {});
  const logger = quietLogger();
  const m = makeRegistry({ logger, ...(host ? { host } : {}) });
  Object.assign(m.view.flags, flags);
  const remote = createRemoteConfig({ env: 'dev', url: null });
  remote._set(m.view);
  const now = () => m.clock.t;
  const accounts = fakeFriends(Object.fromEntries([7, 8, 9, 10, 11, 12].map((u) => [u, { username: `pilot${u}` }])));
  accounts.verifyUserPassword = async () => 'ok';
  accounts.deleteUser = async (uid) => { accounts.deleteAccount(uid); return true; };
  const room = createPartyRoom({ env: ENV, config: () => m.view, match: m.reg, now, logger });
  const app = createPublicApp(null, { v1: { env: ENV, remote, now, match: m.reg, friendStore: accounts, accountStore: accounts } });
  m.reg.onParty(room.partyChanged);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  room.attach(server);
  const clients = [];
  t.after(() => {
    for (const c of clients) c.ws.terminate();
    server.close();
    server.closeAllConnections();
  });
  const host1 = `127.0.0.1:${server.address().port}`;
  const session = (uid, extra = {}) => signSession({ uid, env: 'dev', nowSec: Math.floor(m.clock.t / 1000), keyHex: SESSION_KEY, ...extra }).token;
  const open = (headers, opts) => {
    const c = client(`ws://${host1}${ROOM_PATH}`, headers, opts);
    clients.push(c);
    return c;
  };
  // A connection by <uid>, whatever comes of it; and one that is let in: {...client, room: its `room` message}.
  const connect = (uid, opts) => open({ Authorization: `Bearer ${session(uid)}` }, opts);
  const enter = async (uid, opts) => {
    const c = connect(uid, opts);
    c.room = await c.next();
    assert.equal(c.room.t, 'room');
    return c;
  };
  const call = async (method, p, uid, body = {}) => {
    const r = await fetch(`http://${host1}${p}`, {
      method,
      headers: { 'X-RJ-Api': '1', 'X-RJ-Build': '1', 'X-RJ-Env': 'dev', 'X-RJ-Platform': 'android', 'X-RJ-Install': `i-${uid}`,
        'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'Content-Type': 'application/json', Authorization: `Bearer ${session(uid)}` },
      body: JSON.stringify(body),
    });
    const b = await r.json();
    assert.equal(b.result, 'ok', JSON.stringify(b));
    return b.data;
  };
  const polled = (...uids) => { for (const u of uids) m.reg.notePoll(u, { wire: 17, fp: FP_A, party: true, uname: `pilot${u}`, guest: false }); };
  // A party <leader> leads with <members>. Resolves its id.
  const party = async (leader, ...members) => {
    polled(leader, ...members);
    for (const u of members) {
      const r = await m.reg.joinParty({ uid: u, uname: `pilot${u}`, guest: false, inviter: { uid: leader, uname: `pilot${leader}` }, via: 'link', wire: 17, fp: FP_A });
      assert.equal(r.result, 'ok', JSON.stringify(r));
    }
    return m.reg.partyIdOf(leader);
  };
  return { ...m, room, server, host1, session, open, connect, enter, call, polled, party };
}

const at = (planet) => ({ t: 'at', planet });
const jump = (to) => ({ t: 'jump', to });
const isAt = (uid, planet) => ({ t: 'at', user_id: uid, planet });
const jumped = (uid, from, to) => ({ t: 'jump', user_id: uid, from, to });
const planets = (c) => c.room.members.map((x) => [x.user_id, x.planet]);

test('connecting: everyone\'s planets, "" for those not connected or silent; an `at` and a `jump` reach every other member, never the sender', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8, 9);
  const a = await s.enter(7);
  assert.deepEqual(a.room, { t: 'room', members: [{ user_id: 7, planet: '' }, { user_id: 8, planet: '' }, { user_id: 9, planet: '' }] });
  a.say(at('single_player'));
  const b = await s.enter(8);
  assert.deepEqual(planets(b), [[7, 'single_player'], [8, ''], [9, '']], 'the leader is there; 8 itself has said nothing yet');
  const c = await s.enter(9);

  b.say(at('options'));
  assert.deepEqual([await a.next(), await c.next()], [isAt(8, 'options'), isAt(8, 'options')]);
  b.say(jump('multiplayer'));
  assert.deepEqual([await a.next(), await c.next()], [jumped(8, 'options', 'multiplayer'), jumped(8, 'options', 'multiplayer')]);
  c.say(jump('multiplayer'));
  assert.deepEqual([await a.next(), await b.next()], [jumped(9, '', 'multiplayer'), jumped(9, '', 'multiplayer')],
    '9 had said nothing: from ""; and b\'s own at and jump never came back to it');
  a.say(jump('multiplayer_host'));
  assert.deepEqual([await b.next(), await c.next()], [jumped(7, 'single_player', 'multiplayer_host'), jumped(7, 'single_player', 'multiplayer_host')]);
  c.say(at('options'));
  assert.deepEqual(await a.next(), isAt(9, 'options'), 'nor a\'s to a');

  assert.ok(s.logger.lines.includes(`[room] ${id}: 8 connected`));
  assert.ok(s.logger.lines.includes(`[room] ${id}: 8 jumps options -> multiplayer`));
  assert.ok(s.logger.lines.includes(`[room] ${id}: 9 jumps "" -> multiplayer`));
});

test('a connection that closes reads "" to the others and to who connects next; the member comes back with nothing said', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8, 9);
  const [a, b] = [await s.enter(7), await s.enter(8)];
  b.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'));
  b.ws.close(1000);
  assert.deepEqual(await a.next(), isAt(8, ''));
  assert.ok(s.logger.lines.includes(`[room] ${id}: 8 gone (closed 1000)`));
  assert.deepEqual(planets(await s.enter(9)), [[7, ''], [8, ''], [9, '']]);

  const again = await s.enter(8);
  again.say(jump('multiplayer'));
  assert.deepEqual(await a.next(), jumped(8, '', 'multiplayer'), 'not from where the old connection had left it');
  again.ws.terminate();
  assert.deepEqual(await a.next(), isAt(8, ''), 'a connection cut without a goodbye too');
});

test('4401: no session, a malformed one, another environment\'s, another type or an expired one; the handshake is done all the same', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const bearers = {
    AUTH_REQUIRED: [undefined, 'Bearer', 'Basic abc', 'Bearer nonsense', `Bearer ${s.session(7, { env: 'alpha' })}`,
      `Bearer ${s.session(7, { keyHex: JOIN_KEY })}`, `Bearer ${s.session(0)}`],
    AUTH_EXPIRED: [`Bearer ${s.session(7, { ttlSec: -1 })}`],
  };
  for (const [reason, list] of Object.entries(bearers)) {
    for (const h of list) {
      const c = s.open(h === undefined ? {} : { Authorization: h });
      await c.opened();
      assert.deepEqual(await c.closed(), { code: CLOSE.NO_SESSION, reason }, String(h));
    }
  }
  assert.equal(s.room.conns.size, 0);
  assert.ok(!s.logger.lines.join('\n').includes('ey'), 'no token in a log line');
});

test('4403 for a player in no party; 4404 with any of the three flags off, also for a connection already open, at the next ping', async (t) => {
  const s = await start(t);
  const lone = s.connect(12);
  await lone.opened();
  assert.deepEqual(await lone.closed(), { code: CLOSE.NOT_IN_PARTY, reason: 'not in a party' });

  await s.party(7, 8);
  let a = await s.enter(7);
  for (const flag of ['party_room', 'parties', 'friends']) {
    s.view.flags[flag] = false;
    assert.equal((await s.connect(8).closed()).code, CLOSE.OFF, flag);
    s.room.ping();
    assert.equal((await a.closed()).code, CLOSE.OFF, flag);
    s.view.flags[flag] = true;
    if (flag !== 'friends') a = await s.enter(7);
  }
  assert.equal((await s.enter(7)).room.members.length, 2, 'on again');
});

test('the newest connection wins: the older closes 4409, the others hear the ship go and come back, and its late close changes nothing', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8);
  const [a, old] = [await s.enter(7), await s.enter(8)];
  old.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'));
  const b = await s.enter(8);
  assert.deepEqual(planets(b), [[7, ''], [8, '']]);
  assert.deepEqual(await a.next(), isAt(8, ''));
  assert.equal((await old.closed()).code, CLOSE.REPLACED);
  b.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'));
  a.say(jump('multiplayer'));
  assert.deepEqual(await b.next(), jumped(7, '', 'multiplayer'), 'still in the room after the old one\'s close');
  assert.equal(s.logger.lines.filter((l) => l.startsWith(`[room] ${id}: 8 gone`)).length, 1);
});

test('4403 when a member leaves (signing out sends the same), is kicked, or the party ends; the others hear the ship go, and nothing of theirs after it', async (t) => {
  const s = await start(t);
  await s.party(7, 8, 9, 10);
  const c = {};
  for (const u of [7, 8, 9, 10]) c[u] = await s.enter(u);
  const heard = async (uids, m) => { for (const u of uids) assert.deepEqual(await c[u].next(), m, `${u} hears`); };
  for (const u of [8, 9, 10]) {
    c[u].say(at('options'));
    await heard([7, 8, 9, 10].filter((x) => x !== u), isAt(u, 'options'));
  }

  await s.call('POST', '/v1/party/leave', 8);
  assert.equal((await c[8].closed()).code, CLOSE.NOT_IN_PARTY);
  await heard([7, 9, 10], isAt(8, ''));

  // 9 keeps jumping while the leader kicks it: whatever was relayed came before its going, and nothing after.
  const kick = s.call('POST', '/v1/party/kick', 7, { user_id: 9 });
  for (let i = 0; i < 15; i++) c[9].say(jump(`planet_${i}`));
  await kick;
  assert.equal((await c[9].closed()).code, CLOSE.NOT_IN_PARTY);
  let m;
  do { m = await c[10].next(); assert.equal(m.user_id, 9); } while (m.t === 'jump');
  assert.deepEqual(m, isAt(9, ''));
  c[7].say(at('single_player'));
  assert.deepEqual(await c[10].next(), isAt(7, 'single_player'), 'nothing of 9\'s after it');

  // 10 leaves: the party of one that is left ends, so the leader is out too, told nothing more.
  do { m = await c[7].next(); } while (m.planet !== '');
  await s.call('POST', '/v1/party/leave', 10);
  assert.equal((await c[10].closed()).code, CLOSE.NOT_IN_PARTY);
  assert.equal((await c[7].closed()).code, CLOSE.NOT_IN_PARTY);
  assert.deepEqual(c[7].unread, []);
  assert.equal(s.room.conns.size, 0);
});

test('an account\'s delete closes its connection 4403; the lead passes and the room goes on', async (t) => {
  const s = await start(t);
  await s.party(7, 8, 9);
  const [a, b, c] = [await s.enter(7), await s.enter(8), await s.enter(9)];
  a.say(at('single_player'));
  await b.next();
  await c.next();
  await s.call('DELETE', '/v1/me', 7, { password: 'x' });
  assert.equal((await a.closed()).code, CLOSE.NOT_IN_PARTY);
  assert.deepEqual([await b.next(), await c.next()], [isAt(7, ''), isAt(7, '')]);
  b.say(jump('multiplayer'));
  assert.deepEqual(await c.next(), jumped(8, '', 'multiplayer'));
  assert.equal((await s.connect(7).closed()).code, CLOSE.NOT_IN_PARTY, 'its session outlives it; its party does not');
});

test('two parties never see each other; joining the other one closes the connection 4403, and a new one is in the new room', async (t) => {
  const s = await start(t);
  const [one, two] = [await s.party(7, 8, 9), await s.party(10, 11)];
  assert.notEqual(one, two);
  const [a, b, d, e] = [await s.enter(7), await s.enter(8), await s.enter(10), await s.enter(11)];
  assert.deepEqual([planets(a).map((x) => x[0]), planets(d).map((x) => x[0])], [[7, 8, 9], [10, 11]]);
  a.say(at('options'));
  b.say(jump('multiplayer'));
  d.say(at('single_player'));
  assert.deepEqual(await e.next(), isAt(10, 'single_player'), 'the first it hears');
  assert.deepEqual(await b.next(), isAt(7, 'options'));

  await s.party(10, 8);
  assert.equal(s.reg.partyIdOf(8), two);
  assert.equal((await b.closed()).code, CLOSE.NOT_IN_PARTY);
  assert.deepEqual([await a.next(), await a.next()], [jumped(8, '', 'multiplayer'), isAt(8, '')]);
  const b2 = await s.enter(8);
  assert.deepEqual(planets(b2), [[10, 'single_player'], [11, ''], [8, '']].sort((x, y) => slot(s, x[0]) - slot(s, y[0])));
  b2.say(jump('options'));
  assert.deepEqual([await d.next(), await e.next()], [jumped(8, '', 'options'), jumped(8, '', 'options')]);
  a.say(at('single_player'));
  d.say(at('options'));
  assert.deepEqual(await b2.next(), isAt(10, 'options'), 'nothing of the old party\'s');
});

function slot(s, uid) {
  return s.reg.partyOf(uid).members.find((m) => m.user_id === uid).slot;
}

test('a jump arriving once the member is out, before the registry has told anyone (its sweep still waits on a spawn), is not relayed', async (t) => {
  const s = await start(t);
  await s.party(7, 8, 9);
  const [a, b, c] = [await s.enter(7), await s.enter(8), await s.enter(9)];
  b.say(at('options'));
  await a.next();
  await c.next();

  // 8 has been away long enough to be kicked. The sweep that does it then starts a stranger's server, and its port test
  // does not end until it is let: the registry's onParty is still to come.
  s.advance((DEFAULT_AWAY_KICK_SEC + 1) * 1000);
  s.polled(7, 9);
  for (const p of ENV.GAME_PORTS) s.host.busy.add(p);
  assert.equal((await s.reg.join(player())).result, 'queued');
  let free;
  s.host.portFree = () => new Promise((resolve) => { free = () => resolve(false); });
  const sweep = s.reg.sweep();
  while (!free) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.reg.partyIdOf(8), null);
  assert.ok(s.room.conns.has(8), 'the room has not heard yet');

  b.say(jump('multiplayer'));
  assert.equal((await b.closed()).code, CLOSE.NOT_IN_PARTY);
  assert.deepEqual([await a.next(), await c.next()], [isAt(8, ''), isAt(8, '')], 'gone, and no jump before it');
  a.say(at('options'));
  assert.deepEqual(await c.next(), isAt(7, 'options'));
  s.host.portFree = async () => false;
  free();
  await sweep;
});

test('4400 for a message that can\'t be read or is too big, however it is; an unknown type or field is ignored; the others go on', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const a = await s.enter(7);
  const bad = {
    'not JSON': 'jump!', 'an empty message': '', 'a number': '7', null: 'null', 'an array': '[{"t":"at","planet":"options"}]',
    'no type': '{}', 'a type that is no string': '{"t":1}', 'at with no planet': at(undefined), 'planet ""': at(''),
    'jump with a planet but no to': { t: 'jump', planet: 'options' }, 'a capital': jump('Options'), 'a long id': jump('x'.repeat(33)),
    'an id with a newline': jump('options\n'), 'an object for an id': jump({ a: 1 }), binary: Buffer.from('{"t":"at","planet":"options"}'),
    'over the limit': JSON.stringify({ ...at('options'), pad: 'x'.repeat(MESSAGE_MAX) }), 'far over it': 'x'.repeat(1 << 20),
  };
  for (const [what, m] of Object.entries(bad)) {
    s.advance(60 * 1000); // connects a minute
    const c = await s.enter(8);
    c.say(m);
    assert.equal((await c.closed()).code, CLOSE.UNREADABLE, what);
    assert.ok(!s.room.conns.has(8), what);
  }
  s.advance(60 * 1000);
  const pieces = await s.enter(8);
  for (let i = 0; i < 5; i++) pieces.ws.send('x'.repeat(MESSAGE_MAX / 4), { fin: false });
  assert.equal((await pieces.closed()).code, CLOSE.UNREADABLE, 'over the limit in pieces');
  const c8 = await s.enter(8);
  c8.ws._socket.write(Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xc3, 0x28]));
  assert.equal((await c8.closed()).code, CLOSE.UNREADABLE, 'text that is not UTF-8');
  const broken = await s.enter(8);
  broken.ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  assert.equal((await broken.closed()).code, CLOSE.UNREADABLE, 'no WebSocket frame at all');

  const b = await s.enter(8);
  b.say({ t: 'emote', id: 'wave' });
  b.say({ ...at('options'), pad: 'y'.repeat(MESSAGE_MAX - JSON.stringify({ ...at('options'), pad: '' }).length) });
  b.say({ ...jump('multiplayer'), user_id: 7, from: 'single_player', hat: true });
  assert.deepEqual([await a.next(), await a.next()], [isAt(8, 'options'), jumped(8, 'options', 'multiplayer')],
    'the first of anything 7 heard: no bad message was relayed, exactly the limit is, and nothing a client adds is');
});

test('a flood: a burst, then so many a second; the rest is dropped and logged once a minute', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8);
  const [a, b] = [await s.enter(7), await s.enter(8)];
  const flood = async (n, from) => {
    for (let i = 0; i < n; i++) b.say(jump(`p${from + i}`));
    b.ws.ping();
    await within(new Promise((resolve) => b.ws.once('pong', resolve)), 'pong');
  };
  await flood(500, 0);
  for (let i = 0; i < BURST; i++) assert.equal((await a.next()).to, `p${i}`);
  assert.deepEqual(a.unread, []);
  s.advance(1000);
  await flood(500, 1000);
  for (let i = 0; i < PER_SEC; i++) assert.equal((await a.next()).to, `p${1000 + i}`);
  const drops = () => s.logger.lines.filter((l) => l.startsWith(`[room] ${id}: 8 sends too much`));
  assert.equal(drops().length, 1);
  s.advance(DROP_LOG_MS);
  await flood(BURST + 1, 2000);
  assert.deepEqual(drops().map((l) => Number(/; (\d+) message/.exec(l)[1])), [1, (500 - BURST - 1) + (500 - PER_SEC) + 1]);
  assert.equal((await a.next()).to, 'p2000');
  assert.ok(s.room.conns.has(8), 'and it is still connected');
});

test(`4429: over ${CONNECTS_PER_MIN} connects a minute by one account; the connection it has stays, and no other account pays for it`, async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  let b;
  for (let i = 0; i < CONNECTS_PER_MIN; i++) b = await s.enter(8);
  for (let i = 0; i < 3; i++) assert.equal((await s.connect(8).closed()).code, CLOSE.TOO_MANY);
  const a = await s.enter(7);
  a.say(at('options'));
  assert.deepEqual(await b.next(), isAt(7, 'options'));
  s.advance(60 * 1000);
  await s.enter(8);
});

test('a client that misses two pongs, or answers them but does not read, is cut, and the others hear the ship go', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8, 9);
  const a = await s.enter(7);
  const mute = await s.enter(8, { autoPong: false });
  mute.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'));
  const answered = () => within(new Promise((resolve) => s.room.conns.get(7).ws.once('pong', resolve)), 'pong');
  for (let i = 0; i < MISSED_PONGS; i++) {
    const p = answered();
    s.room.ping();
    await p;
    assert.ok(s.room.conns.has(8));
  }
  s.room.ping();
  assert.deepEqual(await a.next(), isAt(8, ''));
  assert.equal((await mute.closed()).code, 1006);
  assert.ok(s.room.conns.has(7), 'one that answers stays');
  assert.ok(s.logger.lines.includes(`[room] ${id}: 8 gone (no pong)`));

  const deaf = await s.enter(9);
  deaf.say(at('options'));
  assert.deepEqual(await a.next(), isAt(9, 'options'));
  Object.defineProperty(s.room.conns.get(9).ws, 'bufferedAmount', { get: () => BUFFERED_MAX + 1 });
  a.say(jump('multiplayer'));
  assert.equal((await deaf.closed()).code, 1006);
  assert.deepEqual(await a.next(), isAt(9, ''));
  assert.ok(s.logger.lines.includes(`[room] ${id}: 9 gone (not reading)`));
});

test('any other upgrade is refused and the listener serves on; the path without an upgrade is 404, as any unknown route', async (t) => {
  const s = await start(t);
  const raw = (head) => within(new Promise((resolve, reject) => {
    const sock = net.connect(s.server.address().port, '127.0.0.1', () => sock.write(`${head}\r\nHost: x\r\n\r\n`));
    let text = '';
    sock.on('data', (d) => { text += d; });
    sock.on('close', () => resolve(text));
    sock.on('error', reject);
  }), 'answer');
  const upgrade = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==';
  assert.match(await raw(`GET /v1/me/social HTTP/1.1\r\n${upgrade}`), /^HTTP\/1\.1 400 /);
  assert.match(await raw(`GET / HTTP/1.1\r\n${upgrade}`), /^HTTP\/1\.1 400 /);
  assert.match(await raw(`GET ${ROOM_PATH} HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: h2c`), /^HTTP\/1\.1 400 /);
  assert.match(await raw(`POST ${ROOM_PATH} HTTP/1.1\r\nContent-Length: 0\r\n${upgrade}`), /^HTTP\/1\.1 405 /);
  const r = await fetch(`http://${s.host1}${ROOM_PATH}`, { headers: { 'X-RJ-Api': '1', 'X-RJ-Env': 'dev', 'X-RJ-Build': '1' } });
  assert.deepEqual([r.status, (await r.json()).error.code], [404, 'VALIDATION']);
});

test('the brain stopping: 1012 to everyone, no new connection, and it does not wait on a client that never answers', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const [a, b] = [await s.enter(7), await s.enter(8)];
  b.ws.pause();
  const began = Date.now();
  const down = s.room.shutdown();
  assert.equal((await a.closed()).code, CLOSE.RESTART);
  await assert.rejects(s.connect(7).opened(), /503/);
  await down;
  assert.ok(Date.now() - began < 2500, `${Date.now() - began} ms`);
  assert.deepEqual(a.unread, [], 'nobody is told anyone\'s ship went');
  b.ws.resume();
  assert.equal((await b.closed()).code, CLOSE.RESTART);
});

test('a signal closes the room first, then ends the process as the signal does', async () => {
  const child = spawn(process.execPath, ['-e', `
    const { closeRoomOnSignal } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'app.js'))});
    closeRoomOnSignal({ shutdown: async () => { await new Promise((r) => setTimeout(r, 50)); console.log('closed'); } });
    setInterval(() => {}, 1000);
    console.log('up');
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
    if (out === 'up\n') child.kill('SIGINT');
  });
  const [code, sig] = await within(new Promise((resolve) => child.on('close', (...x) => resolve(x))), 'exit');
  assert.deepEqual([out, code, sig], ['up\nclosed\n', null, 'SIGINT']);
});
