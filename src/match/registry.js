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
// Parties (RJ 604 stage 1; Wobble Planet specs/friends.md, 2.9): a party is one place, the leader's. Membership is
// parties.js's (in memory, a restart ends every party); the registry does the rest, under the lock like every other
// change, and tells its party listeners (onParty) whose party view changed after each operation, as it does presence:
// - The party's lobby (partyLobby()): where the leader holds a seat of their own (reserved or taken; the newest, as
//   seatLobbies() ranks them; not one the party returned from), else where a seat is kept for the leader. Its members
//   are there, or have a seat held for them there.
// - Held seats (settleParty(), at every drain and after every party change): every member not seated in the party's
//   lobby has a seat held there (reserved, marked `call` with the party's id: their view's `call`), made while the lobby
//   has room (before the lobby wait and Quickplay get a seat that opens: callParties() runs first in every drain), and
//   made again for ADMITTED_HOLD_MS each time its window runs out, for as long as they stay a member not seated there
//   (gap-fill: renewed in place, so the seat is never free between two calls); an away member's is simply kept. A held
//   seat anywhere else goes. A held seat counts for room (`free`, Quickplay, every join) but is not where the member is:
//   it is left out of seatLobbies() (so of presence, lobbyOf()'s members, a follow of them and INVITE ONLY's
//   who-is-there) until join_party takes it.
// - Kept seats (keepDropped()): a member's (the leader's too) seat in the party's lobby that goes while they are a member
//   -- the game server's player-left, or (gap-fill) a heartbeat that no longer lists them -- becomes a held seat there at
//   once, under a new seat id (gap-fill: a game server never sees one seat id twice). The leader's kept seat keeps the
//   party in that lobby. A leader's reservation that lapses is not kept (gap-fill: not player-left; the party leaves).
// - joinParty() (POST /v1/party/join) puts a player in the inviter's party, made if there is none with the inviter
//   leading; {party: null} when the inviter's app has not polled with party=1 within the follow window and leads none.
//   Then PARTY_FULL at 4, PARTY_OTHER_VERSION against the party's protocol (its leader's latest; with no party, the
//   inviter's), PARTY_MATCH_FULL while the party has a lobby with no room for the joiner -- each refusal changing
//   nothing. A join holds the joiner's seat in the party's lobby at once, leaves their old party, and gives up their
//   tickets (gap-fill: their own waits are moot once the party decides where they go). Nothing under the lock touches
//   the database: the route reads the blocks against the members before (PARTY_UNAVAILABLE) and again after the join
//   (partyMates()), taking the joiner out again when one landed meanwhile.
// - join_party: a seat of the caller's own there, seated or reserved (a stale retry: that seat again, a fresh
//   reservation, never a second), else their held or kept seat (then a 60 s reservation), else a free seat there
//   (seatable with room), else LOBBY_FULL; no lobby wait. Never refused for a lobby's policy. The leader may take back a
//   kept seat of their own. Every refusal comes before anything changes: the caller's other reservations go only once
//   the seat is theirs.
// - The leader's own joins (every mode but join_party): PARTY_AWAY while another member is away (before anything
//   changes); then only where every member fits: Quickplay counts every member (seatsFor()); a join_private, a
//   join_user (a seat, its lobby wait, a follow that resolves) needs a free seat for each member who holds none there
//   (seatsNeeded()), else LOBBY_FULL "That lobby doesn't have room for your party." (PARTY_NO_ROOM). HOST's own lobby is
//   new, so it always fits (gap-fill: its creator's ticket is never refused for the party). A follow or wait that seats
//   the leader later is not refused PARTY_AWAY (gap-fill: the start was the request; an away member's seat is kept).
// - A member's own joins (every mode but join_party) take them out of the party first; join_user {friend} naming their
//   own leader is join_party (while parties are on).
// - Leaving (LEAVE, KICK, the away kick, a block, the end of a friendship, an account's delete, another party's
//   invite, an own join): the member's held seat goes; a seat they hold of their own stays. A leader leaving passes the
//   lead (parties.passLead()); a party left with one member ends, `ended` for that one. party_exit for the one who goes:
//   `inactive` (the away kick), `kicked` (by: the leader's name), `removed` (a block, either side, gap-fill for the
//   blocker; the end of a friendship); none for their own leave or move, nor for an account's delete.
// - The away kick (sweepParties()): a member away for server.party_away_kick_sec (from their away mark, else from the
//   last time the brain heard from them) is removed, `inactive`.
// - POST /v1/party/return (returnParty()): the party leaves its lobby. The leader's reservations and kept seat there go;
//   a seat they took is marked `parted` (they are still connected until the game server says otherwise, so it stays a
//   seat for presence and room, but is no longer the party's lobby, and is not kept when it goes), and so is every
//   member's seat there; every held seat goes. Given the ref of the lobby the client left, nothing happens unless the
//   party is still in that one.
// - flags.parties (or flags.friends) off: no held seats, no party room, no PARTY_AWAY, and the sweep ends every party
//   (with no party_exit).
// - Loadouts (RJ 612; specs/friends.md 2.9's `loadout`): each member's whole loadout is on their member (parties.js) and
//   in partyShared(), so it is in every member's view and in the party's sig: a change wakes every member's held poll.
//   Gap-fill (2026-12-20): kept in memory, not read per poll -- the hub builds a view from memory on every wake (a
//   presence, an away) and a member may poll 360 times an hour. Read when a member enters a party: joinParty() reads the
//   joiner, the inviter (so the leader of a party the join makes) and the party's members, each but the joiner only
//   while theirs is not known, through readLoadout, outside the lock, before the join's answer. Replaced by each equip
//   (noteLoadout(): PUT /v1/me/loadout's ok answer), and an equip landing while a read of that account is in flight wins
//   over the read (readLoadouts()). A read that fails is logged and takes nothing away: a known loadout stands, one not
//   known stays the base look (every slot "") until their next equip or the party's next join, a refused one included.
//   A joiner the read finds no account for (deleted meanwhile) is refused AUTH_INVALID. The shop closed: readLoadout
//   answers every slot "" without a read (storage/shop.js partyLoadout), and no equip lands.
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
const { PARTY_AWAY_KICK_SEC } = require('../config/remoteSchema');
const { SLOTS, ITEM_ID_RE, emptyLoadout } = require('../contract/shop');

