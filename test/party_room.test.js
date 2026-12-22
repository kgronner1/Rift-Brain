'use strict';
// RJ 614: the party room (GET /v1/party/room as a WebSocket, social/partyRoom.js) over a real listener with real `ws`
// clients, no database: what a member hears on connecting and of each other's `at` and `jump`; every close code; members
// taken out by LEAVE, KICK, the party's end, another party and an account's delete; a member taken out while the
// registry is still busy; two parties; the newest connection; messages that can't be read, are too big or too many;
// connects a minute; missed pongs; a session that runs out; a client that does not read, or never answers a close; the
// brain's stop. The room is wired as the brain wires it (app.js startPartyRoom()). That nothing comes is always shown by
// what comes next: a message sent after it arrives first.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocket } = require('ws');
const { createPublicApp, startPartyRoom } = require('../src/app');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const {
  ROOM_PATH, CLOSE, MESSAGE_MAX, BURST, PER_SEC, DROP_LOG_MS, DROPPED_MAX, CONNECTS_PER_MIN, PING_MS, MISSED_PONGS,
  BUFFERED_MAX, CLOSE_WAIT_MS,
} = require('../src/social/partyRoom');
const { DEFAULT_AWAY_KICK_SEC } = require('../src/match/registry');
const { SESSION_KEY, JOIN_KEY, FP_A, ENV, makeRegistry, player, quietLogger } = require('./match_fixture');
const { fakeFriends } = require('./friends_fixture');

// Under CLOSE_WAIT_MS, so nothing that only comes when a silent client is cut passes for prompt.
const WAIT_MS = 3000;
// The real ones: some tests mock the timers.
const timers = { set: setTimeout, clear: clearTimeout };

function within(promise, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = timers.set(() => reject(new Error(`no ${what} within ${WAIT_MS} ms`)), WAIT_MS); });
  return Promise.race([promise, late]).finally(() => timers.clear(timer));
}

async function until(what, fn) {
  for (const end = Date.now() + WAIT_MS; !fn();) {
    if (Date.now() > end) throw new Error(`not ${what} within ${WAIT_MS} ms`);
    await new Promise((resolve) => setImmediate(resolve));
  }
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

// A client that does only what it is told: it answers no ping and no close, and never hangs up. frame() sends one;
// next() is the brain's next frame, {op, text, code}; ended: the brain has ended the TCP connection.
function rawClient(port, authorization) {
  const sock = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }, () => sock.write(`GET ${ROOM_PATH} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n`
    + `Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: ${authorization}\r\n\r\n`));
  let buf = Buffer.alloc(0);
  let open = false;
  const got = [];
  const waiting = [];
  const c = { sock, ended: false };
  sock.on('error', () => {});
  sock.on('end', () => { c.ended = true; });
  sock.on('close', () => { c.ended = true; });
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!open) {
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      open = true;
      buf = buf.subarray(i + 4);
    }
    while (buf.length >= 2) {
      const long = buf[1] === 126;
      const from = long ? 4 : 2;
      const len = long && buf.length >= 4 ? buf.readUInt16BE(2) : buf[1];
      if (buf.length < from + len) return;
      const body = buf.subarray(from, from + len);
      const f = { op: buf[0] & 15, text: body.toString() };
      if (f.op === 8) f.code = body.readUInt16BE(0);
      buf = buf.subarray(from + len);
      if (waiting.length) waiting.shift()(f);
      else got.push(f);
    }
  });
  c.next = () => (got.length ? Promise.resolve(got.shift()) : within(new Promise((resolve) => waiting.push(resolve)), 'frame'));
  c.frame = (op, body = '') => {
    const b = Buffer.from(body);
    sock.write(Buffer.concat([Buffer.from([0x80 | op, 0x80 | b.length, 0, 0, 0, 0]), b]));
  };
  c.say = (m) => c.frame(1, JSON.stringify(m));
  return c;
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
  const app = createPublicApp(null, { v1: { env: ENV, remote, now, match: m.reg, friendStore: accounts, accountStore: accounts } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  // The process whose signals the room listens for, so a test can send one.
  const proc = Object.assign(new EventEmitter(), { pid: 4242, killed: [], kill(...x) { proc.killed.push(x); } });
  const room = startPartyRoom(server, { env: ENV, config: () => m.view, match: m.reg, now, logger, proc });
  const clients = [];
  t.after(() => {
    room.stop();
    for (const c of clients) (c.ws ? c.ws.terminate() : c.sock.destroy());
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
  // rawClient() with <uid>'s session (none: a refused one).
  const raw = (uid) => {
    const c = rawClient(server.address().port, uid ? `Bearer ${session(uid)}` : 'Bearer nonsense');
    clients.push(c);
    return c;
  };
  const enterRaw = async (uid) => {
    const c = raw(uid);
    assert.match((await c.next()).text, /^{"t":"room"/);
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
  return { ...m, room, server, host1, proc, session, open, connect, enter, raw, enterRaw, call, polled, party };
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

test('a connection the brain has replaced still sends: nothing of it counts', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const [a, old] = [await s.enter(7), await s.enterRaw(8)];
  old.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'));
  const b = await s.enter(8);
  assert.deepEqual(await a.next(), isAt(8, ''));
  assert.equal((await old.next()).code, CLOSE.REPLACED);
  old.say(jump('single_player'));
  old.say(at('single_player'));
  old.frame(8, Buffer.from([0x03, 0xe8]));
  await until('ended', () => old.ended);
  b.say(jump('multiplayer'));
  assert.deepEqual(await a.next(), jumped(8, '', 'multiplayer'));
});

test('a member is off the menu once their close frame arrives, however long their end of the connection stays up', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8);
  const [a, b] = [await s.enter(7), await s.enterRaw(8)];
  b.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'));
  b.frame(8, Buffer.from([0x03, 0xe9]));
  assert.deepEqual(await a.next(), isAt(8, ''));
  assert.ok(s.logger.lines.includes(`[room] ${id}: 8 gone (closed 1001)`));
  assert.ok(!s.room.conns.has(8));
});

test('wired as the brain wires it: a silent member who is kicked is closed at once, by the registry\'s word alone', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }); // no ping comes
  const s = await start(t);
  await s.party(7, 8, 9);
  const [a, b] = [await s.enter(7), await s.enter(8)];
  assert.equal((await s.reg.kickParty(7, 8)).result, 'ok');
  assert.equal((await b.closed()).code, CLOSE.NOT_IN_PARTY);
  assert.ok(s.room.conns.has(a.room.members[0].user_id));
});

