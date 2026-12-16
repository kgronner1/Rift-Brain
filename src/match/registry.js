'use strict';
// The lobby registry of a new environment (spec M4; the legacy brain keeps match/lobbies.js). In process memory,
// keyed by a random lobby_id:
//   { id, wire, fp, port, pid, state, privateCode, seats: seat -> {uid, status: reserved|seated, expiresAt}, bots,
//     lastHeartbeat, adopted, everSeated, admitsSpectators, mode, arena, joinPolicy, ref }
// and the lobby-wait queue (the `lobby` kind of spec 4.2's `queued`), FIFO in insertion order.
//
// Spectating (RJ 539): a game server whose heartbeat says admits_spectators: true takes a joiner mid-match (INGAME or
// POSTGAME) as a spectator, who gets a ship at the next PREGAME; an older server refuses a mid-match handshake
// (MATCH_IN_PROGRESS) and never sends the field. So a lobby is *seatable* in PREGAME, or in INGAME or POSTGAME while
// its latest heartbeat says admits_spectators: true; never while BOOTING (seatable()).
// - A code join, an invite, a follower and the lobby wait take a seat in a seatable lobby with room. LOBBY_FULL is
//   still only a full PREGAME's answer: a full running lobby, or one whose server does not admit spectators, is waited
//   on (a seat that opens there, or its next PREGAME).
// - A spectator holds its seat as a player does: its token reserves it, player-joined seats it, and the heartbeat's
//   players lists it.
// - Quickplay takes the fullest public PREGAME lobby with room, else the fullest seatable POSTGAME one (it plays
//   sooner), else the fullest seatable INGAME one; a running lobby only while a human holds a seat there (one with none
//   is about to end). It spawns only for the players none of them has room for.
//
// Invite links (RJ 458; Wobble Planet specs/invite-links.md, 2.3): join_user joins the inviter wherever they hold a
// seat, else waits for them as a `follow` ticket (the queue's second kind here):
// - The inviter's seat is their reservation if they hold one (a join gives up the others), else a seat they took.
// - Seated in a seatable lobby of the caller's (wire, fp) with room: a seat, as join_private gives. Not seatable
//   (booting, or mid-match on a server that does not admit spectators) or full: the lobby wait, which for an invite
//   (gap-fill) waits while the lobby is full in PREGAME too, rather than failing LOBBY_FULL as a code join's does
//   (spec 1 and 2.3: "full" means the next seat or the next PREGAME).
// - No seat: a follow ticket, for followWindowMs (600 s; FOLLOW_WINDOW_SEC). The moment the inviter holds a seat its
//   live followers are seated there while it is seatable with room, FIFO, and the rest turn into the lobby wait above;
//   a follower on another protocol is told LOBBY_WRONG_VERSION. Followers of a follower come along the same way. A
//   window that ends with no seat answers FOLLOW_TIMEOUT. An inviter's deleted account fails its followers with
//   INVITE_INVALID.
// - Every ticket from an invite (a follow, and the lobby wait it starts as or turns into) is dropped unpolled only
//   after a whole window, not a lobby ticket's 60 s: a phone stops polling in the background, and a friend who goes to
//   Messages to say "I'm in" must still be following when they come back. Seated meanwhile, a follower's admitted
//   hold (15 s) lapses and is taken again at the next sweep while the lobby has room (else the lobby wait), so their
//   first poll back collects a seat there.
// - Quickplay counts a player's live followers on their protocol: it places them only in a public lobby with room for
//   1 + followers (at most a whole lobby), and spawns for them as for that many players.
// - Follow tickets wait on a person, not on capacity: they do not count against server.lobby_queue_max.
//
// Friends (RJ 496; Wobble Planet specs/friends.md, 2.2, 2.3): join_user {friend} reaches join() exactly as an invite
// does (the route checks the friendship), and every ticket join_user makes remembers whom it follows (`follows`), so a
// block between the two drops it (dropFollowsBetween). Presence: a player holding a seat (reserved or taken; their
// reservation's lobby if they hold one, as seatLobby picks) is `match` in an INGAME or POSTGAME lobby, else `lobby`
// (PREGAME, and BOOTING, gap-fill: not yet a match). The registry keeps that map and, after every operation that can
// change a seat or a state (everything under the lock, leave() and playerJoined()), tells its presence listeners which
// players' presence changed (onPresence): the social hub wakes their friends' held polls. A hook, not a timer.
//
// Friends' lobbies (RJ 602; Wobble Planet specs/friends.md, 2.8): a heartbeat may name the lobby's game mode, arena and,
// for a private lobby, its join policy (`friends` or `invite_only`; all three optional, an older server sends none). A
// seated player's lobby is described to their friends (lobbyOf(): kind, state, mode, arena, players, bots, access), and
// onPresence also hears a player whose lobby's description changed. A private INVITE ONLY lobby takes a join_user
// {friend} only when a player seated there holds a live in-app invite to the joiner (the route passes them as
// `invitedBy`), else LOBBY_INVITE_ONLY; an invite link, a code (join_private) and a Quickplay lobby are never refused
// for it. A ticket join_user {friend} made is checked again when it would be seated (a follow, the lobby wait), against
// the invites the joiner held when they joined.
//
// Parties (RJ 604 stage 1; Wobble Planet specs/friends.md, 2.9): a follow that stays attached once seated. Membership is
// parties.js's (in memory, a restart ends every party); the registry does the rest, under the lock like every other
// change, and tells its party listeners (onParty) whose party view changed after each operation, as it does presence:
// - joinParty() (POST /v1/party/join) puts a player in the inviter's party, made if there is none with the inviter
//   leading; {party: null} when the inviter's app has not polled with party=1 within the follow window and leads none.
//   PARTY_FULL at 4. Another party's invite leaves the old party first. Nothing under the lock touches the database: the
//   route reads the blocks against the members before (PARTY_UNAVAILABLE) and again after the join (partyMates()),
//   taking the joiner out again when one landed meanwhile.
// - The call: whenever the leader holds a seat, each member who is not there is called, in slot order: a seat is held
//   for them in that lobby for ADMITTED_HOLD_MS, marked `call` (the member's view's `call`). Once per lobby; only on
//   the lobby's protocol, only while it is seatable with room (else as seats open: callParties(), every drain), and
//   only while the member's app is online (gap-fill: a poll or a party call within 40 s, as Quickplay counts them;
//   an away member is called once back, if the lobby still has room). A held seat counts for room but is not where
//   the member is: it is left out of seatLobbies() (so of presence, lobbyOf()'s members, a follow of them and INVITE
//   ONLY's who-is-there) until join_party takes it. A member who already holds a seat or a ticket of their own for that
//   lobby (a join_user lobby wait on their leader) is not called there while they do: one member, one seat.
//   A call in a lobby the leader has left goes. A member seen with the leader counts as called there (gap-fill).
// - join_party: the held seat (kept through join()'s releasePlayer, then a 60 s reservation), else a seat while there
//   is room (gap-fill: ahead of the lobby wait, as calls are), else the lobby wait (kind lobby, a follow window long,
//   marked with the party: it follows the leader to their next lobby, and is seated in slot order there; an admitted
//   seat not yet collected moves too). Never refused for a lobby's policy: its tickets carry no viaFriend. Gap-fill: a
//   party wait follows the leader, so while the leader holds no seat at all it is failed LOBBY_NOT_FOUND ("<NAME> isn't
//   in a lobby right now.") rather than seating the member in the lobby the leader left.
// - Quickplay counts, beside the followers, the leader's members whose app polled (or made a party call) within 40 s on
//   the leader's protocol (seatsFor()).
// - Leaving (LEAVE, a block, the end of a friendship, 600 s unseen, an account's delete): the member's call and their
//   join_party lobby wait go. The leader leaving, or a party left with one member, ends it: every call goes; a lobby
//   wait another member holds stays a plain lobby wait (gap-fill: they were on their way in). flags.parties (or
//   flags.friends) off: no calls, no Quickplay count, and the sweep ends every party.
//
// - Routing: a client on (wire, fp) plays only in (wire, fp) lobbies; manifest.js says which pairs are deployed.
// - A join token reserves a seat for its 60 s; capacity is seated humans (players and spectators) + reservations + bots
//   < 4.
// - A lobby is spawned on a port of GAME_PORTS that no lobby holds and that passes a UDP bind test.
// - A lobby whose server process exits (seen while this brain is its parent) ends at once.
// - Crash loops: CRASH_LOOP_LIMIT lobbies of one (wire, fp) in a row that die before their first heartbeat stop that
//   protocol spawning for CRASH_COOLDOWN_MS; its joins answer SERVER_BEHIND, and the brain logs CRASH LOOP.
// - A lobby with no heartbeat for 45 s is stopped and its port freed. An empty lobby ends after POSTGAME, or after
//   120 s empty in PREGAME (or INGAME).
// - Adoption: a restarted brain spawns nothing for 30 s (joins answer queued), adopts every lobby whose heartbeat
//   verifies under its derived key (the internal API checks the key), then stops any of its own servers (under
//   SERVERS_DIR) that never heartbeated.
// Every clock is `now()` (wall clock), injectable; no timer depends on another.

const crypto = require('crypto');
const log = require('../log');
const { signJoin, deriveLobbyKey, nowSecFrom, JOIN_TTL_SEC } = require('../auth/tokens');
const { routeProtocol, FP_RE } = require('./manifest');
const { serverArgs, childEnv } = require('./host');
const { createParties, MAX_MEMBERS } = require('./parties');

