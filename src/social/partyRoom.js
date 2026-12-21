'use strict';
// The party room (RJ 614; README, "The party room (RJ 614)"): GET /v1/party/room upgraded to a WebSocket, held by each
// party member while they are on the main menu. It says which menu planet every member's ship is at, and relays each
// jump to the others as it is made. A relay and nothing more: who is in the party is the registry's (match/registry.js),
// a planet's id means nothing here, and no message touches the database.
//
// - A connection is one account's, for the party they were in when it opened (<party>). It ends when they are no longer
//   in that party, whatever took them out of it (the registry's onParty: partyChanged()); joining another party at once
//   closes it too (gap-fill: a client opens a new one for its new party). Each account has one: a newer one replaces it.
// - Where a member's ship is is kept on their connection (`planet`, "" until they say), so it goes with it: "" is "not
//   on the menu", for one not connected and for one who has said nothing yet (a replacement included).
// - Membership is read again at every message, not only when the registry tells: a member taken out while one of its
//   operations is still running (a spawn) is heard no more, and hears no more.
// - The session is checked when the connection opens, not after (gap-fill: as a held poll's is), and neither are the
//   client headers' gates (gap-fill: being in a party took /v1 calls that passed them).
// - A client that breaks the rules loses its own connection, never the process or another party's: sizes are bounded
//   before a message is read (MESSAGE_MAX), messages by a token bucket, what waits to be sent by BUFFERED_MAX, and
//   ws itself bounds pings (maxPendingAutoPongs) and fragments.

const { WebSocket, WebSocketServer } = require('ws');
const log = require('../log');
const { readSession } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');

const ROOM_PATH = '/v1/party/room';
// The close codes, in the range left to applications but for RESTART, the protocol's "service restart". The client
// acts on the number; the reason beside it is for people.
const CLOSE = Object.freeze({
  UNREADABLE: 4400, NO_SESSION: 4401, NOT_IN_PARTY: 4403, OFF: 4404, REPLACED: 4409, TOO_MANY: 4429, RESTART: 1012,
});
const MESSAGE_MAX = 256;
const PLANET_RE = /^[a-z0-9_]{1,32}$/;
// A connection's messages: a burst, then so many a second. The rest are dropped, and logged once a minute.
const BURST = 20;
const PER_SEC = 10;
const DROP_LOG_MS = 60 * 1000;
const CONNECTS_PER_MIN = 4;
const PING_MS = 20 * 1000;
const MISSED_PONGS = 2;
// What a client that answers pings but does not read may leave waiting. A jump is some 70 bytes, so this is far more than
// a slow connection ever has.
const BUFFERED_MAX = 64 * 1024;
// How long a client has to answer a close, and all of them to hear that the brain is stopping.
const CLOSE_WAIT_MS = 5000;
const SHUTDOWN_WAIT_MS = 1000;

// ws closes a connection by itself for a frame it refuses, before anyone here hears of it: 1002 broken, 1007 not UTF-8,
// 1008 in too many pieces, 1009 over maxPayload. The contract has one code for a message that can't be read.
const REFUSED_BY_WS = [1002, 1007, 1008, 1009];

class RoomSocket extends WebSocket {
  close(code, reason) {
    super.close(REFUSED_BY_WS.includes(code) ? CLOSE.UNREADABLE : code, reason);
  }
}

// A client's message: {t, planet} for an `at` or a `jump`, {t} for a type this brain does not know (ignored: a newer
// client's), or null when it can't be read. An `at` or a `jump` without a planet's id can't be (gap-fill).
function readMessage(data, isBinary) {
  if (isBinary) return null;
  let m;
  try {
    m = JSON.parse(data.toString('utf8'));
  } catch (e) {
    return null;
  }
  if (m === null || typeof m !== 'object' || typeof m.t !== 'string') return null;
  if (m.t !== 'at' && m.t !== 'jump') return { t: m.t };
  const planet = m.t === 'at' ? m.planet : m.to;
  return typeof planet === 'string' && PLANET_RE.test(planet) ? { t: m.t, planet } : null;
}

