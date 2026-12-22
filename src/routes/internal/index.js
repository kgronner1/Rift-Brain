'use strict';
// The internal API (spec 4.11): game server -> brain, on 127.0.0.1:<INTERNAL_PORT> only, never proxied. Every call
// carries X-RJ-Lobby: <lobby_id>, X-RJ-Lobby-Key: hex HMAC(LOBBY_MASTER_KEY, lobby_id) and X-RJ-Wire. Because the key
// is derived, a restarted brain verifies a lobby it no longer remembers, and the heartbeat adopts it.
//
//   POST /internal/v1/lobby/heartbeat      {port, wire, fp, state, players:[{user_id,seat}], bots, private_code, pid,
//                                           admits_spectators, mode, arena, join_policy}   admits_spectators optional
//                                           (RJ 539; absent: false); mode, arena and join_policy optional (RJ 602:
//                                           what a player's friends see of the lobby, and who of them may join --
//                                           absent, none and `friends`)
//   POST /internal/v1/lobby/player-joined  {user_id, seat}
//   POST /internal/v1/lobby/player-left    {user_id, seat}
//   POST /internal/v1/match/results        [{user_id, stats, mode}, ...]   only users who took a seat in this lobby; mode
//     (RJ 585) is the match's game mode, contract/matchModes.js -- absent from an older server, and then, or when it is
//     not a known key, the match counts toward no mode. A private lobby's results are ignored (RJ 498).
//   POST /internal/v1/match/accolades      {user_id, accolades}       likewise
//     An account deleted meanwhile (RJ 473) is ignored by both: results list it in ignored_user_ids; accolades answer
//     ok with user_accolades {} and every key in ignored_keys. Nothing is written for it.
//     RJ 601 (Wobble Planet specs/shop.md, 2.8): the ok answer gains unlocked_items, the shop items the sync's accolades
//     newly unlocked (storage reconcileUnlocks, via "match accolades", after the sync, whether it wrote or was stale; []
//     when none, when the reconcile fails (logged), for a deleted account, and with the catalog closed). A private
//     lobby's report (RJ 498: a private match earns nothing) is ignored after the user_id and seat checks: nothing
//     recorded or unlocked, a warn line, and the deleted account's answer shape, {user_accolades: {}, ignored_keys:
//     [every key sent but _last_updated], unlocked_items: []}.
//   POST /internal/v1/payload/credit       {user_id, entries}         likewise (RJ 587): a seated player's paid firsts,
//     accolade entries only (contract/payload.js FROM_SERVER); /v1/me/payload/credit's answer. A deleted account
//     answers ok with balance 0 and every entry rejected, reason "no such user"; one with no user_stats row, INTERNAL.
//   GET  /internal/v1/users/:id/accolades
//   GET  /internal/v1/users/:id/player-card
//   GET  /internal/v1/users/:id/loadout    -> {user_id, loadout} (RJ 601, specs/shop.md 2.6.5): every slot, the item id
//     or ""; an account that does not exist answers every slot "" (as mutes answers []). No seat check. INTERNAL while
//     the shop's catalog is invalid. The game server reads it as each account takes a seat and again at every PREGAME
//     (RJ 612; Wobble Planet docs/cosmetics.md).
//   GET  /internal/v1/users/:id/mutes       -> {user_id, muted_user_ids}: every account with a mute or block row either
//     way with this one (RJ 496; Wobble Planet specs/friends.md, 2.5), ascending; a deleted account answers []. The game
//     server reads it as each account takes a seat and refuses an emote between a pair named here.
//   GET  /internal/v1/users/:id/party       -> {user_id, party_user_ids}: the others in this account's party (RJ 622;
//     Wobble Planet specs/friends.md, 2.9), ascending; [] in no party, with parties off, or for no such account. No
//     seat check. The game server reads it for each account as a match starts: a match that ends because only party
//     mates left it has no result.
// Every response is spec 4.2's envelope. A bad or missing lobby key is AUTH_REQUIRED (401). The lobby key is never
// logged.

const crypto = require('crypto');
const express = require('express');
const { fail, sendOk, ApiError } = require('../../contract/envelope');
const { deriveLobbyKey } = require('../../auth/tokens');
const { requestId } = require('../../middleware/requestId');
const { errors } = require('../../middleware/errors');
const { route, isObject, body, requireUserId } = require('../v1/util');
const { LOBBY_ID_RE, MAX_PLAYERS } = require('../../match/registry');
const storage = require('../../storage');
const { checkEntries } = require('../../contract/payload');
const { matchModeOf } = require('../../contract/matchModes');
const { openCatalog } = require('../../contract/shop');
const { emptyLoadout } = require('../../storage/shop');
const log = require('../../log');