const MAX_PLAYERS = 4;
const BOOT_GRACE_MS = 30 * 1000;
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;
const EMPTY_LOBBY_MS = 120 * 1000;
const SEAT_RESERVATION_MS = JOIN_TTL_SEC * 1000;
// An admitted ticket holds its seat this long for the poll that collects the token.
const ADMITTED_HOLD_MS = 15 * 1000;
// A follow ticket waits this long for its inviter to take a seat (createMatchRegistry's followWindowMs overrides it).
const FOLLOW_WINDOW_MS = 600 * 1000;
// What a player waiting on an invite reads when their lobby wait cannot go on.
const MATCH_ENDED = 'That match has ended. Tap the invite again to follow your friend.';
// A ticket nobody polls for this long is dropped (and `expires_in_sec` says so); a ticket from an invite, a follow
// window (ttlOf()).
const TICKET_TTL_MS = 60 * 1000;
const POLL_MS = 3000;
const BOOT_POLL_MS = 1000;
const POLL_JITTER = 0.2;
const SWEEP_MS = 1000;
// Once a minute the sweep has the host cap and prune the game servers' logs (match/host.js).
const LOG_MAINTENANCE_MS = 60 * 1000;
// The crash-loop breaker: this many lobbies of one (wire, fp) in a row that die before their first heartbeat stop that
// protocol from spawning for CRASH_COOLDOWN_MS; its players get SERVER_BEHIND meanwhile. The count is not reset by
// the cool-down, so one more early death after it trips the breaker again at once. A heartbeat resets it.
const CRASH_LOOP_LIMIT = 3;
const CRASH_COOLDOWN_MS = 10 * 60 * 1000;
const STATES = ['BOOTING', 'PREGAME', 'INGAME', 'POSTGAME'];
// Quickplay's order among seatable lobbies (bestPublicLobby): the one that plays soonest first.
const QUICKPLAY_RANK = { PREGAME: 0, POSTGAME: 1, INGAME: 2 };
const CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const CODE_RE = /^[A-Z]{4}$/;
const SEAT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOBBY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
// RJ 602: a heartbeat's mode and arena, as the game server keys them (GameConfig.modeKey(), arenaKey() lower-cased).
const DISPLAY_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const JOIN_POLICIES = ['friends', 'invite_only'];
// What a friend reads of a lobby's state.
const SHOWN_STATE = { BOOTING: 'lobby', PREGAME: 'lobby', INGAME: 'match', POSTGAME: 'postmatch' };
// RJ 604: join_party's VALIDATION texts (gap-fill).
const PARTIES_OFF = 'Parties are off right now.';
const NOT_IN_PARTY = "You're not in a party.";
const PARTY_LEADER = 'You lead this party.';

// What a game server is told to call back on: the internal listener, on loopback.
function brainUrlFor(env) {
  return `http://127.0.0.1:${env.INTERNAL_PORT}`;
}