const MAX_PLAYERS = 4;
const BOOT_GRACE_MS = 30 * 1000;
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;
const EMPTY_LOBBY_MS = 120 * 1000;
const SEAT_RESERVATION_MS = JOIN_TTL_SEC * 1000;
// An admitted ticket holds its seat this long for the poll that collects the token.
const ADMITTED_HOLD_MS = 15 * 1000;
// A seated seat a heartbeat leaves out goes only once the brain has not seen it (its player-joined, or a heartbeat
// listing it) for this long. A game server sends its requests side by side, so a heartbeat built before a player-joined
// can arrive after it (gap-fill, 2026-12-19: it took a party member's new seat, and the game server's every report of
// it after was "not theirs"). Past the game server's 5 s request timeout; a seat that really went without player-left
// still goes at the next heartbeat after it.
const SEAT_LIST_GRACE_MS = 10 * 1000;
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
// RJ 604: the VALIDATION texts of join_party, kick and return (gap-fill).
const PARTIES_OFF = 'Parties are off right now.';
const NOT_IN_PARTY = "You're not in a party.";
const PARTY_LEADER = 'You lead this party.';
const NOT_LEADER = "You don't lead a party.";
const NOT_A_MEMBER = "That pilot isn't in your party.";
// RJ 604: the leader's LOBBY_FULL where the party does not fit (spec 2.9).
const PARTY_NO_ROOM = "That lobby doesn't have room for your party.";
// RJ 604: server.party_away_kick_sec's default (spec 2.9).
const DEFAULT_AWAY_KICK_SEC = 120;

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

// RJ 612: a loadout as the party view shows it: every slot of SLOTS, an item id or "" (anything else, or none, "").
function wornOf(l) {
  const out = emptyLoadout();
  if (l && typeof l === 'object') {
    for (const s of SLOTS) if (typeof l[s] === 'string' && ITEM_ID_RE.test(l[s])) out[s] = l[s];
  }
  return Object.freeze(out);
}

// A lobby's opaque name in a friend's view: equal for the same lobby, says nothing of its id.
function lobbyRef(id) {
  return crypto.createHash('sha256').update(`lobby:${id}`).digest('base64url').slice(0, 12);
}