const BODY_LIMIT = '256kb';
const KEY_RE = /^[0-9a-fA-F]{64}$/;

function lobbyAuth(masterKeyHex) {
  return function lobbyAuthMiddleware(req, res, next) {
    const id = String(req.get('X-RJ-Lobby') || '').trim();
    const key = String(req.get('X-RJ-Lobby-Key') || '').trim();
    if (!LOBBY_ID_RE.test(id) || !KEY_RE.test(key)) return next(new ApiError('AUTH_REQUIRED'));
    const expected = Buffer.from(deriveLobbyKey(masterKeyHex, id), 'hex');
    const given = Buffer.from(key, 'hex');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return next(new ApiError('AUTH_REQUIRED'));
    req.lobbyId = id;
    return next();
  };
}

function answer(res, r) {
  if (r.result === 'ok') return sendOk(res, r.data);
  return fail(r.code, r.opts);
}

// env: {LOBBY_MASTER_KEY}. match: the registry. store: the storage functions (tests inject stand-ins); RJ 601 asks it
// for reconcileUnlocks and getLoadout too. catalog: the shop's one catalog handle (contract/shop.js openCatalog(): the
// brain's main() opens it once; a test passes its own).
function createInternalRouter({ env, match, config = () => ({ messages: {} }), store = storage, catalog = openCatalog() }) {
  if (!env.LOBBY_MASTER_KEY) throw new Error('/internal/v1 needs LOBBY_MASTER_KEY');
  const router = express.Router();
  router.use(requestId());
  router.use(lobbyAuth(env.LOBBY_MASTER_KEY));
  router.use(express.json({ limit: BODY_LIMIT }));

  router.post('/lobby/heartbeat', route(async (req, res) => {
    answer(res, await match.heartbeat(req.lobbyId, body(req)));
  }));
  router.post('/lobby/player-joined', route(async (req, res) => {
    answer(res, await match.playerJoined(req.lobbyId, body(req)));
  }));
  router.post('/lobby/player-left', route(async (req, res) => {
    answer(res, await match.playerLeft(req.lobbyId, body(req)));
  }));

  router.post('/match/results', route(async (req, res) => {
    if (!Array.isArray(req.body) || req.body.length > 4 * MAX_PLAYERS) fail('VALIDATION', { message: 'Send the match results array.' });
    // RJ 498: a private match is an exhibition and earns no stats. Its game server never reports one; should it, the
    // brain, which knows the lobby is private, still writes nothing.
    if (match.isPrivate(req.lobbyId)) {
      const ids = req.body.map((e) => (isObject(e) && Number.isInteger(e.user_id) ? e.user_id : null));
      log.warn(`[match] lobby ${req.lobbyId}: results from a private lobby ignored (${ids.length} entr${ids.length === 1 ? 'y' : 'ies'})`);
      sendOk(res, { players: [], ignored_user_ids: ids });
      return;
    }
    const accepted = [];
    const ignored = [];
    const named = new Set();
    for (const entry of req.body) {
      const uid = isObject(entry) ? entry.user_id : null;
      if (Number.isInteger(uid) && uid > 0 && isObject(entry.stats) && match.verifiedSeat(req.lobbyId, uid)
        && !accepted.some((e) => e.user_id === uid)) {
        const mode = matchModeOf(entry.mode);
        if (entry.mode !== undefined) named.add(mode || `${String(JSON.stringify(entry.mode)).slice(0, 40)} (not a mode the brain counts)`);
        accepted.push(mode ? { user_id: uid, stats: entry.stats, mode } : { user_id: uid, stats: entry.stats });
      } else {
        ignored.push(Number.isInteger(uid) ? uid : null);
      }
    }
    if (accepted.length) {
      const modes = named.size ? [...named].join(', ') : 'none named';
      log.info(`[match] lobby ${req.lobbyId}: results for ${accepted.length} seated player(s), mode ${modes}`);
    }
    let live = accepted;
    if (accepted.length) {
      const existing = new Set(await store.existingUserIds(accepted.map((e) => e.user_id)));
      live = accepted.filter((e) => existing.has(e.user_id));
      for (const e of accepted) if (!existing.has(e.user_id)) ignored.push(e.user_id);
    }
    const players = live.length ? await store.postMatchPlayerStatsUpdate(live) : [];
    sendOk(res, { players, ignored_user_ids: ignored });
  }));

  router.post('/match/accolades', route(async (req, res) => {
    const b = body(req);
    if (!Number.isInteger(b.user_id) || b.user_id <= 0) fail('VALIDATION', { message: 'Send {user_id, accolades}.' });
    if (!match.verifiedSeat(req.lobbyId, b.user_id)) fail('VALIDATION', { message: 'That player has no seat in this lobby.', status: 403 });
    const keysSent = () => (isObject(b.accolades) ? Object.keys(b.accolades).filter((k) => k !== '_last_updated') : []);
    // RJ 601 / RJ 498: a private match earns nothing; its game server never reports one, and should it, nothing is
    // recorded or unlocked.
    if (match.isPrivate(req.lobbyId)) {
      log.warn(`[match] lobby ${req.lobbyId}: accolades from a private lobby ignored (user ${b.user_id})`);
      sendOk(res, { user_accolades: {}, ignored_keys: keysSent(), unlocked_items: [] });
      return;
    }
    if (!(await store.userExists(b.user_id))) {
      sendOk(res, { user_accolades: {}, ignored_keys: keysSent(), unlocked_items: [] });
      return;
    }
    const r = await store.playerAccoladesSync({ user_id: b.user_id, accolades: b.accolades });
    let unlocked = [];
    if (catalog.open) {
      try {
        unlocked = await store.reconcileUnlocks(b.user_id, { via: 'match accolades', catalog });
      } catch (error) {
        log.error(`[shop] user ${b.user_id}: the unlock reconcile (match accolades) failed: ${error && error.message}`);
      }
    }
    sendOk(res, { user_accolades: r.user_accolades, ignored_keys: r.ignored_keys, unlocked_items: unlocked });
  }));

  router.post('/payload/credit', route(async (req, res) => {
    const b = body(req);
    if (!Number.isInteger(b.user_id) || b.user_id <= 0) fail('VALIDATION', { message: 'Send {user_id, entries}.' });
    const bad = checkEntries(b.entries);
    if (bad) fail('VALIDATION', { message: bad });
    if (!match.verifiedSeat(req.lobbyId, b.user_id)) fail('VALIDATION', { message: 'That player has no seat in this lobby.', status: 403 });
    if (!(await store.userExists(b.user_id))) {
      sendOk(res, store.noSuchUserAnswer(b.entries));
      return;
    }
    const r = await store.applyPayloadEntries(b.user_id, b.entries, { from: 'server' });
    sendOk(res, r || store.noSuchUserAnswer(b.entries));
  }));

  // User 0 is "nobody": the global earn rates alone, as /v1/users/0/accolades.
  router.get('/users/:id/accolades', route(async (req, res) => {
    const userId = req.params.id === '0' ? 0 : requireUserId(req.params.id);
    sendOk(res, await store.getUserAccolades(userId));
  }));

  router.get('/users/:id/player-card', route(async (req, res) => {
    const card = await store.getPlayerCard(requireUserId(req.params.id));
    if (!card) fail('VALIDATION', { message: "That player doesn't exist.", status: 404 });
    sendOk(res, { user_id: Number(card.user_id), equipped_accolade_key: card.equipped_accolade_key });
  }));

  router.get('/users/:id/loadout', route(async (req, res) => {
    if (!catalog.open) fail('INTERNAL');
    const userId = requireUserId(req.params.id);
    const loadout = await store.getLoadout(userId, { catalog });
    sendOk(res, { user_id: userId, loadout: loadout || emptyLoadout() });
  }));

  router.get('/users/:id/mutes', route(async (req, res) => {
    const userId = requireUserId(req.params.id);
    sendOk(res, { user_id: userId, muted_user_ids: await store.mutedUserIds(userId) });
  }));

  router.get('/users/:id/party', route(async (req, res) => {
    const userId = requireUserId(req.params.id);
    const mates = (match.partyMates(userId) || []).filter((uid) => uid !== userId);
    sendOk(res, { user_id: userId, party_user_ids: mates.sort((a, b) => a - b) });
  }));

  router.use((req, res, next) => next(new ApiError('VALIDATION', { message: "This request isn't supported.", status: 404 })));
  router.use(errors({ config }));
  return router;
}

module.exports = { createInternalRouter, lobbyAuth };