function randomId(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function normalizeCode(code) {
  return typeof code === 'string' ? code.trim().toUpperCase() : '';
}

function err(code, opts = {}) {
  return { result: 'error', code, opts };
}

// RJ 602: a heartbeat's mode or arena, or null for none or one that is not a key.
function displayKey(v) {
  return typeof v === 'string' && DISPLAY_KEY_RE.test(v) ? v : null;
}

// RJ 602: a private lobby's join policy off its heartbeat. None (an older server) is `friends`, as before; a value this
// brain does not know is `invite_only`, the stricter.
function joinPolicyOf(v) {
  if (v === undefined || v === null) return 'friends';
  return JOIN_POLICIES.includes(v) ? v : 'invite_only';
}

// A lobby's opaque name in a friend's view: equal for the same lobby, says nothing of its id.
function lobbyRef(id) {
  return crypto.createHash('sha256').update(`lobby:${id}`).digest('base64url').slice(0, 12);
}

// env: {ENV, JOIN_KEY, LOBBY_MASTER_KEY, INTERNAL_PORT, GAME_HOST, GAME_PORTS}. manifest: {read()}. host: host.js's
// createHost() or a test double. config: () => the remote config view.
function createMatchRegistry({
  env, manifest, host, config,
  now = () => Date.now(),
  random = Math.random,
  logger = log,
  bootGraceMs = BOOT_GRACE_MS,
  crashLoopLimit = CRASH_LOOP_LIMIT,
  crashCooldownMs = CRASH_COOLDOWN_MS,
  followWindowMs = FOLLOW_WINDOW_MS,
}) {
  const lobbies = new Map();
  const tickets = new Map();
  // `${wire}:${fp}` -> {early: lobbies in a row that died before their first heartbeat, blockedUntil, last}
  const crashes = new Map();
  let bootedAt = now();
  let graceDone = false;
  let sweepTimer = null;
  let lastLogMaintenance = -Infinity;
  let lock = Promise.resolve();
  const brainUrl = brainUrlFor(env);
  // uid -> {where: 'lobby' | 'match' (RJ 496), lobby: lobbyView() (RJ 602), sig} as of the last notePresence(); and who
  // hears of a change.
  let presence = new Map();
  const presenceListeners = [];
  // Counts seats taken, so that of two seats a player holds (an old server that has not yet dropped them) the newer wins.
  let seatsTaken = 0;
  // RJ 604: the parties, and who hears of a party view's change; partyId -> {sig, uids} as of the last noteParties().
  const parties = createParties({ now, windowMs: followWindowMs, newId: () => randomId(8) });
  const partyListeners = [];
  let partySigs = new Map();
  let partiesWereOn = true;

  // Serialises everything that awaits (spawns, process listing) so two joins never take the same port. Whatever ran
  // may have moved a seat or a party: presence and the parties are compared afterwards.
  function locked(fn) {
    const run = lock.then(fn, fn).finally(noteAll);
    lock = run.catch(() => {});
    return run;
  }

  function noteAll() {
    notePresence();
    noteParties();
  }

  // --- presence (RJ 496) -------------------------------------------------------------------------------------------

  // RJ 602: what a seated player's friends read of <lobby> (specs/friends.md, 2.8), and `members`, the uids holding a
  // seat there (the hub's `invited`; never shown). mode and arena only once a heartbeat named them. RJ 604: a party
  // call's held seat counts in `players` (it takes room, as a reservation does) but its member is not there yet.
  function lobbyView(l) {
    const members = [...new Set([...l.seats.values()].filter((s) => !s.call).map((s) => s.uid))].sort((a, b) => a - b);
    const v = { ref: l.ref, kind: l.privateCode ? 'private' : 'quickplay', state: SHOWN_STATE[l.state] || 'lobby' };
    if (l.mode) v.mode = l.mode;
    if (l.arena) v.arena = l.arena;
    Object.assign(v, {
      players: l.seats.size, bots: l.bots, max: MAX_PLAYERS, access: l.privateCode ? l.joinPolicy : 'friends', members,
    });
    return v;
  }

  // uid -> {where, lobby, sig}: a player holding a seat is in the lobby seatLobby() names.
  function computePresence() {
    const out = new Map();
    const views = new Map();
    for (const [uid, l] of seatLobbies()) {
      if (!views.has(l.id)) views.set(l.id, lobbyView(l));
      const lobby = views.get(l.id);
      const where = l.state === 'INGAME' || l.state === 'POSTGAME' ? 'match' : 'lobby';
      out.set(uid, { where, lobby, sig: `${where}|${JSON.stringify(lobby)}` });
    }
    return out;
  }

  // Compares presence (and, RJ 602, each seated player's lobby) with the last time and tells the listeners whose
  // changed. Never throws.
  function notePresence() {
    const next = computePresence();
    const changed = [];
    for (const [uid, p] of next) if (!presence.has(uid) || presence.get(uid).sig !== p.sig) changed.push(uid);
    for (const uid of presence.keys()) if (!next.has(uid)) changed.push(uid);
    presence = next;
    if (!changed.length) return;
    for (const fn of presenceListeners) {
      try {
        fn(changed);
      } catch (e) {
        logger.error(`[match] a presence listener failed: ${e.message}`);
      }
    }
  }

  const inGrace = () => now() - bootedAt < bootGraceMs;

  // --- seats -------------------------------------------------------------------------------------------------------

  function waitingFor(lobby) {
    let n = 0;
    for (const t of tickets.values()) {
      if (!t.admitted && !t.failed && t.target.type === 'lobby' && t.target.lobbyId === lobby.id) n++;
    }
    return n;
  }

  function occupancy(lobby) {
    return lobby.seats.size + lobby.bots;
  }

  function hasRoom(lobby) {
    return occupancy(lobby) < MAX_PLAYERS;
  }

  // Whether <lobby> takes a joiner now: PREGAME, or mid-match on a server that admits spectators (RJ 539).
  function seatable(lobby) {
    if (lobby.state === 'PREGAME') return true;
    return (lobby.state === 'INGAME' || lobby.state === 'POSTGAME') && lobby.admitsSpectators;
  }

  // uid -> the lobby where that player is: their reservation if they hold one, else the seat they took last (RJ 602: a
  // server that has not yet seen a player leave still lists them, and the lobby they moved to is the one their friends
  // see and follow). RJ 604: a seat a party call holds for a member is not where they are until they take it.
  function seatLobbies() {
    const best = new Map();
    const rank = (s) => (s.status === 'reserved' ? Infinity : s.takenAt || 0);
    for (const l of lobbies.values()) {
      for (const s of l.seats.values()) {
        if (s.call) continue;
        const held = best.get(s.uid);
        if (!held || rank(s) > held.rank) best.set(s.uid, { l, rank: rank(s) });
      }
    }
    return new Map([...best].map(([uid, { l }]) => [uid, l]));
  }

  // The lobby where user <uid> is (seatLobbies()), or null.
  function seatLobby(uid) {
    return seatLobbies().get(uid) || null;
  }

  function takeSeat(s) {
    if (s.status !== 'seated') s.takenAt = ++seatsTaken;
    s.status = 'seated';
  }

  function reserve(lobby, { uid, uname }, holdMs) {
    const seat = randomId(8);
    lobby.seats.set(seat, { uid, uname, status: 'reserved', expiresAt: now() + holdMs });
    lobby.emptySince = null;
    return seat;
  }

  // One reservation per player: a new join gives up the seats this player holds but never took, and their tickets.
  // keep (RJ 604): {lobby, seat}, a party call's held seat that join_party is about to take.
  function releasePlayer(uid, keep = null) {
    for (const lobby of lobbies.values()) {
      for (const [seat, s] of lobby.seats) {
        if (s.uid !== uid || s.status !== 'reserved') continue;
        if (keep && keep.lobby === lobby && keep.seat === seat) continue;
        lobby.seats.delete(seat);
      }
    }
    for (const [id, t] of tickets) if (t.uid === uid) tickets.delete(id);
  }

  function joinData(lobby, seat, { uid, uname, host: isHost }) {
    const s = lobby.seats.get(seat);
    s.expiresAt = now() + SEAT_RESERVATION_MS;
    const { token } = signJoin({
      uid, uname, lobby: lobby.id, wire: lobby.wire, fp: lobby.fp, env: env.ENV, seat, host: !!isHost,
      jti: crypto.randomBytes(12).toString('base64url'), nowSec: nowSecFrom(now()), keyHex: env.JOIN_KEY,
    });
    const data = { host: env.GAME_HOST, port: lobby.port, join_token: token };
    if (lobby.privateCode) data.private_code = lobby.privateCode;
    return data;
  }

  // --- lobbies -----------------------------------------------------------------------------------------------------

  function portHeld(port, exceptId = null) {
    for (const l of lobbies.values()) if (l.port === port && l.id !== exceptId) return true;
    return false;
  }

  async function freePort() {
    for (const p of env.GAME_PORTS) {
      if (portHeld(p)) continue;
      if (await host.portFree(p)) return p;
      logger.warn(`[match] UDP ${p} is held by something that is not a lobby; skipped`);
    }
    return null;
  }

  function newCode() {
    for (;;) {
      let code = '';
      for (let i = 0; i < 4; i++) code += CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)];
      if (!findByCode(code)) return code;
    }
  }

  function findByCode(code) {
    for (const l of lobbies.values()) if (l.privateCode && l.privateCode === code) return l;
    return null;
  }

  function newLobby(fields) {
    return {
      pid: null, state: 'BOOTING', privateCode: '', seats: new Map(), bots: 0, lastHeartbeat: now(),
      heartbeated: false, adopted: false, everSeated: new Set(), emptySince: null, admitsSpectators: false,
      mode: null, arena: null, joinPolicy: 'friends', ref: lobbyRef(fields.id), ...fields,
    };
  }

  // RJ 602: whether ticket or joiner <t> may not take a seat in <lobby>: a private INVITE ONLY lobby, a join_user
  // {friend}, and no one seated there among those who had a live in-app invite out to them when they joined.
  // RJ 604: a party call's held seat is not someone there.
  function refusedByPolicy(lobby, t) {
    if (!lobby.privateCode || lobby.joinPolicy === 'friends' || t.viaFriend !== true) return false;
    const by = new Set(t.invitedBy || []);
    for (const s of lobby.seats.values()) if (!s.call && by.has(s.uid)) return false;
    return true;
  }

  // --- the crash-loop breaker --------------------------------------------------------------------------------------

  const protocolKey = (wire, fp) => `${wire}:${fp}`;

  // Whether (wire, fp) may not spawn right now. Logs once when a cool-down has run out.
  function crashBlocked(wire, fp) {
    const c = crashes.get(protocolKey(wire, fp));
    if (!c || c.blockedUntil === null) return false;
    if (now() < c.blockedUntil) return true;
    c.blockedUntil = null;
    logger.warn(`[match] crash loop: wire ${wire} fp ${fp} may spawn again after its cool-down; one more early death blocks it again`);
    return false;
  }

  // routeProtocol(), with a protocol in a crash loop answered as not deployed (SERVER_BEHIND).
  function routeFor(entries, wire, fp) {
    const r = routeProtocol(entries, { wire, fp, minWire: config().gates.min_wire });
    if (r.result === 'ok' && crashBlocked(wire, fp)) return { result: 'crash_loop' };
    return r;
  }

  // A lobby this brain spawned died before its first heartbeat (`why`: how). The limit-th in a row blocks its protocol.
  function recordEarlyDeath(lobby, why) {
    const key = protocolKey(lobby.wire, lobby.fp);
    const c = crashes.get(key) || { early: 0, blockedUntil: null, last: '' };
    c.early++;
    c.last = why;
    crashes.set(key, c);
    logger.error(`[match] lobby ${lobby.id} (wire ${lobby.wire} fp ${lobby.fp}) died before its first heartbeat: ${why} `
      + `(${c.early} in a row)`);
    if (c.early >= crashLoopLimit && c.blockedUntil === null) {
      c.blockedUntil = now() + crashCooldownMs;
      logger.error(`[match] CRASH LOOP: wire ${lobby.wire} fp ${lobby.fp}: ${c.early} lobbies in a row died before their `
        + `first heartbeat (last: ${why}). Not spawning it for ${Math.round(crashCooldownMs / 1000)} s; its players get `
        + `SERVER_BEHIND. Read its lobby logs, then fix or withdraw the binary.`);
    }
  }

  // The spawned process ended (host.start's onExit; only while this brain is the one that spawned it).
  function serverExited(lobby, code, sig) {
    return locked(async () => {
      if (lobbies.get(lobby.id) !== lobby) return;
      const how = sig ? `killed by ${sig}` : `exited with status ${code}`;
      if (!lobby.heartbeated) recordEarlyDeath(lobby, how);
      await endLobby(lobby, `its server ${how}`, true);
    });
  }

  // Spawns a lobby for `entry` (a manifest entry). Resolves the lobby, null when no port is free, or false when the
  // binary would not start (a missing or broken deploy: the players waiting on it are told INTERNAL rather than left
  // to retry it every second). Call under the lock.
  async function spawnLobby(entry, privateCode = '') {
    const port = await freePort();
    if (port === null) return null;
    const id = randomId(12);
    const lobby = newLobby({ id, wire: entry.wire, fp: entry.fp, port, privateCode });
    lobbies.set(id, lobby);
    const args = serverArgs({ port, lobbyId: id, netEnv: env.ENV, brainUrl, privateCode });
    const childKeys = { RJ_JOIN_KEY: env.JOIN_KEY, RJ_LOBBY_KEY: deriveLobbyKey(env.LOBBY_MASTER_KEY, id) };
    try {
      lobby.pid = await host.start({
        binary: entry.path, args, env: childEnv(childKeys), lobbyId: id,
        onExit: (code, sig) => {
          serverExited(lobby, code, sig).catch((e) => logger.error(`[match] lobby ${id} exit: ${e.message}`));
        },
      });
    } catch (e) {
      lobbies.delete(id);
      logger.error(`[match] could not start ${entry.path} for wire ${entry.wire} fp ${entry.fp}: ${e.message}`);
      return false;
    }
    logger.info(`[match] lobby ${id} spawned: wire ${entry.wire} fp ${entry.fp} UDP ${port} pid ${lobby.pid}${privateCode ? ' private' : ''}`);
    return lobby;
  }

  // serverGone: the lobby ends because its server exited or went silent, so finding no process to stop is expected.
  async function endLobby(lobby, why, serverGone = false) {
    if (!lobbies.has(lobby.id)) return;
    lobbies.delete(lobby.id);
    logger.info(`[match] lobby ${lobby.id} ended (${why}); UDP ${lobby.port} free`);
    for (const t of tickets.values()) {
      if (t.admitted && t.admitted.lobbyId === lobby.id) t.admitted = null;
      if (!t.failed && t.target.type === 'lobby' && t.target.lobbyId === lobby.id) {
        // A player who was waiting on this lobby learns it is gone; a public player simply waits for another.
        lobbyGone(t);
      }
    }
    try {
      const n = await host.stop(lobby.id);
      if (n) logger.info(`[match] lobby ${lobby.id}: SIGTERM to its server`);
      else if (!serverGone) logger.warn(`[match] lobby ${lobby.id}: no server process found to stop`);
    } catch (e) {
      logger.error(`[match] stopping lobby ${lobby.id}: ${e.message}`);
    }
  }

  // The public (wire, fp) lobby a quickplay player joins, with room for `seats` (them and their followers): PREGAME,
  // else a seatable POSTGAME one, else a seatable INGAME one, the fullest first within a state. A running lobby where no
  // human holds a seat is passed by: the sweep is about to end it.
  function bestPublicLobby(wire, fp, seats = 1) {
    let best = null;
    for (const l of lobbies.values()) {
      if (l.privateCode || !seatable(l) || l.wire !== wire || l.fp !== fp) continue;
      if (l.state !== 'PREGAME' && l.seats.size === 0) continue;
      if (MAX_PLAYERS - occupancy(l) < seats) continue;
      if (!best || QUICKPLAY_RANK[l.state] < QUICKPLAY_RANK[best.state]
        || (l.state === best.state && occupancy(l) > occupancy(best))) best = l;
    }
    return best;
  }

  // --- the queue ---------------------------------------------------------------------------------------------------

  function poolKey(t) {
    switch (t.target.type) {
      case 'lobby': return `lobby:${t.target.lobbyId}`;
      case 'code': return `code:${t.target.code}`;
      case 'follow': return `follow:${t.target.inviterUid}`;
      default: return `${t.target.type}:${t.wire}:${t.fp}`;
    }
  }

  function isWaiting(t) {
    return !t.admitted && !t.failed;
  }

  function isFollowing(t) {
    return isWaiting(t) && t.target.type === 'follow';
  }

  // The live followers of user <uid> on (wire, fp), FIFO.
  function followersOf(uid, wire, fp) {
    const out = [];
    for (const t of tickets.values()) {
      if (isFollowing(t) && t.target.inviterUid === uid && t.wire === wire && t.fp === fp) out.push(t);
    }
    return out;
  }

  // The seats a quickplay player needs: theirs and their live followers', at most a whole lobby. RJ 604: and, for a
  // party's leader, its members whose app is online (parties.js) on (wire, fp) (one seat each, a follower or not).
  function seatsFor(uid, wire, fp) {
    const followers = followersOf(uid, wire, fp);
    let n = 1 + followers.length;
    const party = partiesOn() ? parties.ledBy(uid) : null;
    if (party) {
      const following = new Set(followers.map((t) => t.uid));
      for (const m of party.members.keys()) {
        if (m === uid || following.has(m) || !parties.online(m)) continue;
        const proto = parties.protocolOf(m);
        if (proto && proto.wire === wire && proto.fp === fp) n++;
      }
    }
    return Math.min(MAX_PLAYERS, n);
  }

  // Tickets that count against server.lobby_queue_max: everyone waiting for room, but not a player waiting for a
  // lobby that is booting (a new private lobby's creator and its first joiners).
  function cappedCount() {
    let n = 0;
    for (const t of tickets.values()) {
      if (!isWaiting(t) || t.target.type === 'follow') continue;
      const l = t.target.type === 'lobby' ? lobbies.get(t.target.lobbyId) : null;
      if (l && l.state === 'BOOTING') continue;
      n++;
    }
    return n;
  }

  function queueFull() {
    const max = config().server.lobby_queue_max;
    return cappedCount() >= max;
  }

  function enqueue(fields) {
    const t = {
      id: `q_${crypto.randomBytes(16).toString('base64url')}`,
      kind: 'lobby', admitted: null, admittedAt: null, failed: null, failedAt: null,
      createdAt: now(), lastPoll: now(), ...fields,
    };
    tickets.set(t.id, t);
    return t;
  }

  function jittered(base) {
    return Math.round(base * (1 - POLL_JITTER + 2 * POLL_JITTER * random()));
  }

  // How long ticket <t> lives unpolled: a follow window for one from an invite (join_user), else TICKET_TTL_MS.
  function ttlOf(t) {
    return t.target.type === 'follow' || t.target.invited ? followWindowMs : TICKET_TTL_MS;
  }

  function followLeftSec(t) {
    return Math.max(0, Math.ceil((t.createdAt + followWindowMs - now()) / 1000));
  }

  function queuedView(t) {
    let position = 1;
    const key = poolKey(t);
    for (const o of tickets.values()) {
      if (o === t) break;
      if (isWaiting(o) && poolKey(o) === key) position++;
    }
    if (t.target.type === 'follow') {
      // expires_in_sec and eta_sec: what is left of the window, which a poll does not extend (gap-fill).
      const left = followLeftSec(t);
      return {
        ticket: t.id, kind: 'follow', position, eta_sec: left, poll_after_ms: jittered(POLL_MS), expires_in_sec: left,
        message: `Waiting for ${t.target.inviterName} to start a match...`,
      };
    }
    const l = t.target.type === 'lobby' ? lobbies.get(t.target.lobbyId) : null;
    const booting = !!l && l.state === 'BOOTING';
    let message;
    let eta;
    if (inGrace()) {
      message = 'Reconnecting to the match servers. One moment.';
      eta = Math.ceil((bootGraceMs - (now() - bootedAt)) / 1000) + 5;
    } else if (booting || t.target.type === 'create') {
      message = 'Starting a match server for you.';
      eta = 10;
    } else if (l && t.target.waitForRoom && l.state === 'PREGAME' && !hasRoom(l)) {
      message = 'That lobby is full. You will join when a seat opens.';
      eta = 60;
    } else if (l) {
      message = 'That match is still running. You will join when it ends.';
      eta = 60;
    } else {
      message = "All the match servers are busy. You're in line.";
      eta = Math.min(600, 20 * position);
    }
    return {
      ticket: t.id, kind: t.kind, position, eta_sec: eta,
      poll_after_ms: jittered(booting || inGrace() ? BOOT_POLL_MS : POLL_MS),
      expires_in_sec: Math.round(ttlOf(t) / 1000), message,
    };
  }

  // opts: what the poll answers with the code ({message}), when not the registry's default.
  function fail(t, code, opts = null) {
    t.failed = code;
    t.failedOpts = opts;
    t.failedAt = now();
  }

  // The ticket's lobby is gone: its creator is told INTERNAL, a code joiner LOBBY_NOT_FOUND, and a player waiting on
  // an invite that the match has ended.
  function lobbyGone(t) {
    if (t.target.host) fail(t, 'INTERNAL');
    else fail(t, 'LOBBY_NOT_FOUND', t.target.invited ? { message: MATCH_ENDED } : null);
  }

  function admit(t, lobby) {
    const seat = reserve(lobby, t, ADMITTED_HOLD_MS);
    t.admitted = { lobbyId: lobby.id, seat };
    t.admittedAt = now();
    followInto(lobby, t.uid);
  }

  // A follow ticket becomes the lobby wait for <lobby>, kind lobby, waiting through a full PREGAME too.
  function toLobbyWait(t, lobby) {
    t.target = { type: 'lobby', lobbyId: lobby.id, host: false, waitForRoom: true, invited: true };
    t.kind = 'lobby';
  }

  // User <uid> holds a seat in <lobby>: each live follower is seated there while it is seatable with room, FIFO; the
  // rest wait for it (not seatable, or full). A follower on another protocol is told LOBBY_WRONG_VERSION. admit() brings
  // a follower's own followers along, and every admit uses up a waiting ticket, so this always ends. RJ 604: then, if
  // <uid> leads a party, its members are called there (callInto).
  function followInto(lobby, uid) {
    for (const t of tickets.values()) {
      if (!isFollowing(t) || t.target.inviterUid !== uid) continue;
      if (t.wire !== lobby.wire || t.fp !== lobby.fp) fail(t, 'LOBBY_WRONG_VERSION');
      else if (refusedByPolicy(lobby, t)) fail(t, 'LOBBY_INVITE_ONLY');
      else if (seatable(lobby) && hasRoom(lobby)) admit(t, lobby);
      else toLobbyWait(t, lobby);
    }
    callInto(lobby, uid);
  }

  // Every follow ticket: its inviter holds a seat (followInto), or its window has ended (FOLLOW_TIMEOUT), or it waits.
  function resolveFollows() {
    for (const t of tickets.values()) {
      if (!isFollowing(t)) continue;
      const l = seatLobby(t.target.inviterUid);
      if (l) followInto(l, t.target.inviterUid);
      else if (now() - t.createdAt >= followWindowMs) fail(t, 'FOLLOW_TIMEOUT');
    }
  }

  // Seats whoever can be seated, in FIFO order, spawns what the queue needs, and settles the follow tickets. Call under
  // the lock. RJ 604: the parties' calls first (gap-fill: a seat that opens in a leader's lobby goes to their party
  // before the lobby wait).
  async function drainLocked() {
    if (inGrace()) return;
    callParties();
    await drainQueue();
    resolveFollows();
  }

  // --- parties (RJ 604) --------------------------------------------------------------------------------------------

  // Parties need the social long-poll too (spec 2.9: flags.friends).
  function partiesOn() {
    const f = config().flags;
    return f.parties === true && f.friends === true;
  }

  // Member <m>'s call, if its seat is still held for them: {lobby, seat, s}, else null.
  function liveCall(m) {
    if (!m || !m.call) return null;
    const l = lobbies.get(m.call.lobbyId);
    const s = l && l.seats.get(m.call.seat);
    if (!s || s.uid !== m.uid || !s.call || s.status !== 'reserved' || s.expiresAt <= now()) return null;
    return { lobby: l, seat: m.call.seat, s };
  }

  // Member <m>'s call ends: its held seat goes.
  function dropCall(m) {
    if (!m.call) return;
    const l = lobbies.get(m.call.lobbyId);
    const s = l && l.seats.get(m.call.seat);
    if (s && s.uid === m.uid && s.call) l.seats.delete(m.call.seat);
    m.call = null;
  }

  // The call a member's view shows: a live one in the leader's lobby (as presence last saw it), else null.
  function shownCall(party, m) {
    const c = liveCall(m);
    const lp = presence.get(party.leader);
    return c && lp && c.lobby.ref === lp.lobby.ref ? c : null;
  }

  // The join_party ticket of member <uid> in party <partyId> that has not failed (waiting, or admitted and not yet
  // collected), or null.
  function partyWaitOf(uid, partyId) {
    for (const t of tickets.values()) if (t.uid === uid && t.party === partyId && !t.failed) return t;
    return null;
  }

  // An admitted ticket's seat goes back; the ticket waits again.
  function unadmit(t) {
    if (!t.admitted) return;
    const l = lobbies.get(t.admitted.lobbyId);
    const s = l && l.seats.get(t.admitted.seat);
    if (s && s.uid === t.uid && s.status === 'reserved') l.seats.delete(t.admitted.seat);
    t.admitted = null;
    t.admittedAt = null;
  }

  // Whether user <uid> holds a seat (not a party call's) or a ticket of their own (not a party wait) for <lobby>, or a
  // follow of <leaderUid> that will end there: a call would give them a second seat in it.
  function holdsOwnIn(lobby, uid, leaderUid) {
    for (const s of lobby.seats.values()) if (s.uid === uid && !s.call) return true;
    for (const t of tickets.values()) {
      if (t.uid !== uid || t.failed || t.party) continue;
      if (t.admitted && t.admitted.lobbyId === lobby.id) return true;
      if (t.target.type === 'lobby' && t.target.lobbyId === lobby.id) return true;
      if (t.target.type === 'follow' && t.target.inviterUid === leaderUid) return true;
    }
    return false;
  }

  // Leader <leaderUid> holds a seat in <lobby>. First every member's call and join_party wait follow the leader there:
  // a call elsewhere goes, a wait (an admitted one's seat elsewhere given back) is moved to this lobby. Then each member
  // who is not there is seated in slot order while the lobby is seatable with room (the rest as seats open:
  // callParties): a moved wait is admitted, anyone else called -- once per lobby, online, on the lobby's protocol, and
  // not while they hold a seat or a ticket of their own for it.
  function callInto(lobby, leaderUid) {
    if (!partiesOn() || inGrace()) return;
    const party = parties.ledBy(leaderUid);
    if (!party) return;
    const where = seatLobbies();
    if (where.get(leaderUid) !== lobby) return;
    const due = [];
    for (const m of parties.bySlot(party)) {
      if (m.uid === leaderUid) continue;
      const c = liveCall(m);
      if (m.call && (!c || c.lobby !== lobby)) dropCall(m);
      const wait = partyWaitOf(m.uid, party.id);
      if (wait && wait.admitted && wait.admitted.lobbyId !== lobby.id) unadmit(wait);
      if (where.get(m.uid) === lobby) {
        m.called.add(lobby.id);
        continue;
      }
      if (wait) {
        m.called.add(lobby.id);
        if (wait.admitted) continue;
        if (wait.target.type !== 'lobby' || wait.target.lobbyId !== lobby.id) {
          wait.target = { type: 'lobby', lobbyId: lobby.id, host: false, waitForRoom: true, invited: true };
        }
        if (wait.wire !== lobby.wire || wait.fp !== lobby.fp) fail(wait, 'LOBBY_WRONG_VERSION');
        else due.push({ m, wait });
        continue;
      }
      if (m.called.has(lobby.id) || !parties.online(m.uid)) continue;
      const proto = parties.protocolOf(m.uid);
      if (!proto || proto.wire !== lobby.wire || proto.fp !== lobby.fp) continue;
      if (holdsOwnIn(lobby, m.uid, leaderUid)) continue;
      due.push({ m, wait: null });
    }
    for (const { m, wait } of due) {
      if (!seatable(lobby) || !hasRoom(lobby)) break;
      if (wait) {
        admit(wait, lobby);
        continue;
      }
      const seat = reserve(lobby, m, ADMITTED_HOLD_MS);
      lobby.seats.get(seat).call = party.id;
      m.call = { lobbyId: lobby.id, seat };
      m.called.add(lobby.id);
      logger.info(`[party] ${party.id}: ${m.uid} called to lobby ${lobby.id}`);
    }
  }

  // Every party: its leader's lobby calls (callInto), or, the leader holding no seat, every call goes and every
  // join_party wait fails (gap-fill: a party wait follows the leader, never into the lobby they left).
  function callParties() {
    if (!partiesOn() || !parties.size) return;
    const where = seatLobbies();
    for (const party of [...parties.all()]) {
      const l = where.get(party.leader);
      if (l) {
        callInto(l, party.leader);
        continue;
      }
      for (const m of party.members.values()) {
        dropCall(m);
        const wait = partyWaitOf(m.uid, party.id);
        if (!wait) continue;
        unadmit(wait);
        fail(wait, 'LOBBY_NOT_FOUND', { message: notInLobby(party) });
      }
    }
  }

  // LOBBY_NOT_FOUND's text for a party whose leader holds no seat.
  function notInLobby(party) {
    return `${party.members.get(party.leader).uname || 'Your leader'} isn't in a lobby right now.`;
  }

  // Ends party <party> (why: for the log): every member's call goes.
  function endParty(party, why) {
    for (const m of parties.end(party)) dropCall(m);
    logger.info(`[party] ${party.id} ended: ${why}`);
  }

  // Takes <uid> out of their party, if any: their call and join_party's lobby wait go (an admitted one's seat too). The
  // leader leaving, or a party left with only its leader, ends it. Returns whether they were in one.
  function leaveLocked(uid, why) {
    const party = parties.of(uid);
    if (!party) return false;
    for (const [id, t] of tickets) {
      if (t.uid !== uid || t.party !== party.id) continue;
      if (t.admitted) {
        const l = lobbies.get(t.admitted.lobbyId);
        if (l) l.seats.delete(t.admitted.seat);
      }
      tickets.delete(id);
    }
    if (party.leader === uid) {
      endParty(party, `its leader ${uid} left (${why})`);
    } else {
      dropCall(parties.remove(uid));
      logger.info(`[party] ${party.id}: ${uid} left (${why})`);
      if (party.members.size < 2) endParty(party, 'only its leader was left');
    }
    return true;
  }

  // The sweep's part: flags off ends every party; a member not seen for a follow window leaves (holding a seat, not a
  // call's, counts as seen); bookkeeping for lobbies and apps long gone is forgotten.
  function sweepParties() {
    if (!partiesOn()) {
      if (partiesWereOn && parties.size) logger.info(`[party] parties are off (flags.parties or flags.friends): ending ${parties.size}`);
      partiesWereOn = false;
      for (const party of [...parties.all()]) endParty(party, 'parties are off');
      parties.prune();
      return;
    }
    partiesWereOn = true;
    const t = now();
    const holding = new Set();
    for (const l of lobbies.values()) for (const s of l.seats.values()) if (!s.call) holding.add(s.uid);
    for (const party of [...parties.all()]) {
      for (const m of [...party.members.values()]) {
        if (parties.of(m.uid) !== party) continue;
        if (holding.has(m.uid)) parties.noteSeen(m.uid);
        else if (t - parties.lastSeen(m.uid) >= followWindowMs) leaveLocked(m.uid, `not seen for ${Math.round(followWindowMs / 1000)} s`);
      }
      for (const m of party.members.values()) for (const id of m.called) if (!lobbies.has(id)) m.called.delete(id);
    }
    parties.prune();
  }

  // Whether member <uid>'s protocol differs from that of <lead> (the leader's), both known.
  function otherVersion(uid, lead) {
    const p = parties.protocolOf(uid);
    return !!p && !!lead && (p.wire !== lead.wire || p.fp !== lead.fp);
  }

  function partySig(party) {
    const lead = parties.protocolOf(party.leader);
    return JSON.stringify([party.leader, parties.bySlot(party).map((m) => {
      const c = shownCall(party, m);
      return [m.uid, m.uname, m.slot, m.guest, otherVersion(m.uid, lead), c ? c.lobby.ref : null];
    })]);
  }

  // Compares every party (its members, their names, slots, protocols and calls) with the last time and tells the
  // listeners every member whose view changed, and anyone who left. Presence, with_leader and the leader's lobby move
  // with presence (onPresence). Never throws.
  function noteParties() {
    const next = new Map();
    for (const party of parties.all()) next.set(party.id, { sig: partySig(party), uids: [...party.members.keys()] });
    const changed = new Set();
    for (const [id, p] of next) {
      const was = partySigs.get(id);
      if (was && was.sig === p.sig) continue;
      for (const u of p.uids) changed.add(u);
      if (was) for (const u of was.uids) changed.add(u);
    }
    for (const [id, was] of partySigs) if (!next.has(id)) for (const u of was.uids) changed.add(u);
    partySigs = next;
    if (!changed.size) return;
    const uids = [...changed];
    for (const fn of partyListeners) {
      try {
        fn(uids);
      } catch (e) {
        logger.error(`[match] a party listener failed: ${e.message}`);
      }
    }
  }

  async function drainQueue() {
    let entries = null;
    const readEntries = () => entries || (entries = manifest.read());
    let portsLeft = true;

    for (const t of tickets.values()) {
      if (!isWaiting(t)) continue;
      if (t.target.type === 'code') {
        const l = findByCode(t.target.code);
        if (!l) { fail(t, 'LOBBY_NOT_FOUND'); continue; }
        if (l.wire !== t.wire || l.fp !== t.fp) { fail(t, 'LOBBY_WRONG_VERSION'); continue; }
        t.target = { type: 'lobby', lobbyId: l.id, host: false };
      }
      if (t.target.type === 'lobby') {
        const l = lobbies.get(t.target.lobbyId);
        if (!l) { lobbyGone(t); continue; }
        if (refusedByPolicy(l, t)) { fail(t, 'LOBBY_INVITE_ONLY'); continue; }
        if (!seatable(l)) continue;
        if (hasRoom(l)) admit(t, l);
        else if (!t.target.waitForRoom && l.state === 'PREGAME') fail(t, 'LOBBY_FULL');
      } else if (t.target.type === 'public') {
        const l = bestPublicLobby(t.wire, t.fp, seatsFor(t.uid, t.wire, t.fp));
        if (l) admit(t, l);
      } else if (t.target.type === 'create' && portsLeft) {
        const route = routeFor(readEntries(), t.wire, t.fp);
        if (route.result !== 'ok') { fail(t, route.result === 'update_required' ? 'UPDATE_REQUIRED' : 'SERVER_BEHIND'); continue; }
        const l = await spawnLobby(route.entry, newCode());
        if (l === false) { fail(t, 'INTERNAL'); continue; }
        if (!l) { portsLeft = false; continue; }
        t.target = { type: 'lobby', lobbyId: l.id, host: true };
      }
    }

    // Public players still waiting, per protocol, beyond what the lobbies already booting for them will hold.
    if (!portsLeft) return;
    const need = new Map();
    for (const t of tickets.values()) {
      if (isWaiting(t) && t.target.type === 'public') {
        const k = `${t.wire}:${t.fp}`;
        need.set(k, (need.get(k) || 0) + seatsFor(t.uid, t.wire, t.fp));
      }
    }
    for (const l of lobbies.values()) {
      const k = `${l.wire}:${l.fp}`;
      if (!l.privateCode && l.state === 'BOOTING' && need.has(k)) need.set(k, need.get(k) - (MAX_PLAYERS - occupancy(l)));
    }
    for (const [k, n] of need) {
      const [wire, fp] = [Number(k.split(':')[0]), k.split(':')[1]];
      const route = routeFor(readEntries(), wire, fp);
      if (route.result !== 'ok') {
        for (const t of tickets.values()) {
          if (isWaiting(t) && t.target.type === 'public' && t.wire === wire && t.fp === fp) {
            fail(t, route.result === 'update_required' ? 'UPDATE_REQUIRED' : 'SERVER_BEHIND');
          }
        }
        continue;
      }
      for (let left = n; left > 0; left -= MAX_PLAYERS) {
        const l = await spawnLobby(route.entry);
        if (l === false) {
          for (const t of tickets.values()) {
            if (isWaiting(t) && t.target.type === 'public' && t.wire === wire && t.fp === fp) fail(t, 'INTERNAL');
          }
          break;
        }
        if (!l) return;
      }
    }
  }

  function drain() {
    return locked(drainLocked);
  }

  // --- the API's operations ----------------------------------------------------------------------------------------

  // POST /v1/match/join. p: {mode, code?, uid, uname, install, wire, fp}. Resolves
  // {result:'ok', data} | {result:'queued', queued} | {result:'error', code, opts}.
  function join(p) {
    return locked(async () => {
      const route = routeFor(manifest.read(), p.wire, p.fp);
      if (route.result === 'update_required') return err('UPDATE_REQUIRED', { scope: 'multiplayer' });
      // RJ 604: join_party takes the seat its call holds; every other join gives it up, as any reservation.
      const kept = p.mode === 'join_party' ? keptCall(p) : null;
      releasePlayer(p.uid, kept);
      const who = { uid: p.uid, uname: p.uname, install: p.install, wire: p.wire, fp: p.fp };

      if (p.mode === 'join_private') {
        const code = normalizeCode(p.code);
        const l = CODE_RE.test(code) ? findByCode(code) : null;
        if (!l) {
          // A restarted brain has not heard from every lobby yet: wait for the heartbeats before saying "no such lobby".
          if (inGrace() && CODE_RE.test(code)) return { result: 'queued', queued: queuedView(enqueue({ ...who, target: { type: 'code', code } })) };
          return err('LOBBY_NOT_FOUND');
        }
        if (l.wire !== p.wire || l.fp !== p.fp) return err('LOBBY_WRONG_VERSION');
        const ahead = waitingFor(l) > 0;
        if (seatable(l) && hasRoom(l) && !ahead && !inGrace()) {
          const seat = reserve(l, who, SEAT_RESERVATION_MS);
          followInto(l, p.uid);
          return { result: 'ok', data: joinData(l, seat, { ...who, host: false }) };
        }
        if (l.state === 'PREGAME' && !hasRoom(l)) return err('LOBBY_FULL');
        if (l.state !== 'BOOTING' && queueFull()) return err('NO_CAPACITY');
        return { result: 'queued', queued: queuedView(enqueue({ ...who, target: { type: 'lobby', lobbyId: l.id, host: false } })) };
      }

      if (p.mode === 'join_user') {
        const inviter = p.inviter;
        if (!inviter || inviter.uid === p.uid) return err('VALIDATION', { message: "That's your own invite." });
        // RJ 602: who the joiner came by (a friend, not a link) and who had a live in-app invite out to them.
        const came = { follows: inviter.uid, viaFriend: inviter.friend === true, invitedBy: [...(p.invitedBy || [])] };
        const l = seatLobby(inviter.uid);
        if (l) {
          if (l.wire !== p.wire || l.fp !== p.fp) return err('LOBBY_WRONG_VERSION');
          if (refusedByPolicy(l, came)) return err('LOBBY_INVITE_ONLY');
          if (seatable(l) && hasRoom(l) && waitingFor(l) === 0 && !inGrace()) {
            const seat = reserve(l, who, SEAT_RESERVATION_MS);
            followInto(l, p.uid);
            return { result: 'ok', data: joinData(l, seat, { ...who, host: false }) };
          }
          if (l.state !== 'BOOTING' && queueFull()) return err('NO_CAPACITY');
          const target = { type: 'lobby', lobbyId: l.id, host: false, waitForRoom: true, invited: true };
          return { result: 'queued', queued: queuedView(enqueue({ ...who, ...came, target })) };
        }
        // A follow can only end in a lobby of the caller's protocol, which must be one this box can run.
        if (route.result !== 'ok') return err('SERVER_BEHIND');
        const target = { type: 'follow', inviterUid: inviter.uid, inviterName: String(inviter.uname || 'your friend') };
        return { result: 'queued', queued: queuedView(enqueue({ ...who, kind: 'follow', ...came, target })) };
      }

      // RJ 604: a party member into the leader's lobby (specs/friends.md, 2.9).
      if (p.mode === 'join_party') {
        const party = parties.of(p.uid);
        if (!partiesOn()) return err('VALIDATION', { message: PARTIES_OFF });
        if (!party) return err('VALIDATION', { message: NOT_IN_PARTY });
        if (party.leader === p.uid) return err('VALIDATION', { message: PARTY_LEADER });
        parties.noteCall(p.uid, p);
        const l = seatLobby(party.leader);
        if (!l) return err('LOBBY_NOT_FOUND', { message: notInLobby(party) });
        if (l.wire !== p.wire || l.fp !== p.fp) return err('LOBBY_WRONG_VERSION');
        const m = party.members.get(p.uid);
        m.called.add(l.id);
        if (kept) {
          delete kept.lobby.seats.get(kept.seat).call;
          m.call = null;
          logger.info(`[party] ${party.id}: ${p.uid} took their call to lobby ${l.id}`);
          followInto(l, p.uid);
          return { result: 'ok', data: joinData(l, kept.seat, { ...who, host: false }) };
        }
        if (seatable(l) && hasRoom(l) && !inGrace()) {
          const seat = reserve(l, who, SEAT_RESERVATION_MS);
          followInto(l, p.uid);
          return { result: 'ok', data: joinData(l, seat, { ...who, host: false }) };
        }
        if (l.state !== 'BOOTING' && queueFull()) return err('NO_CAPACITY');
        const target = { type: 'lobby', lobbyId: l.id, host: false, waitForRoom: true, invited: true };
        return { result: 'queued', queued: queuedView(enqueue({ ...who, party: party.id, target })) };
      }

      if (route.result !== 'ok') return err('SERVER_BEHIND');

      if (p.mode === 'create_private') {
        if (!inGrace()) {
          const l = await spawnLobby(route.entry, newCode());
          if (l === false) return err('INTERNAL');
          if (l) return { result: 'queued', queued: queuedView(enqueue({ ...who, target: { type: 'lobby', lobbyId: l.id, host: true } })) };
        }
        if (queueFull()) return err('NO_CAPACITY');
        return { result: 'queued', queued: queuedView(enqueue({ ...who, target: { type: 'create' } })) };
      }

      // quickplay
      const waiting = [...tickets.values()].some((t) => isWaiting(t) && t.target.type === 'public' && t.wire === p.wire && t.fp === p.fp);
      if (!inGrace() && !waiting) {
        const l = bestPublicLobby(p.wire, p.fp, seatsFor(p.uid, p.wire, p.fp));
        if (l) {
          const seat = reserve(l, who, SEAT_RESERVATION_MS);
          followInto(l, p.uid);
          return { result: 'ok', data: joinData(l, seat, { ...who, host: false }) };
        }
      }
      if (queueFull()) return err('NO_CAPACITY');
      const t = enqueue({ ...who, target: { type: 'public' } });
      await drainLocked();
      if (t.failed) {
        tickets.delete(t.id);
        return err(t.failed, t.failedOpts || {});
      }
      return { result: 'queued', queued: queuedView(t) };
    });
  }

  // RJ 604: the call join_party (p: join()'s) would take: member p.uid's live held seat in the leader's lobby, on the
  // caller's protocol. {lobby, seat} or null.
  function keptCall(p) {
    const party = parties.of(p.uid);
    if (!party || party.leader === p.uid || !partiesOn()) return null;
    const c = liveCall(party.members.get(p.uid));
    if (!c || seatLobby(party.leader) !== c.lobby || c.lobby.wire !== p.wire || c.lobby.fp !== p.fp) return null;
    return { lobby: c.lobby, seat: c.seat };
  }

  // --- parties' operations (RJ 604) --------------------------------------------------------------------------------

  // POST /v1/party/join, after the route's checks (the database's, read before: none under the lock). p: {uid, uname,
  // guest, inviter: {uid, uname, guest?}, via: 'friend' | 'link', wire, fp}. Resolves {result: 'ok', party: id | null,
  // joined} (null: the inviter cannot have a party; joined: this call put them in it, so the route reads the blocks
  // again against the members as they are now) or an error.
  function joinParty(p) {
    return locked(async () => {
      if (!partiesOn()) return { result: 'ok', party: null, joined: false };
      parties.noteCall(p.uid, p);
      const target = parties.of(p.inviter.uid);
      if (!target && !parties.capable(p.inviter.uid)) return { result: 'ok', party: null, joined: false };
      const joined = !target || !target.members.has(p.uid);
      if (joined) {
        if (target && target.members.size >= MAX_MEMBERS) return err('PARTY_FULL');
        if (parties.of(p.uid)) leaveLocked(p.uid, 'joined another party');
        let party = target;
        if (!party) {
          party = parties.create(p.inviter);
          logger.info(`[party] ${party.id} made: ${p.inviter.uid} leads`);
        }
        const m = parties.add(party, { uid: p.uid, uname: p.uname, guest: p.guest, via: p.via, viaUid: p.inviter.uid });
        logger.info(`[party] ${party.id}: ${p.uid} joined, slot ${m.slot} (${p.via} of ${p.inviter.uid})`);
      }
      const party = parties.of(p.uid);
      const l = seatLobby(party.leader);
      if (l) callInto(l, party.leader);
      return { result: 'ok', party: party.id, joined };
    });
  }

  // POST /v1/party/leave (why: 'LEAVE'), an account's delete, and a join a block raced (party/join's second read).
  // Resolves whether they were in a party.
  function leaveParty(uid, why = 'LEAVE') {
    return locked(async () => leaveLocked(uid, why));
  }

  // A block (spec 2.9): between two members of one party, the blocker leaves, unless they lead; then the blocked one goes.
  function partyBlock(blocker, blocked) {
    return locked(async () => {
      const party = parties.of(blocker);
      if (!party || !party.members.has(blocked)) return false;
      if (party.leader === blocker) leaveLocked(blocked, `blocked by the leader ${blocker}`);
      else leaveLocked(blocker, `blocked ${blocked}`);
      return true;
    });
  }

  // The end of a friendship between a and b: a member who joined by the other's in-app invite leaves (one who came by
  // a link stays, as a link's follow does).
  function partyUnfriend(a, b) {
    return locked(async () => {
      let n = 0;
      for (const [x, y] of [[a, b], [b, a]]) {
        const m = parties.member(x);
        if (m && m.via === 'friend' && m.viaUid === y && leaveLocked(x, `no longer friends with ${y}`)) n++;
      }
      return n;
    });
  }

  // GET /v1/me/social by <uid> (any poll): seen, its protocol, and with party=1 an app with parties. Outside the lock: it
  // touches no lobby. info: {wire, fp, party, uname, guest}.
  function notePoll(uid, info) {
    parties.notePoll(uid, info);
    noteParties();
  }

  // The party user <uid> is in, as the social hub reads it for their view (spec 2.9): {id, leader, members: [{user_id,
  // username, slot, guest, with_leader, other_version}], lobby?, call?: {ref, expiresAt}}, or null. Presence, with_leader
  // and lobby as of the last change heard (onPresence); the hub adds each member's presence and turns expiresAt into
  // expires_in.
  function partyOf(uid) {
    const party = parties.of(uid);
    if (!party) return null;
    const lead = parties.protocolOf(party.leader);
    const lp = presence.get(party.leader);
    const members = parties.bySlot(party).map((m) => {
      const mp = presence.get(m.uid);
      return {
        user_id: m.uid, username: m.uname, slot: m.slot, guest: m.guest,
        with_leader: !!lp && !!mp && mp.lobby.ref === lp.lobby.ref,
        other_version: otherVersion(m.uid, lead),
      };
    });
    const view = { id: party.id, leader: party.leader, members };
    if (lp) {
      const { members: seated, ...lobby } = lp.lobby;
      view.lobby = lobby;
    }
    const c = shownCall(party, party.members.get(uid));
    if (c) view.call = { ref: c.lobby.ref, expiresAt: c.s.expiresAt };
    return view;
  }

  // The uids in user <uid>'s party (them included), or null: the hub's test for whose presence a party view shows.
  function partyMates(uid) {
    const party = parties.of(uid);
    return party ? [...party.members.keys()] : null;
  }

  // GET /v1/queue/:ticket for a lobby ticket. Returns null when the ticket is not a lobby ticket this registry
  // knows (so another kind, M6's admission, can answer), else as join().
  function poll(ticketId, install) {
    const t = tickets.get(ticketId);
    if (!t) return null;
    if (t.install !== install) return err('QUEUE_TICKET_INVALID');
    t.lastPoll = now();
    // The sweep (every second) settles follow tickets; a poll past the window need not wait for it.
    if (isFollowing(t) && !inGrace() && now() - t.createdAt >= followWindowMs && !seatLobby(t.target.inviterUid)) {
      fail(t, 'FOLLOW_TIMEOUT');
    }
    if (t.failed) {
      tickets.delete(t.id);
      return err(t.failed, t.failedOpts || {});
    }
    if (t.admitted) {
      const l = lobbies.get(t.admitted.lobbyId);
      const s = l && l.seats.get(t.admitted.seat);
      if (l && s && s.uid === t.uid && s.status === 'reserved') {
        tickets.delete(t.id);
        const isHost = t.target.type === 'lobby' && t.target.host === true;
        return { result: 'ok', data: joinData(l, t.admitted.seat, { uid: t.uid, uname: t.uname, host: isHost }) };
      }
      t.admitted = null;
    }
    return { result: 'queued', queued: queuedView(t) };
  }

  // DELETE /v1/queue/:ticket. null when unknown (as poll), else ok or QUEUE_TICKET_INVALID.
  function leave(ticketId, install) {
    const t = tickets.get(ticketId);
    if (!t) return null;
    if (t.install !== install) return err('QUEUE_TICKET_INVALID');
    tickets.delete(t.id);
    if (t.admitted) {
      const l = lobbies.get(t.admitted.lobbyId);
      if (l) l.seats.delete(t.admitted.seat);
      noteAll();
    }
    return { result: 'ok', data: {} };
  }

  // --- the internal API --------------------------------------------------------------------------------------------

  function checkHeartbeat(b) {
    const problems = [];
    if (!Number.isInteger(b.port) || !env.GAME_PORTS.includes(b.port)) problems.push('port is not one of GAME_PORTS');
    if (!Number.isInteger(b.wire) || b.wire < 1) problems.push('wire must be a positive integer');
    if (typeof b.fp !== 'string' || !FP_RE.test(b.fp)) problems.push('fp must be 16 lower-case hex characters');
    if (!STATES.includes(b.state)) problems.push(`state must be one of ${STATES.join(', ')}`);
    if (!Array.isArray(b.players) || b.players.length > MAX_PLAYERS
      || !b.players.every((x) => x && Number.isInteger(x.user_id) && x.user_id > 0 && typeof x.seat === 'string' && SEAT_RE.test(x.seat))) {
      problems.push('players must be at most 4 {user_id, seat}');
    }
    if (b.bots !== undefined && (!Number.isInteger(b.bots) || b.bots < 0 || b.bots > MAX_PLAYERS)) problems.push('bots must be 0..4');
    if (b.pid !== undefined && b.pid !== null && (!Number.isInteger(b.pid) || b.pid <= 0)) problems.push('pid must be a positive integer');
    if (b.admits_spectators !== undefined && typeof b.admits_spectators !== 'boolean') problems.push('admits_spectators must be a boolean');
    return problems;
  }

  // RJ 602: the heartbeat's mode, arena and join policy (all optional; a value that is no key is none), logged when they
  // change. A Quickplay lobby's policy is always `friends`. A policy turned INVITE ONLY refuses, at the next drain (the
  // sweep's, within a second), the friends waiting on the lobby whom nobody there invited.
  function noteLobbyDetails(lobby, b) {
    const was = `${lobby.mode || '-'} ${lobby.arena || '-'}`;
    lobby.mode = displayKey(b.mode);
    lobby.arena = displayKey(b.arena);
    const shown = `${lobby.mode || '-'} ${lobby.arena || '-'}`;
    if (shown !== was) logger.info(`[match] lobby ${lobby.id} plays ${shown}`);
    const policy = lobby.privateCode ? joinPolicyOf(b.join_policy) : 'friends';
    if (policy !== lobby.joinPolicy) logger.info(`[match] lobby ${lobby.id} join policy ${lobby.joinPolicy} -> ${policy}`);
    lobby.joinPolicy = policy;
  }

  function reconcileSeats(lobby, players) {
    const listed = new Map(players.map((x) => [x.seat, x.user_id]));
    for (const [seat, s] of lobby.seats) {
      if (s.status === 'seated' && !listed.has(seat)) lobby.seats.delete(seat);
    }
    for (const [seat, uid] of listed) {
      const s = lobby.seats.get(seat);
      if (s && s.uid === uid) {
        takeSeat(s);
        lobby.everSeated.add(uid);
      } else if (!s && lobby.adopted) {
        lobby.seats.set(seat, { uid, uname: '', status: 'seated', expiresAt: Infinity, takenAt: ++seatsTaken });
        lobby.everSeated.add(uid);
      } else {
        logger.warn(`[match] lobby ${lobby.id} reports user ${uid} in seat ${seat}, which is not theirs; ignored`);
      }
    }
  }

  // POST /internal/v1/lobby/heartbeat, after the lobby key verified. An unknown lobby is adopted.
  function heartbeat(lobbyId, b) {
    return locked(() => heartbeatLocked(lobbyId, b));
  }

  async function heartbeatLocked(lobbyId, b) {
    const problems = checkHeartbeat(b);
    if (problems.length) return err('VALIDATION', { message: `Bad heartbeat: ${problems.join('; ')}.` });
    let lobby = lobbies.get(lobbyId);
    if (!lobby) {
      if (portHeld(b.port)) {
        logger.warn(`[match] lobby ${lobbyId} heartbeats on UDP ${b.port}, which another lobby holds; not adopted`);
        return err('VALIDATION', { message: 'That port belongs to another lobby.', status: 409 });
      }
      const code = normalizeCode(b.private_code);
      lobby = newLobby({ id: lobbyId, wire: b.wire, fp: b.fp, port: b.port, state: b.state, adopted: true, privateCode: CODE_RE.test(code) ? code : '' });
      lobbies.set(lobbyId, lobby);
      logger.info(`[match] lobby ${lobbyId} adopted: wire ${b.wire} fp ${b.fp} UDP ${b.port} ${b.state}, ${b.players.length} players`);
    } else if (lobby.port !== b.port || lobby.wire !== b.wire || lobby.fp !== b.fp) {
      logger.warn(`[match] lobby ${lobbyId} heartbeat disagrees with the registry (port/wire/fp); ignored`);
      return err('VALIDATION', { message: 'That heartbeat does not match this lobby.', status: 409 });
    }
    const wasState = lobby.state;
    if (!lobby.heartbeated) {
      lobby.heartbeated = true;
      // A server of this protocol booted: whatever early deaths came before were not a loop.
      crashes.delete(protocolKey(lobby.wire, lobby.fp));
    }
    lobby.lastHeartbeat = now();
    lobby.state = b.state;
    lobby.bots = b.bots || 0;
    if (Number.isInteger(b.pid)) lobby.pid = b.pid;
    const admitted = lobby.admitsSpectators;
    lobby.admitsSpectators = b.admits_spectators === true;
    noteLobbyDetails(lobby, b);
    reconcileSeats(lobby, b.players);
    if (wasState !== lobby.state) logger.info(`[match] lobby ${lobbyId} ${wasState} -> ${lobby.state}`);
    if (admitted !== lobby.admitsSpectators) {
      logger.info(`[match] lobby ${lobbyId} ${lobby.admitsSpectators ? 'admits' : 'no longer admits'} spectators`);
    }
    if (seatable(lobby)) await drainLocked();
    return { result: 'ok', data: {} };
  }

  function seatCheck(lobbyId, b) {
    const lobby = lobbies.get(lobbyId);
    if (!lobby) return { error: err('LOBBY_NOT_FOUND', { message: 'This lobby is not registered; send a heartbeat.' }) };
    if (!b || !Number.isInteger(b.user_id) || b.user_id <= 0 || typeof b.seat !== 'string' || !SEAT_RE.test(b.seat)) {
      return { error: err('VALIDATION', { message: 'Send {user_id, seat}.' }) };
    }
    return { lobby };
  }

  // POST /internal/v1/lobby/player-joined {user_id, seat}: the seat's reservation becomes a seated player.
  function playerJoined(lobbyId, b) {
    const { lobby, error } = seatCheck(lobbyId, b);
    if (error) return error;
    const s = lobby.seats.get(b.seat);
    if (s && s.uid === b.user_id) {
      takeSeat(s);
      s.expiresAt = Infinity;
    } else if (!s && lobby.adopted) {
      lobby.seats.set(b.seat, { uid: b.user_id, uname: '', status: 'seated', expiresAt: Infinity, takenAt: ++seatsTaken });
    } else {
      logger.warn(`[match] lobby ${lobbyId}: user ${b.user_id} joined seat ${b.seat}, which is not theirs`);
      return err('VALIDATION', { message: "That seat isn't this player's.", status: 409 });
    }
    lobby.everSeated.add(b.user_id);
    lobby.emptySince = null;
    noteAll();
    return { result: 'ok', data: {} };
  }

  // POST /internal/v1/lobby/player-left {user_id, seat}: frees the seat, nothing more.
  function playerLeft(lobbyId, b) {
    return locked(async () => {
      const { lobby, error } = seatCheck(lobbyId, b);
      if (error) return error;
      const s = lobby.seats.get(b.seat);
      if (s && s.uid === b.user_id) lobby.seats.delete(b.seat);
      if (seatable(lobby)) await drainLocked();
      return { result: 'ok', data: {} };
    });
  }

  // Whether user <uid> took a seat in lobby <lobbyId> (match results and accolades accept only those).
  function verifiedSeat(lobbyId, uid) {
    const lobby = lobbies.get(lobbyId);
    return !!lobby && lobby.everSeated.has(uid);
  }

  // --- the sweep ---------------------------------------------------------------------------------------------------

  async function sweepLocked() {
    const t = now();
    if (!graceDone && !inGrace()) {
      graceDone = true;
      const strays = (await host.ownServers()).filter((s) => !lobbies.has(s.lobbyId));
      for (const s of strays) {
        logger.warn(`[match] stopping lobby ${s.lobbyId} (pid ${s.pid}): it has not heartbeated since this brain started`);
        await host.stop(s.lobbyId);
      }
      logger.info(`[match] adoption window closed: ${lobbies.size} lobbies, ${strays.length} strays stopped`);
    }

    if (t - lastLogMaintenance >= LOG_MAINTENANCE_MS && typeof host.maintainLogs === 'function') {
      lastLogMaintenance = t;
      const r = host.maintainLogs();
      if (r && (r.rotated || r.deleted)) logger.info(`[match] server logs: ${r.rotated} capped, ${r.deleted} deleted`);
    }

    for (const lobby of [...lobbies.values()]) {
      if (t - lobby.lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {
        // A server that hangs (or dies unseen, after a brain restart) before its first heartbeat is an early death too.
        if (!lobby.heartbeated && !lobby.adopted) recordEarlyDeath(lobby, 'no heartbeat within 45 s of its spawn');
        await endLobby(lobby, 'no heartbeat for 45 s', true);
        continue;
      }
      for (const [seat, s] of lobby.seats) {
        if (s.status === 'reserved' && s.expiresAt <= t) lobby.seats.delete(seat);
      }
      const humans = lobby.seats.size + waitingFor(lobby);
      if (humans > 0 || lobby.state === 'BOOTING') {
        lobby.emptySince = null;
      } else if (lobby.state === 'POSTGAME') {
        await endLobby(lobby, 'empty after POSTGAME');
      } else {
        if (lobby.emptySince === null) lobby.emptySince = t;
        if (t - lobby.emptySince >= EMPTY_LOBBY_MS) await endLobby(lobby, `empty for 120 s in ${lobby.state}`);
      }
    }

    for (const [id, tk] of tickets) {
      const lost = t - tk.lastPoll > ttlOf(tk);
      if (tk.admitted) {
        const l = lobbies.get(tk.admitted.lobbyId);
        if (!l || !l.seats.has(tk.admitted.seat)) tk.admitted = null;
      }
      if (lost) {
        if (tk.admitted) {
          const l = lobbies.get(tk.admitted.lobbyId);
          if (l) l.seats.delete(tk.admitted.seat);
        }
        tickets.delete(id);
      }
    }
    sweepParties();
    await drainLocked();
  }

  function sweep() {
    return locked(sweepLocked);
  }

  // A deleted account (RJ 473, DELETE /v1/me): its reserved seats and waiting tickets go. A seat it has taken stays;
  // the match plays on, and the brain ignores its results for the gone account. Its followers (RJ 458) learn that its
  // invites are gone.
  function dropPlayer(uid) {
    return locked(async () => {
      releasePlayer(uid);
      for (const t of tickets.values()) if (isFollowing(t) && t.target.inviterUid === uid) fail(t, 'INVITE_INVALID');
    });
  }

  // A block between users a and b (RJ 496): every ticket join_user made for one to follow the other goes (a follow,
  // or the lobby wait it started as or turned into), and with it any seat it was admitted to. The next poll of a
  // dropped ticket answers QUEUE_TICKET_INVALID, as for any ticket the registry no longer holds (gap-fill: dropped, not
  // failed, so the blocked player learns nothing). friendOnly (the end of a friendship): only the tickets join_user
  // {friend} made; a follow from an invite link stands, as the link does. Resolves how many went.
  function dropFollowsBetween(a, b, { friendOnly = false } = {}) {
    return locked(async () => {
      let n = 0;
      for (const [id, t] of tickets) {
        if (!((t.uid === a && t.follows === b) || (t.uid === b && t.follows === a))) continue;
        if (friendOnly && !t.viaFriend) continue;
        if (t.admitted) {
          const l = lobbies.get(t.admitted.lobbyId);
          if (l) l.seats.delete(t.admitted.seat);
        }
        tickets.delete(id);
        n++;
      }
      return n;
    });
  }

  // Where user <uid> is (RJ 496): 'match' or 'lobby' while they hold a seat, else null.
  function presenceOf(uid) {
    const p = presence.get(uid);
    return p ? p.where : null;
  }

  // RJ 602: the lobby user <uid> holds a seat in, as their friends read it (lobbyView(), with `members`), else null. As
  // of the last change heard (onPresence), as presenceOf() is. A copy.
  function lobbyOf(uid) {
    const p = presence.get(uid);
    return p ? { ...p.lobby, members: [...p.lobby.members] } : null;
  }

  // Whether lobby <lobbyId> is a private one (RJ 498: its matches earn no stats): spawned for create_private, or adopted
  // from a heartbeat naming its code.
  function isPrivate(lobbyId) {
    const lobby = lobbies.get(lobbyId);
    return !!lobby && !!lobby.privateCode;
  }

  // Whether user <uid> holds a seat (reserved or taken) or a ticket, or (RJ 604) is in a party: the guest cull (RJ 493)
  // passes such a player by.
  function holds(uid) {
    if (parties.of(uid)) return true;
    for (const lobby of lobbies.values()) {
      for (const s of lobby.seats.values()) if (s.uid === uid) return true;
    }
    for (const t of tickets.values()) if (t.uid === uid) return true;
    return false;
  }

  return {
    join, poll, leave, heartbeat, playerJoined, playerLeft, verifiedSeat, isPrivate, sweep, drain,
    releasePlayer: dropPlayer,
    holds,
    dropFollowsBetween,
    presenceOf,
    lobbyOf,
    // fn(uids): the players whose presence changed (RJ 496). Called after the change, synchronously; must not throw.
    onPresence(fn) { presenceListeners.push(fn); },
    // RJ 604: parties.
    joinParty,
    leaveParty,
    partyBlock,
    partyUnfriend,
    notePoll,
    partyOf,
    partyMates,
    // fn(uids): the players whose party view changed (RJ 604), after the change, as onPresence.
    onParty(fn) { partyListeners.push(fn); },
    inGrace,
    start() {
      bootedAt = now();
      graceDone = false;
      if (!sweepTimer) {
        sweepTimer = setInterval(() => {
          sweep().catch((e) => logger.error('[match] sweep failed:', e));
        }, SWEEP_MS);
      }
    },
    stop() {
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
    },
    // Tests and diagnostics.
    get lobbies() { return lobbies; },
    get tickets() { return tickets; },
    get crashes() { return crashes; },
    get parties() { return parties; },
  };
}

module.exports = {
  createMatchRegistry, brainUrlFor, MAX_PLAYERS, BOOT_GRACE_MS, HEARTBEAT_TIMEOUT_MS, EMPTY_LOBBY_MS, SEAT_RESERVATION_MS,
  ADMITTED_HOLD_MS, TICKET_TTL_MS, POLL_MS, BOOT_POLL_MS, LOBBY_ID_RE, CODE_RE, CRASH_LOOP_LIMIT, CRASH_COOLDOWN_MS,
  FOLLOW_WINDOW_MS, JOIN_POLICIES, PARTIES_OFF, NOT_IN_PARTY, PARTY_LEADER,
};