test('start() pings every PING_MS, once however often it is called; stop() ends it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = await start(t);
  await s.party(7, 8);
  const [a, b] = [await s.enter(7), await s.enter(8)];
  let pings = 0;
  a.ws.on('ping', () => { pings++; });
  let n = 0;
  // What reached a before this: b's word comes after it.
  const heard = async () => {
    b.say(at(`p${++n}`));
    assert.deepEqual(await a.next(), isAt(8, `p${n}`));
    return pings;
  };
  t.mock.timers.tick(PING_MS - 1);
  assert.equal(await heard(), 0);
  t.mock.timers.tick(1);
  assert.equal(await heard(), 1);
  s.room.start();
  t.mock.timers.tick(PING_MS);
  assert.equal(await heard(), 2);
  s.room.stop();
  t.mock.timers.tick(PING_MS * (MISSED_PONGS + 2));
  assert.equal(await heard(), 2);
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

test('a client that never answers a close is cut after CLOSE_WAIT_MS', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const b = await s.enterRaw(8);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await s.reg.leaveParty(8);
  assert.equal((await b.next()).code, CLOSE.NOT_IN_PARTY);
  t.mock.timers.tick(CLOSE_WAIT_MS - 1);
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(b.ended, false);
  t.mock.timers.tick(1);
  await until('cut', () => b.ended);
});

test('a refused client that goes on to send a broken frame costs only its own connection', async (t) => {
  const s = await start(t);
  const c = s.raw(null);
  assert.equal((await c.next()).code, CLOSE.NO_SESSION);
  c.sock.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await until('ended', () => c.ended);
  await s.party(7, 8);
  await s.enter(7);
});

test('4401 at the first ping after the session has run out; a refreshed one connects again', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const a = await s.enter(7);
  const b = s.open({ Authorization: `Bearer ${s.session(8, { ttlSec: 60 })}` });
  await b.next();
  s.advance(59 * 1000);
  s.room.ping();
  b.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'), 'still in its session');
  s.advance(1000);
  b.say(at('multiplayer'));
  assert.deepEqual(await a.next(), isAt(8, 'multiplayer'), 'not before the ping');
  s.room.ping();
  assert.deepEqual(await b.closed(), { code: CLOSE.NO_SESSION, reason: 'AUTH_EXPIRED' });
  assert.deepEqual(await a.next(), isAt(8, ''));
  await s.enter(8);
});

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

test('4400 for a message that can\'t be read or is too big, however it is; an unknown type or field, and a planet that is no id, are ignored; the others go on', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const a = await s.enter(7);
  const bad = {
    'not JSON': 'jump!', 'an empty message': '', 'a number': '7', null: 'null', 'an array': '[{"t":"at","planet":"options"}]',
    'no type': '{}', 'a type that is no string': '{"t":1}', binary: Buffer.from('{"t":"at","planet":"options"}'),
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
  for (const m of [at(undefined), at(''), { t: 'jump', planet: 'options' }, jump('Options'), jump('x'.repeat(33)), jump('options\n'), jump({ a: 1 }), jump(7)]) b.say(m);
  b.say({ ...at('options'), pad: 'y'.repeat(MESSAGE_MAX - JSON.stringify({ ...at('options'), pad: '' }).length) });
  b.say({ ...jump('multiplayer'), user_id: 7, from: 'single_player', hat: true });
  assert.deepEqual([await a.next(), await a.next()], [isAt(8, 'options'), jumped(8, 'options', 'multiplayer')],
    'the first of anything 7 heard: no bad message was relayed, exactly the limit is, and nothing a client adds is');
});