// env: {ENV, SESSION_KEY}. config: () => the remote config view. match: the registry ({partyIdOf, partyMembers}).
// attach(server) takes the public listener's upgrades; partyChanged goes to the registry's onParty.
function createPartyRoom({ env, config, match, now = () => Date.now(), logger = log, limiter = createRateLimiter({ now }) }) {
  // uid -> {uid, party, ws, planet, tokens, countedAt, dropped, toldAt, missed}: the connections that are in a room.
  const conns = new Map();
  let pingTimer = null;

  // noServer with a path: ws answers any other upgrade 400, which the listener would otherwise leave hanging.
  const wss = new WebSocketServer({
    noServer: true, path: ROOM_PATH, WebSocket: RoomSocket, maxPayload: MESSAGE_MAX, closeTimeout: CLOSE_WAIT_MS,
  });

  // The party's own flags count too: parties are off with either (match/registry.js partiesOn()).
  function roomOn() {
    const f = config().flags;
    return f.party_room === true && f.parties === true && f.friends === true;
  }

  // --- sending -----------------------------------------------------------------------------------------------------

  function send(conn, text) {
    if (conn.ws.bufferedAmount > BUFFERED_MAX) cut(conn, 'not reading');
    else conn.ws.send(text);
  }

  // To every other member of <conn>'s party who is connected, as the party is now.
  function tellMates(conn, message) {
    const text = JSON.stringify(message);
    for (const uid of match.partyMembers(conn.party)) {
      const c = conns.get(uid);
      if (c && c !== conn && c.party === conn.party) send(c, text);
    }
  }

  // --- the end of a connection -------------------------------------------------------------------------------------

  // <conn> is over, whoever ended it: forgotten, and its party told that the ship has gone from the menu. Only once.
  function gone(conn, why) {
    if (conns.get(conn.uid) !== conn) return;
    conns.delete(conn.uid);
    logger.info(`[room] ${conn.party}: ${conn.uid} gone (${why})`);
    if (conn.planet !== '') tellMates(conn, { t: 'at', user_id: conn.uid, planet: '' });
  }

  function drop(conn, code, why) {
    gone(conn, `${code} ${why}`);
    conn.ws.close(code, why);
  }

  // Without a goodbye: a client that would not hear it.
  function cut(conn, why) {
    gone(conn, why);
    conn.ws.terminate();
  }

  // Whether <conn> may still be here; closes it when not.
  function mayStay(conn) {
    if (!roomOn()) drop(conn, CLOSE.OFF, 'the party room is off');
    else if (match.partyIdOf(conn.uid) !== conn.party) drop(conn, CLOSE.NOT_IN_PARTY, 'no longer in the party');
    else return true;
    return false;
  }

  // --- connecting --------------------------------------------------------------------------------------------------

  // The handshake is always completed, and a refusal closes with its code: a Godot client can't read an HTTP refusal.
  function connect(ws, req) {
    // ws closes the connection itself on every error it raises; one with no listener would be an uncaught exception.
    ws.on('error', () => {});
    const refuse = (code, why, uid = '-') => {
      logger.info(`[room] ${uid} refused (${code} ${why})`);
      ws.close(code, why);
    };
    const { session, code } = readSession(req.headers.authorization, { keyHex: env.SESSION_KEY, serverEnv: env.ENV, nowMs: now() });
    if (!session) return refuse(CLOSE.NO_SESSION, code);
    const { uid } = session;
    if (!roomOn()) return refuse(CLOSE.OFF, 'the party room is off', uid);
    if (!limiter.hit('party-room-uid', String(uid), CONNECTS_PER_MIN).ok) return refuse(CLOSE.TOO_MANY, 'too many connects', uid);
    const party = match.partyIdOf(uid);
    if (!party) return refuse(CLOSE.NOT_IN_PARTY, 'not in a party', uid);

    const older = conns.get(uid);
    if (older) drop(older, CLOSE.REPLACED, 'a newer connection');
    const conn = {
      uid, party, ws, planet: '', tokens: BURST, countedAt: now(), dropped: 0, toldAt: -Infinity, missed: 0,
    };
    conns.set(uid, conn);
    ws.on('message', (data, isBinary) => hear(conn, data, isBinary));
    ws.on('pong', () => { conn.missed = 0; });
    ws.on('error', (e) => gone(conn, `${CLOSE.UNREADABLE} ${e.message}`));
    ws.on('close', (c) => gone(conn, `closed ${c}`));
    logger.info(`[room] ${party}: ${uid} connected`);
    const members = match.partyMembers(party).map((u) => {
      const c = conns.get(u);
      return { user_id: u, planet: c && c.party === party ? c.planet : '' };
    });
    send(conn, JSON.stringify({ t: 'room', members }));
  }

  // --- a client's messages -----------------------------------------------------------------------------------------

  function withinRate(conn) {
    const t = now();
    conn.tokens = Math.min(BURST, conn.tokens + (Math.max(0, t - conn.countedAt) * PER_SEC) / 1000);
    conn.countedAt = t;
    if (conn.tokens >= 1) {
      conn.tokens -= 1;
      return true;
    }
    conn.dropped++;
    if (t - conn.toldAt >= DROP_LOG_MS) {
      logger.warn(`[room] ${conn.party}: ${conn.uid} sends too much; ${conn.dropped} message(s) dropped since the last such line`);
      conn.toldAt = t;
      conn.dropped = 0;
    }
    return false;
  }

  function hear(conn, data, isBinary) {
    // What was on its way when the connection was closed from here still arrives.
    if (conns.get(conn.uid) !== conn || !mayStay(conn) || !withinRate(conn)) return;
    const m = readMessage(data, isBinary);
    if (!m) {
      drop(conn, CLOSE.UNREADABLE, 'unreadable message');
      return;
    }
    if (!m.planet) return;
    const from = conn.planet;
    conn.planet = m.planet;
    if (m.t === 'at') {
      tellMates(conn, { t: 'at', user_id: conn.uid, planet: m.planet });
      return;
    }
    logger.debug(`[room] ${conn.party}: ${conn.uid} jumps ${from || '""'} -> ${m.planet}`);
    tellMates(conn, { t: 'jump', user_id: conn.uid, from, to: m.planet });
  }

  // --- what happens elsewhere --------------------------------------------------------------------------------------

  // These players' parties may have changed (the registry's onParty): whoever is out of theirs is closed.
  function partyChanged(uids) {
    for (const uid of uids) {
      const conn = conns.get(uid);
      if (conn) mayStay(conn);
    }
  }

  // Every PING_MS: a flag turned off closes every room, a client that has missed MISSED_PONGS is cut, the rest are
  // pinged.
  function ping() {
    for (const conn of [...conns.values()]) {
      if (!mayStay(conn)) continue;
      if (conn.missed >= MISSED_PONGS) {
        cut(conn, 'no pong');
        continue;
      }
      conn.missed++;
      conn.ws.ping();
    }
  }

  function stop() {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
  }

  // The brain is stopping: everyone is told RESTART, no new connection is taken (503), and what has not closed within
  // SHUTDOWN_WAIT_MS is cut.
  async function shutdown() {
    stop();
    if (conns.size) logger.info(`[room] the brain is stopping: closing ${conns.size} connection(s)`);
    conns.clear();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
      wss.close(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const ws of wss.clients) ws.close(CLOSE.RESTART, 'the brain is restarting');
    });
    for (const ws of wss.clients) ws.terminate();
  }

  return {
    // The public listener's upgrades, all of them: any but ROOM_PATH's is refused.
    attach(server) {
      server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, connect));
    },
    partyChanged, ping, stop, shutdown,
    start() {
      if (!pingTimer) pingTimer = setInterval(ping, PING_MS);
    },
    // Tests and diagnostics.
    get conns() { return conns; },
  };
}

module.exports = {
  createPartyRoom, ROOM_PATH, CLOSE, MESSAGE_MAX, BURST, PER_SEC, DROP_LOG_MS, CONNECTS_PER_MIN, PING_MS, MISSED_PONGS,
  BUFFERED_MAX,
};