// env: {ENV, JOIN_KEY, LOBBY_MASTER_KEY, INTERNAL_PORT, GAME_HOST, GAME_PORTS}. manifest: {read()}. host: host.js's
// createHost() or a test double. config: () => the remote config view. readLoadout (RJ 612): uid -> a promise of what
// they wear (storage/shop.js partyLoadout over the brain's catalog; null for no such account); none: every member wears
// the base look until an equip.
function createMatchRegistry({
  env, manifest, host, config,
  readLoadout = null,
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
  // RJ 604: the parties, and who hears of a party view's change; partyId -> {sig, uids}, and uid -> the `at` of their
  // shown party_exit, as of the last noteParties().
  const parties = createParties({ now, windowMs: followWindowMs, newId: () => randomId(8) });
  const partyListeners = [];
  let partySigs = new Map();
  let exitSigs = new Map();
  let partiesWereOn = true;
  // RJ 612: uid -> {n: their loadout reads in flight, newer: the loadout an equip noted meanwhile, or null}.
  const loadoutReads = new Map();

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

  // A seat's rank among a player's seats: a reservation first, else the one taken last.
  const seatRank = (s) => (s.status === 'reserved' ? Infinity : s.takenAt || 0);

  // uid -> the lobby where that player is: their reservation if they hold one, else the seat they took last (RJ 602: a
  // server that has not yet seen a player leave still lists them, and the lobby they moved to is the one their friends
  // see and follow). RJ 604: a seat held for a party member (a call, a kept seat) is not where they are until they take
  // it.
  function seatLobbies() {
    const best = new Map();
    for (const l of lobbies.values()) {
      for (const s of l.seats.values()) {
        if (s.call) continue;
        const held = best.get(s.uid);
        if (!held || seatRank(s) > held.rank) best.set(s.uid, { l, rank: seatRank(s) });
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
    s.seenAt = now();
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
  // party's leader, every other member (one seat each, a follower or not; spec 2.9: Quickplay counts every member).
  function seatsFor(uid, wire, fp) {
    const followers = followersOf(uid, wire, fp);
    let n = 1 + followers.length;
    const party = partiesOn() ? parties.ledBy(uid) : null;
    if (party) {
      const following = new Set(followers.map((t) => t.uid));
      for (const m of party.members.keys()) if (m !== uid && !following.has(m)) n++;
    }
    return Math.min(MAX_PLAYERS, n);
  }

  // RJ 604: the seats user <uid> needs in <lobby> for themselves and, when they lead a party, its members: everyone of
  // them who holds no seat there yet (a held one counts: it is theirs already). 1 for anyone else.
  function seatsNeeded(uid, lobby) {
    const party = partiesOn() ? parties.ledBy(uid) : null;
    if (!party) return 1;
    const there = new Set();
    for (const s of lobby.seats.values()) if (s.parted !== party.id) there.add(s.uid);
    let n = 0;
    for (const m of party.members.keys()) if (!there.has(m)) n++;
    return n;
  }

  // RJ 604: whether <lobby> has a free seat for each of the <need> (seatsNeeded()).
  function roomFor(lobby, need) {
    return MAX_PLAYERS - occupancy(lobby) >= need;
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

  // User <uid> holds a seat in <lobby>. RJ 604: first, if <uid> leads a party, its members' seats are held there
  // (settleParty: the party fits by the time its leader is seated, and followers must not take its seats). Then each
  // live follower is seated there while it is seatable with room, FIFO; the rest wait for it (not seatable, or full).
  // A follower on another protocol is told LOBBY_WRONG_VERSION; a follower who leads a party that does not fit,
  // LOBBY_FULL (PARTY_NO_ROOM). admit() brings a follower's own followers along, and every admit uses up a waiting
  // ticket, so this always ends.
  function followInto(lobby, uid) {
    const led = partiesOn() ? parties.ledBy(uid) : null;
    if (led) settleParty(led);
    for (const t of tickets.values()) {
      if (!isFollowing(t) || t.target.inviterUid !== uid) continue;
      const need = seatsNeeded(t.uid, lobby);
      if (t.wire !== lobby.wire || t.fp !== lobby.fp) fail(t, 'LOBBY_WRONG_VERSION');
      else if (refusedByPolicy(lobby, t)) fail(t, 'LOBBY_INVITE_ONLY');
      else if (need > 1 && !roomFor(lobby, need)) fail(t, 'LOBBY_FULL', { message: PARTY_NO_ROOM });
      else if (seatable(lobby) && hasRoom(lobby)) admit(t, lobby);
      else toLobbyWait(t, lobby);
    }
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
  // the lock. RJ 604: the parties' held seats first (a seat that opens in a party's lobby goes to a member not seated
  // there before the lobby wait or Quickplay).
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

  // server.party_away_kick_sec, in ms; its default while the view has none in range (the tolerant reader keeps one).
  function awayKickMs() {
    const s = config().server;
    const v = s ? s.party_away_kick_sec : undefined;
    const [lo, hi] = PARTY_AWAY_KICK_SEC;
    return (Number.isInteger(v) && v >= lo && v <= hi ? v : DEFAULT_AWAY_KICK_SEC) * 1000;
  }

  // The lobby where user <uid> holds a seat of their own -- not one held for them, and not one their party <party>
  // returned from -- the newest as seatLobbies() ranks them, or null.
  function ownSeatLobby(uid, party = null) {
    let best = null;
    let rank = -Infinity;
    for (const l of lobbies.values()) {
      for (const s of l.seats.values()) {
        if (s.uid !== uid || s.call || (party && s.parted === party.id)) continue;
        if (best === null || seatRank(s) > rank) {
          best = l;
          rank = seatRank(s);
        }
      }
    }
    return best;
  }

  // The seat id of user <uid>'s own seat in <lobby> (seated or reserved; not one held for them, not one their party
  // <party> returned from), the newest as seatLobbies() ranks them, or null.
  function ownSeatIn(lobby, uid, party) {
    let best = null;
    let rank = -Infinity;
    for (const [seat, s] of lobby.seats) {
      if (s.uid !== uid || s.call || s.parted === party.id) continue;
      if (best === null || seatRank(s) > rank) {
        best = seat;
        rank = seatRank(s);
      }
    }
    return best;
  }

  // Member <m>'s held seat (a call or a kept seat), while it is still there: {lobby, seat, s}, else null.
  function heldOf(party, m) {
    if (!m || !m.call) return null;
    const l = lobbies.get(m.call.lobbyId);
    const s = l && l.seats.get(m.call.seat);
    if (!s || s.uid !== m.uid || s.call !== party.id) return null;
    return { lobby: l, seat: m.call.seat, s };
  }

  // Member <m>'s held seat goes.
  function dropHeld(party, m) {
    const h = heldOf(party, m);
    if (h) h.lobby.seats.delete(h.seat);
    m.call = null;
  }

  // Holds a seat in <lobby> for member <m> of <party>: reserved, marked with the party, ADMITTED_HOLD_MS. kept: it is
  // their own seat, which went (keepDropped).
  function holdSeat(party, m, lobby, kept = false) {
    const seat = reserve(lobby, m, ADMITTED_HOLD_MS);
    const s = lobby.seats.get(seat);
    s.call = party.id;
    if (kept) s.kept = true;
    m.call = { lobbyId: lobby.id, seat };
    return seat;
  }

  // The party's lobby: where its leader holds a seat of their own, else where a seat is kept for them; null when neither.
  function partyLobby(party) {
    const own = ownSeatLobby(party.leader, party);
    if (own) return own;
    const h = heldOf(party, party.members.get(party.leader));
    return h ? h.lobby : null;
  }

  // Settles <party> against its lobby: a held seat anywhere else, or of a member seated there, goes; every member not
  // seated there holds one there, made while it has room, its window renewed when it runs out (the call made again). The
  // leader's own is only ever a kept one (it is what keeps the party's lobby when they have no seat of their own). A
  // member who needs one where there is no room leaves the party, `removed` (gap-fill, the review of 2026-12-17: the
  // party is one place, so no member waits on the menu while it is in a lobby; it happens only when a member's
  // reservation lapsed unused and the room went meanwhile, to bots or a stranger).
  function settleParty(party) {
    const L = partyLobby(party);
    const t = now();
    const noRoom = [];
    for (const m of parties.bySlot(party)) {
      let h = heldOf(party, m);
      if (!h) m.call = null;
      const wants = !!L && ownSeatLobby(m.uid, party) !== L;
      if (h && (!wants || h.lobby !== L)) {
        dropHeld(party, m);
        h = null;
      }
      if (!wants) continue;
      if (h) {
        if (h.s.expiresAt <= t) h.s.expiresAt = t + ADMITTED_HOLD_MS;
        continue;
      }
      if (m.uid === party.leader) continue;
      if (!hasRoom(L)) {
        noRoom.push(m.uid);
        continue;
      }
      holdSeat(party, m, L);
      logger.info(`[party] ${party.id}: ${m.uid} called to lobby ${L.id}`);
    }
    for (const uid of noRoom) {
      if (parties.of(uid) === party) removeLocked(uid, `no seat for them in lobby ${L.id}`, { reason: 'removed' });
    }
  }

  // Every party settled (settleParty). Every drain runs it first.
  function callParties() {
    if (!partiesOn() || inGrace() || !parties.size) return;
    for (const party of [...parties.all()]) settleParty(party);
  }

  // A seat <seat> (<s>, not held) of user s.uid in <lobby> is going: the game server's player-left, or its heartbeat no
  // longer lists it. A party member's seat in the party's lobby is kept: it becomes a seat held for them there, under a
  // new seat id. Returns whether it was kept (else the caller frees it).
  function keepDropped(lobby, seat, s) {
    if (!partiesOn() || s.call) return false;
    const party = parties.of(s.uid);
    if (!party || s.parted === party.id || partyLobby(party) !== lobby) return false;
    const m = party.members.get(s.uid);
    lobby.seats.delete(seat);
    dropHeld(party, m);
    holdSeat(party, m, lobby, true);
    logger.info(`[party] ${party.id}: ${s.uid}'s seat in lobby ${lobby.id} kept`);
    return true;
  }

  // LOBBY_NOT_FOUND's text for a party whose leader holds no seat.
  function notInLobby(party) {
    return `${party.members.get(party.leader).uname || 'Your leader'} isn't in a lobby right now.`;
  }

  // Whether a member of <party> other than <uid> is away.
  function someoneAway(party, uid) {
    for (const m of party.members.keys()) if (m !== uid && parties.away(m)) return true;
    return false;
  }

  // Ends <party> (why: for the log): every held seat goes. exits: the members still in it learn `ended` (not when the
  // flags end it: spec 2.9, a party that goes with no party_exit).
  function endParty(party, why, exits = true) {
    for (const m of party.members.values()) dropHeld(party, m);
    for (const m of parties.end(party)) if (exits && parties.saw(m)) parties.setExit(m.uid, 'ended');
    logger.info(`[party] ${party.id} ended: ${why}`);
  }

  // Takes <uid> out of their party, if any: their held seat goes, a seat of their own stays. exit: their party_exit
  // ({reason, by?}), or null for their own leave (any earlier party_exit is forgotten then; a leave while in no party
  // forgets nothing: a relaunch's start leave must not wipe "Kicked for inactivity."). A leader's going passes the lead;
  // a party left with one member ends. Returns whether they were in one.
  function removeLocked(uid, why, exit = null) {
    const party = parties.of(uid);
    if (!party) return false;
    if (!exit) parties.clearExit(uid);
    dropHeld(party, party.members.get(uid));
    const led = party.leader === uid;
    const from = led ? partyLobby(party) : null;
    const gone = parties.remove(uid);
    if (exit && parties.saw(gone)) parties.setExit(uid, exit.reason, exit.by);
    logger.info(`[party] ${party.id}: ${uid} left (${why})`);
    if (party.members.size < 2) {
      endParty(party, 'one member left');
      return true;
    }
    if (led) {
      logger.info(`[party] ${party.id}: the lead passed to ${parties.passLead(party)}`);
      if (from) stayIn(party, from);
    }
    settleParty(party);
    return true;
  }

  // A lead change keeps the party in its lobby <L> (gap-fill, the review of 2026-12-17): when the new leader holds a
  // seat there (their own, or one held for them), their own seats anywhere else are no longer the party's (`parted`),
  // so a stale one in another lobby (a server that has not yet seen them leave) does not pull the party there. A new
  // leader with no seat in <L> takes the party where they are, as before.
  function stayIn(party, L) {
    const uid = party.leader;
    const h = heldOf(party, party.members.get(uid));
    const there = (h && h.lobby === L) || [...L.seats.values()].some((s) => s.uid === uid && !s.call && s.parted !== party.id);
    if (!there) return;
    for (const l of lobbies.values()) {
      if (l === L) continue;
      for (const s of l.seats.values()) if (s.uid === uid && !s.call) s.parted = party.id;
    }
  }

  // The sweep's part: flags off ends every party (no party_exit); a member away for server.party_away_kick_sec goes,
  // `inactive`; a held seat no member's call points at goes (a safety net: every path that ends one drops it);
  // bookkeeping for apps and party_exits long gone is forgotten.
  function sweepParties() {
    for (const l of lobbies.values()) {
      for (const [seat, s] of [...l.seats]) {
        if (!s.call) continue;
        const party = parties.parties.get(s.call);
        const m = party && party.members.get(s.uid);
        if (!m || !m.call || m.call.lobbyId !== l.id || m.call.seat !== seat) l.seats.delete(seat);
      }
    }
    if (!partiesOn()) {
      if (partiesWereOn && parties.size) logger.info(`[party] parties are off (flags.parties or flags.friends): ending ${parties.size}`);
      partiesWereOn = false;
      for (const party of [...parties.all()]) endParty(party, 'parties are off', false);
      parties.prune();
      return;
    }
    partiesWereOn = true;
    const t = now();
    const kickMs = awayKickMs();
    for (const party of [...parties.all()]) {
      const due = [...party.members.keys()].filter((u) => parties.away(u) && t - parties.awaySince(u) >= kickMs);
      for (const uid of due) {
        if (parties.of(uid) === party) removeLocked(uid, `away for ${Math.round(kickMs / 1000)} s`, { reason: 'inactive' });
      }
      // One left alone by the others' kicks, and away too long as well, was kicked too: `inactive`, not `ended`. Every
      // exit set in this sweep is at t or later (the clock read once above; setExit reads it again).
      for (const uid of due) {
        const e = parties.exits.get(uid);
        if (e && e.reason === 'ended' && e.at >= t) e.reason = 'inactive';
      }
    }
    parties.prune();
  }

  // What every member of <party> reads alike (partyOf() adds the viewer's call), and the lobby it is in.
  function partyShared(party) {
    const L = partyLobby(party);
    const members = parties.bySlot(party).map((m) => ({
      user_id: m.uid, username: m.uname, slot: m.slot, guest: m.guest,
      with_leader: !!L && ownSeatLobby(m.uid, party) === L,
      away: parties.away(m.uid),
      loadout: { ...m.loadout },
    }));
    const view = { id: party.id, leader: party.leader, members };
    if (L) {
      const { members: seated, ...lobby } = lobbyView(L);
      view.lobby = { ...lobby, free: Math.max(0, MAX_PLAYERS - occupancy(L)) };
    }
    return { L, view };
  }

  // Member <m>'s call as their view shows it: their held seat in the party's lobby <L>, else null.
  function callOf(party, m, L) {
    const h = L ? heldOf(party, m) : null;
    return h && h.lobby === L ? h : null;
  }

  function partySig(party) {
    const { L, view } = partyShared(party);
    return JSON.stringify([view, parties.bySlot(party).map((m) => (callOf(party, m, L) ? L.ref : null))]);
  }

  // Compares every party (its members, names, slots, away, with_leader, lead, lobby and its free seats, and calls) and
  // every shown party_exit with the last time, and tells the listeners every player whose view changed, anyone who left
  // included. Presence moves with presence (onPresence). Never throws.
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
    const exits = parties.shownExits();
    for (const [uid, at] of exits) if (exitSigs.get(uid) !== at) changed.add(uid);
    for (const uid of exitSigs.keys()) if (!exits.has(uid)) changed.add(uid);
    exitSigs = exits;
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
        // RJ 604: a party's leader only where the party fits (HOST's own new lobby always does).
        const need = t.target.host ? 1 : seatsNeeded(t.uid, l);
        if (roomFor(l, need)) admit(t, l);
        else if (need > 1) fail(t, 'LOBBY_FULL', { message: PARTY_NO_ROOM });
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
      // RJ 604 (specs/friends.md 2.9). join_user {friend} naming the caller's own leader is join_party.
      let mode = p.mode;
      const mine = parties.of(p.uid);
      if (mode === 'join_user' && partiesOn() && mine && mine.leader !== p.uid && p.inviter && p.inviter.friend === true
        && p.inviter.uid === mine.leader) mode = 'join_party';
      if (mode !== 'join_party' && mine) {
        // A member's own join takes them out of the party first (gap-fill: on the request, whether or not the join then
        // succeeds; the client confirms before it sends one); the leader's is refused while a member is away.
        if (mine.leader !== p.uid) removeLocked(p.uid, `their own ${mode}`);
        else if (partiesOn() && someoneAway(mine, p.uid)) return err('PARTY_AWAY');
      }
      // Every join but join_party gives up the caller's reservations (a seat held for them included); join_party does
      // so only once it is sure of its seat (nothing changes before its refusals).
      if (mode !== 'join_party') releasePlayer(p.uid);
      const who = { uid: p.uid, uname: p.uname, install: p.install, wire: p.wire, fp: p.fp };

      if (mode === 'join_private') {
        const code = normalizeCode(p.code);
        const l = CODE_RE.test(code) ? findByCode(code) : null;
        if (!l) {
          // A restarted brain has not heard from every lobby yet: wait for the heartbeats before saying "no such lobby".
          if (inGrace() && CODE_RE.test(code)) return { result: 'queued', queued: queuedView(enqueue({ ...who, target: { type: 'code', code } })) };
          return err('LOBBY_NOT_FOUND');
        }
        if (l.wire !== p.wire || l.fp !== p.fp) return err('LOBBY_WRONG_VERSION');
        const need = seatsNeeded(p.uid, l);
        if (need > 1 && !roomFor(l, need)) return err('LOBBY_FULL', { message: PARTY_NO_ROOM });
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

      if (mode === 'join_user') {
        const inviter = p.inviter;
        if (!inviter || inviter.uid === p.uid) return err('VALIDATION', { message: "That's your own invite." });
        // RJ 602: who the joiner came by (a friend, not a link) and who had a live in-app invite out to them.
        const came = { follows: inviter.uid, viaFriend: inviter.friend === true, invitedBy: [...(p.invitedBy || [])] };
        const l = seatLobby(inviter.uid);
        if (l) {
          if (l.wire !== p.wire || l.fp !== p.fp) return err('LOBBY_WRONG_VERSION');
          if (refusedByPolicy(l, came)) return err('LOBBY_INVITE_ONLY');
          const need = seatsNeeded(p.uid, l);
          if (need > 1 && !roomFor(l, need)) return err('LOBBY_FULL', { message: PARTY_NO_ROOM });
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

      // RJ 604: a party member (or a leader taking back their kept seat) into the party's lobby (specs/friends.md, 2.9).
      // Every refusal comes before anything changes; the caller's other reservations go only with a seat in hand.
      if (mode === 'join_party') {
        if (!partiesOn()) return err('VALIDATION', { message: PARTIES_OFF });
        const party = parties.of(p.uid);
        if (!party) return err('VALIDATION', { message: NOT_IN_PARTY });
        const kept = heldFor(p.uid);
        if (party.leader === p.uid && !kept) return err('VALIDATION', { message: PARTY_LEADER });
        parties.noteCall(p.uid, p);
        const l = partyLobby(party);
        if (!l) return err('LOBBY_NOT_FOUND', { message: notInLobby(party) });
        if (l.wire !== p.wire || l.fp !== p.fp) return err('LOBBY_WRONG_VERSION');
        const m = party.members.get(p.uid);
        // A caller already seated or reserved there (a stale retry) gets that seat again, a fresh reservation, never a
        // second one.
        const own = ownSeatIn(l, p.uid, party);
        if (own) {
          dropHeld(party, m);
          releasePlayer(p.uid, { lobby: l, seat: own });
          l.seats.get(own).status = 'reserved';
          followInto(l, p.uid);
          return { result: 'ok', data: joinData(l, own, { ...who, host: false }) };
        }
        if (kept && kept.lobby === l) {
          releasePlayer(p.uid, kept);
          const s = l.seats.get(kept.seat);
          delete s.call;
          delete s.kept;
          m.call = null;
          logger.info(`[party] ${party.id}: ${p.uid} took their seat in lobby ${l.id}`);
          followInto(l, p.uid);
          return { result: 'ok', data: joinData(l, kept.seat, { ...who, host: false }) };
        }
        if (seatable(l) && hasRoom(l) && !inGrace()) {
          dropHeld(party, m);
          releasePlayer(p.uid);
          const seat = reserve(l, who, SEAT_RESERVATION_MS);
          followInto(l, p.uid);
          return { result: 'ok', data: joinData(l, seat, { ...who, host: false }) };
        }
        return err('LOBBY_FULL');
      }

      if (route.result !== 'ok') return err('SERVER_BEHIND');

      if (mode === 'create_private') {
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

  // RJ 604: the seat join_party would take for user <uid>: their held (or kept) seat in their party's lobby, {lobby,
  // seat}, or null. Kept through join()'s releasePlayer, whatever the join's outcome (a refusal changes nothing).
  function heldFor(uid) {
    const party = partiesOn() ? parties.of(uid) : null;
    if (!party) return null;
    const L = partyLobby(party);
    const h = callOf(party, party.members.get(uid), L);
    return h ? { lobby: h.lobby, seat: h.seat } : null;
  }

  // --- parties' operations (RJ 604) --------------------------------------------------------------------------------

  // PARTY_OTHER_VERSION for a joiner on (wire, fp) against the party's protocol <lead> (spec 2.9: saying who must
  // update; <name> the inviter), or null when they match or either is not known.
  function versionRefusal(wire, fp, lead, name) {
    if (!lead || !Number.isInteger(wire) || typeof fp !== 'string' || fp === '') return null;
    const mine = fp.toLowerCase();
    if (wire === lead.wire && mine === lead.fp) return null;
    const who = name || 'your friend';
    if (wire < lead.wire) {
      return err('PARTY_OTHER_VERSION', {
        message: `Update Rift Jumpers to join ${who}'s party.`, action: { kind: 'open_store', label: 'Update' },
        details: { update: 'you' },
      });
    }
    if (wire > lead.wire) {
      return err('PARTY_OTHER_VERSION', {
        message: `${who} needs to update Rift Jumpers first.`, action: { kind: 'dismiss' }, details: { update: 'them' },
      });
    }
    return err('PARTY_OTHER_VERSION', {
      message: `You and ${who} are on different builds of Rift Jumpers.`, action: { kind: 'dismiss' },
      details: { update: 'both' },
    });
  }

  // RJ 612: the loadouts join <p> needs, read outside the lock (the database): the joiner's always; the inviter's and
  // each of their party's members' while it is not known. Whether a party can form is not looked at here: that is
  // settled under the lock, and may change before it. Each account is registered while the read is in flight, so that an
  // equip landing meanwhile (noteLoadout) wins over the read it raced. Never rejects: a read that fails is logged, and
  // leaves what was known. Resolves {gone, get(uid): their loadout or null (not known), done()}: gone, no account for
  // the joiner; done() once the reads are applied.
  async function readLoadouts(p) {
    const target = parties.of(p.inviter.uid);
    const ids = new Set([p.uid, p.inviter.uid, ...(target ? target.members.keys() : [])]);
    const got = new Map(); // uid -> what is known, before a read or by one
    for (const uid of ids) {
      const m = parties.member(uid);
      if (m && m.loadoutKnown) got.set(uid, m.loadout);
      const r = loadoutReads.get(uid) || { n: 0, newer: null };
      r.n++;
      loadoutReads.set(uid, r);
    }
    let gone = false;
    await Promise.all([...ids].filter((uid) => uid === p.uid || !got.has(uid)).map(async (uid) => {
      try {
        const l = await readLoadout(uid);
        if (l === null && uid === p.uid) gone = true;
        got.set(uid, wornOf(l));
      } catch (e) {
        logger.error(`[party] reading user ${uid}'s loadout failed: ${e && e.message}; `
          + (got.has(uid) ? 'what they wore stands' : "the base look until their next equip or the party's next join"));
      }
    }));
    return {
      gone,
      get(uid) {
        const r = loadoutReads.get(uid);
        return (ids.has(uid) && r && r.newer) || got.get(uid) || null;
      },
      done() {
        for (const uid of ids) if (--loadoutReads.get(uid).n <= 0) loadoutReads.delete(uid);
      },
    };
  }

  // RJ 612: every member of <party> whose loadout is not known wears what the join read (<worn>, readLoadouts()'s, or
  // null), if it did. A known one is as fresh as any read: every equip since replaced it.
  function wearAll(party, worn) {
    if (!worn) return;
    for (const m of party.members.values()) {
      const l = m.loadoutKnown ? null : worn.get(m.uid);
      if (l) {
        m.loadout = l;
        m.loadoutKnown = true;
      }
    }
  }

  // POST /v1/party/join, after the route's checks (the database's, read before: none under the lock). p: {uid, uname,
  // guest, inviter: {uid, uname, guest?}, via: 'friend' | 'link', wire, fp}. Resolves {result: 'ok', party: id | null,
  // joined} (null: the inviter cannot have a party; joined: this call put them in it, so the route reads the blocks
  // again against the members as they are now) or an error that changed nothing: PARTY_FULL, PARTY_OTHER_VERSION,
  // PARTY_MATCH_FULL. RJ 612: the loadouts are read first (readLoadouts()), so the joiner's first view and every member's
  // next one carry what the joiner (and a new party's leader) wears; AUTH_INVALID when that finds the joiner's account
  // gone (deleted since the route read it). The one thing a refusal under the lock may change is the loadout of a member
  // of the inviter's party that was not known.
  async function joinParty(p) {
    if (!readLoadout) return joinPartyLocked(p, null);
    const worn = await readLoadouts(p);
    try {
      return worn.gone ? err('AUTH_INVALID') : await joinPartyLocked(p, worn);
    } finally {
      worn.done();
    }
  }

  // The join itself, under the lock. worn: readLoadouts()'s, or null (nothing read).
  function joinPartyLocked(p, worn) {
    return locked(async () => {
      if (!partiesOn()) return { result: 'ok', party: null, joined: false };
      parties.noteCall(p.uid, p);
      const target = parties.of(p.inviter.uid);
      if (!target && !parties.capable(p.inviter.uid)) return { result: 'ok', party: null, joined: false };
      if (target) wearAll(target, worn);
      if (target && target.members.has(p.uid)) return { result: 'ok', party: target.id, joined: false };
      if (target && target.members.size >= MAX_MEMBERS) return err('PARTY_FULL');
      const leader = target ? target.leader : p.inviter.uid;
      const refused = versionRefusal(p.wire, p.fp, parties.protocolOf(leader), p.inviter.uname);
      if (refused) return refused;
      // Together or not at all: while the party is in a lobby, the joiner needs a seat there (one held for them in
      // their old party's counts as free: it goes when they leave it).
      const L = target ? partyLobby(target) : ownSeatLobby(p.inviter.uid);
      if (L && ownSeatLobby(p.uid) !== L) {
        let free = MAX_PLAYERS - occupancy(L);
        for (const s of L.seats.values()) if (s.uid === p.uid && s.call) free++;
        if (free < 1) {
          const name = target ? target.members.get(leader).uname : p.inviter.uname;
          return err('PARTY_MATCH_FULL', { message: `${name || 'Your friend'}'s match is full. Try again when a seat opens.` });
        }
      }
      if (parties.of(p.uid)) removeLocked(p.uid, 'joined another party');
      let dropped = 0;
      for (const [id, t] of tickets) {
        if (t.uid !== p.uid) continue;
        if (t.admitted) {
          const l = lobbies.get(t.admitted.lobbyId);
          const s = l && l.seats.get(t.admitted.seat);
          if (s && s.uid === t.uid && s.status === 'reserved') l.seats.delete(t.admitted.seat);
        }
        tickets.delete(id);
        dropped++;
      }
      let party = target;
      if (!party) {
        party = parties.create(p.inviter);
        logger.info(`[party] ${party.id} made: ${p.inviter.uid} leads`);
      }
      const m = parties.add(party, { uid: p.uid, uname: p.uname, guest: p.guest, via: p.via, viaUid: p.inviter.uid });
      wearAll(party, worn);
      logger.info(`[party] ${party.id}: ${p.uid} joined, slot ${m.slot} (${p.via} of ${p.inviter.uid})`
        + `${dropped ? `; ${dropped} ticket(s) of theirs dropped` : ''}`);
      settleParty(party);
      return { result: 'ok', party: party.id, joined: true };
    });
  }

  // POST /v1/party/leave (why: 'LEAVE'; their own: no party_exit), an account's delete, and a join a block raced
  // (party/join's second read). Resolves whether they were in a party.
  function leaveParty(uid, why = 'LEAVE') {
    return locked(async () => removeLocked(uid, why));
  }

  // POST /v1/party/kick {user_id} by <leaderUid>: VALIDATION unless they lead a party and <uid> is another of its
  // members; else that member goes, `kicked` by the leader (a seat of their own stays theirs).
  function kickParty(leaderUid, uid) {
    return locked(async () => {
      if (!partiesOn()) return err('VALIDATION', { message: PARTIES_OFF });
      const party = parties.ledBy(leaderUid);
      if (!party) return err('VALIDATION', { message: NOT_LEADER });
      if (uid === leaderUid || !party.members.has(uid)) return err('VALIDATION', { message: NOT_A_MEMBER });
      removeLocked(uid, `kicked by the leader ${leaderUid}`, { reason: 'kicked', by: party.members.get(leaderUid).uname });
      return { result: 'ok' };
    });
  }

  // POST /v1/party/return by <leaderUid> (BRING PARTY): VALIDATION unless they lead a party; else the party leaves its
  // lobby: the leader's reservations and kept seat go, a seat they took is `parted` (see the header), and every held
  // seat goes. Nothing to do when the party holds no seat, or, given <ref> (spec 2.9 as amended: the lobby the client
  // left), when the party's lobby is not that one: a return sent again late never takes the party out of a newer lobby.
  function returnParty(leaderUid, ref = null) {
    return locked(async () => {
      if (!partiesOn()) return err('VALIDATION', { message: PARTIES_OFF });
      const party = parties.ledBy(leaderUid);
      if (!party) return err('VALIDATION', { message: NOT_LEADER });
      const from = partyLobby(party);
      if (ref !== null && (!from || from.ref !== ref)) {
        logger.info(`[party] ${party.id}: a return from lobby ref ${ref} -- the party is ${from ? `in ${from.id}` : 'in none'}: nothing to do`);
        return { result: 'ok' };
      }
      for (const l of lobbies.values()) {
        for (const [seat, s] of [...l.seats]) {
          if (s.uid !== leaderUid || (s.call && s.call !== party.id)) continue;
          if (s.status === 'reserved') l.seats.delete(seat);
          else s.parted = party.id;
        }
      }
      for (const m of party.members.values()) dropHeld(party, m);
      // Every member's seat there is no longer the party's either (they are on their way to the menu): a lead that
      // passes before they have left does not pull the party back in (gap-fill, the review of 2026-12-17).
      if (from) for (const s of from.seats.values()) if (party.members.has(s.uid) && !s.call) s.parted = party.id;
      if (from) logger.info(`[party] ${party.id} returned from lobby ${from.id}`);
      settleParty(party);
      return { result: 'ok' };
    });
  }

  // A block (spec 2.9): between two members of one party, the blocker goes, unless they lead; then the blocked one
  // goes. Either way `removed` (gap-fill for the blocker: their party went on without them, it did not end).
  function partyBlock(blocker, blocked) {
    return locked(async () => {
      const party = parties.of(blocker);
      if (!party || !party.members.has(blocked)) return false;
      if (party.leader === blocker) removeLocked(blocked, `blocked by the leader ${blocker}`, { reason: 'removed' });
      else removeLocked(blocker, `blocked ${blocked}`, { reason: 'removed' });
      return true;
    });
  }

  // The end of a friendship between a and b: a member who joined by the other's in-app invite goes, `removed` (one who
  // came by a link stays, as a link's follow does).
  function partyUnfriend(a, b) {
    return locked(async () => {
      let n = 0;
      for (const [x, y] of [[a, b], [b, a]]) {
        const m = parties.member(x);
        if (m && m.via === 'friend' && m.viaUid === y && removeLocked(x, `no longer friends with ${y}`, { reason: 'removed' })) n++;
      }
      return n;
    });
  }

  // GET /v1/me/social by <uid> (any poll): heard from (its away mark ends), its protocol, and with party=1 an app with
  // parties. Outside the lock: it touches no lobby. info: {wire, fp, party, uname, guest}.
  function notePoll(uid, info) {
    parties.notePoll(uid, info);
    noteParties();
  }

  // RJ 612: PUT /v1/me/loadout by <uid> succeeded with <loadout> (the whole loadout its transaction read): what they
  // wear in their party's view from now on, every member's held poll woken (noteParties), and it wins over a read of
  // theirs in flight (readLoadouts()). Outside the lock: it touches no lobby. Returns whether they are in a party.
  function noteLoadout(uid, loadout) {
    const worn = wornOf(loadout);
    const r = loadoutReads.get(uid);
    if (r) r.newer = worn;
    const party = parties.of(uid);
    if (!party) return false;
    const m = party.members.get(uid);
    const was = JSON.stringify(m.loadout);
    m.loadout = worn;
    m.loadoutKnown = true;
    if (JSON.stringify(worn) !== was) logger.info(`[party] ${party.id}: ${uid}'s loadout changed`);
    noteParties();
    return true;
  }

  // POST /v1/party/away by <uid>: their app is away until its next poll. Outside the lock: it touches no lobby.
  function markAway(uid) {
    if (parties.markAway(uid) && parties.of(uid)) logger.info(`[party] ${parties.of(uid).id}: ${uid} away`);
    noteParties();
  }

  // The party user <uid> is in, as the social hub reads it for their view (spec 2.9): {id, leader, members: [{user_id,
  // username, slot, guest, with_leader, away, loadout (RJ 612)}], lobby?: {..., free}, call?: {ref, expiresAt}}, or
  // null. Read as it is now; the hub adds each member's presence and turns expiresAt into expires_in.
  function partyOf(uid) {
    const party = parties.of(uid);
    if (!party) return null;
    const { L, view } = partyShared(party);
    const c = callOf(party, party.members.get(uid), L);
    if (c) view.call = { ref: L.ref, expiresAt: c.s.expiresAt };
    return view;
  }

  // Why user <uid>'s last party ended for them, while they are in no party and for EXIT_MS: {reason, by?, at (unix
  // seconds)}, or null.
  function partyExitOf(uid) {
    const e = parties.exitOf(uid);
    if (!e) return null;
    const out = { reason: e.reason };
    if (e.by) out.by = e.by;
    out.at = Math.floor(e.at / 1000);
    return out;
  }

  // The uids in user <uid>'s party (them included), or null: the hub's test for whose presence a party view shows.
  function partyMates(uid) {
    const party = parties.of(uid);
    return party ? [...party.members.keys()] : null;
  }

  // RJ 614, for the party room (social/partyRoom.js): the id of the party user <uid> is in, or null; and the uids of
  // party <id>'s members by slot, none once it has ended.
  function partyIdOf(uid) {
    const party = parties.of(uid);
    return party ? party.id : null;
  }

  function partyMembers(id) {
    const party = parties.parties.get(id);
    return party ? parties.bySlot(party).map((m) => m.uid) : [];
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

  // A seated seat the heartbeat leaves out goes, once not seen for SEAT_LIST_GRACE_MS. RJ 604: a party member's seat
  // that goes from the party's lobby is kept (keepDropped), as at player-left.
  function reconcileSeats(lobby, players) {
    const listed = new Map(players.map((x) => [x.seat, x.user_id]));
    for (const [seat, s] of [...lobby.seats]) {
      if (s.status !== 'seated' || listed.has(seat) || now() - (s.seenAt ?? -Infinity) < SEAT_LIST_GRACE_MS) continue;
      if (!keepDropped(lobby, seat, s)) lobby.seats.delete(seat);
    }
    for (const [seat, uid] of listed) {
      const s = lobby.seats.get(seat);
      if (s && s.uid === uid) {
        takeSeat(s);
        lobby.everSeated.add(uid);
      } else if (!s && lobby.adopted) {
        lobby.seats.set(seat, { uid, uname: '', status: 'seated', expiresAt: Infinity, takenAt: ++seatsTaken, seenAt: now() });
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
      lobby.seats.set(b.seat, { uid: b.user_id, uname: '', status: 'seated', expiresAt: Infinity, takenAt: ++seatsTaken, seenAt: now() });
    } else {
      logger.warn(`[match] lobby ${lobbyId}: user ${b.user_id} joined seat ${b.seat}, which is not theirs`);
      return err('VALIDATION', { message: "That seat isn't this player's.", status: 409 });
    }
    lobby.everSeated.add(b.user_id);
    lobby.emptySince = null;
    noteAll();
    return { result: 'ok', data: {} };
  }

  // POST /internal/v1/lobby/player-left {user_id, seat}: frees the seat, nothing more. RJ 604: a party member's seat in
  // the party's lobby is kept for them instead (keepDropped).
  function playerLeft(lobbyId, b) {
    return locked(async () => {
      const { lobby, error } = seatCheck(lobbyId, b);
      if (error) return error;
      const s = lobby.seats.get(b.seat);
      if (s && s.uid === b.user_id && !keepDropped(lobby, b.seat, s)) lobby.seats.delete(b.seat);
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
      // RJ 604: a seat held for a party member is the party's to keep or let go (settleParty), not the clock's.
      for (const [seat, s] of lobby.seats) {
        if (s.status === 'reserved' && !s.call && s.expiresAt <= t) lobby.seats.delete(seat);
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
    kickParty,
    returnParty,
    markAway,
    noteLoadout,
    partyBlock,
    partyUnfriend,
    notePoll,
    partyOf,
    partyExitOf,
    partyMates,
    partyIdOf,
    partyMembers,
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
  ADMITTED_HOLD_MS, SEAT_LIST_GRACE_MS, TICKET_TTL_MS, POLL_MS, BOOT_POLL_MS, LOBBY_ID_RE, CODE_RE, CRASH_LOOP_LIMIT, CRASH_COOLDOWN_MS,
  FOLLOW_WINDOW_MS, JOIN_POLICIES, PARTIES_OFF, NOT_IN_PARTY, PARTY_LEADER, NOT_LEADER, NOT_A_MEMBER, PARTY_NO_ROOM,
  DEFAULT_AWAY_KICK_SEC,
};