test('a flood: a burst, then so many a second; the rest is dropped and logged once a minute', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8);
  const [a, b] = [await s.enter(7), await s.enter(8)];
  const conn = s.room.conns.get(8);
  let dropped = 0;
  // <n> jumps at once, of which <let> get through.
  const flood = async (n, from, let_) => {
    for (let i = 0; i < n; i++) b.say(jump(`p${from + i}`));
    dropped += n - let_;
    await until('all heard', () => conn.dropped === dropped);
    for (let i = 0; i < let_; i++) assert.equal((await a.next()).to, `p${from + i}`);
    assert.deepEqual(a.unread, []);
  };
  await flood(200, 0, BURST);
  s.advance(1000);
  await flood(200, 1000, PER_SEC);
  const drops = () => s.logger.lines.filter((l) => l.startsWith(`[room] ${id}: 8 sends too much`)).map((l) => Number(/; (\d+) dropped/.exec(l)[1]));
  assert.deepEqual(drops(), [1]);
  s.advance(DROP_LOG_MS);
  await flood(BURST + 1, 2000, BURST);
  assert.deepEqual(drops(), [1, dropped]);
  assert.ok(s.room.conns.has(8), 'and it is still connected');
});

test('4429 once DROPPED_MAX were dropped, pings and pongs nobody asked for counted with the messages; ones within the rate are answered', async (t) => {
  const s = await start(t);
  const id = await s.party(7, 8);
  const a = await s.enter(7);
  const text = JSON.stringify(at('options'));
  const kinds = { messages: (c) => c.frame(1, text), pings: (c) => c.frame(9, 'x'), pongs: (c) => c.frame(10) };
  for (const [what, send] of Object.entries(kinds)) {
    s.advance(60 * 1000); // connects a minute
    const b = await s.enterRaw(8);
    const conn = s.room.conns.get(8);
    for (let i = 0; i < BURST + DROPPED_MAX - 1; i++) send(b);
    await until(`all ${what} heard`, () => conn.dropped === DROPPED_MAX - 1);
    if (what === 'pings') for (let i = 0; i < BURST; i++) assert.deepEqual(await b.next(), { op: 10, text: 'x' });
    assert.ok(s.room.conns.has(8), what);
    send(b);
    const last = await b.next();
    assert.deepEqual([last.op, last.code], [8, CLOSE.TOO_MANY], `${what}: closed, and nothing else was answered`);
    assert.ok(!s.room.conns.has(8), what);
  }
  assert.equal(s.logger.lines.filter((l) => l === `[room] ${id}: 8 gone (4429 flooding)`).length, 3);
  for (let i = 0; i < BURST; i++) assert.deepEqual(await a.next(), isAt(8, 'options'));
  assert.deepEqual(await a.next(), isAt(8, ''));
});

test('ten quick laps from the menu to a run and back within a minute: every connect is taken', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  for (let lap = 0; lap < 10; lap++) {
    const c = await s.enter(8);
    c.ws.close(1000);
    await c.closed();
    s.advance(5 * 1000);
  }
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
  assert.equal(s.room.conns.get(7).tokens, BURST, 'an answer asked for costs nothing');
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

test('the brain stopped by a signal: 1012 to everyone, no new connection, and it does not wait on a client that never answers', async (t) => {
  const s = await start(t);
  await s.party(7, 8);
  const [b, a] = [await s.enterRaw(8), await s.enter(7)];
  b.say(at('options'));
  assert.deepEqual(await a.next(), isAt(8, 'options'));
  a.say(at('options'));
  assert.equal((await b.next()).op, 1);
  const began = Date.now();
  s.proc.emit('SIGTERM');
  assert.equal((await a.closed()).code, CLOSE.RESTART);
  assert.deepEqual(a.unread, [], 'nobody is told anyone\'s ship went');
  await assert.rejects(s.connect(7).opened(), /503/);
  assert.equal((await b.next()).code, CLOSE.RESTART, 'nor b');
  await until('ended', () => s.proc.killed.length);
  assert.deepEqual(s.proc.killed, [[s.proc.pid, 'SIGTERM']], 'the signal raised again, once the room is closed');
  assert.ok(Date.now() - began < 2500, `${Date.now() - began} ms`);
  await until('cut', () => b.ended);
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
