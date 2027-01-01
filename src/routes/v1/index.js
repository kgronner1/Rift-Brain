'use strict';
// API v1 (spec 4.2-4.4, 4.8-4.10): the router mounted at /v1 on the public listener. In order:
//   1. requestId      the ref, its X-RJ-Ref header and the request's log line
//      GET /v1/invites/:id (RJ 458), the one public route: a browser calls it with no X-RJ headers (invites.js)
//   2. clientHeaders  the five gates of spec 4.9, before the body is read and before auth
//   3. express.json   the body (64 KB at most)
//   4. the routes     each locked route checks the session itself (requireSession), then its rate limits
//   5. notFound, errors   everything that went wrong, as the envelope
// /v1/match/join (M4) is here when a match registry is given. /v1/queue/:ticket always is: it serves the admission
// queue (M6) and, with a registry, the lobby wait. The friends routes (RJ 496) always are, over the social hub given
// (social/hub.js; app.js createPublicSide() makes it, wired to the registry's presence), or one of their own. The party
// routes (RJ 604, /v1/party/*) are there with a registry, whose parties the hub shows (partyOf, partyExitOf, partyMates,
// onParty); an equip (PUT /v1/me/loadout) tells the registry what the caller wears in it (RJ 612, noteLoadout).

const express = require('express');
const { fail } = require('../../contract/envelope');
const { requestId } = require('../../middleware/requestId');
const { clientHeaders } = require('../../middleware/clientHeaders');
const { requireSession } = require('../../middleware/auth');
const { createRateLimiter } = require('../../middleware/rateLimit');
const { errors, notFound } = require('../../middleware/errors');
const { registerSessionRoutes } = require('./session');
const { registerAccountRoutes } = require('./accounts');
const { registerMeRoutes } = require('./me');
const { registerUserRoutes } = require('./users');
const { registerMatchRoutes } = require('./match');
const { registerQueueRoutes } = require('./queue');
const { registerFeedbackRoutes } = require('./feedback');
const { registerInviteRoutes, registerPublicInviteRoutes } = require('./invites');
const { registerFriendRoutes } = require('./friends');
const { registerPushRoutes } = require('./push');
const { registerPartyRoutes } = require('./party');
const { registerShopRoutes } = require('./shop');
const { openCatalog } = require('../../contract/shop');
const { createSocialHub } = require('../../social/hub');
const { NO_PUSH } = require('../../push');
const { createAdmission } = require('../../admission/admission');

const BODY_LIMIT = '64kb';

function rateLimited(r) {
  if (!r.ok) fail('RATE_LIMITED', { retry: { kind: 'after', after_ms: r.retryAfterMs } });
}

// env: config/env.js's (ENV and SESSION_KEY are used); remote: config/remote.js's createRemoteConfig().
// match: match/registry.js's createMatchRegistry() (optional); findUser: tests' stand-in for the users table.
// admission: admission/admission.js's createAdmission(); the caller starts its sweep. Without one, the router makes
// its own, which is swept only when a test calls sweep(). feedbackStore: tests' stand-in for the feedback table;
// accountStore: for the account reads and the delete behind /v1/me (RJ 473); credentialStore: for the revoke behind
// /v1/session/revoke (RJ 506); inviteStore: for the invites table (RJ 458); payloadStore: for the payload ledger
// behind /v1/me/payload/credit (RJ 587); friendStore: for friendships and user_blocks (RJ 496, storage/friends.js).
// social: the social hub (RJ 496); without one the router makes its own over friendStore and the registry's presence
// (its sweep is not started: tests call sweep()). RJ 601 (Wobble Planet specs/shop.md, 2.6): shopStore, for the shop's
// tables (storage/shop.js: getShopView, purchaseItem, equipItem, getLoadout, reconcileUnlocks); accoladeStore, for
// the accolade sync behind /v1/me/accolades/sync (playerAccoladesSync); catalog, the shop's one catalog handle
// (contract/shop.js openCatalog(): the brain's main() opens it once; a test passes its own). push (RJ 497):
// src/push/index.js's, the one the hub was made with; pushStore: for the phones' addresses (storage/push.js).
function createV1Router({ env, remote, now = () => Date.now(), limiter = createRateLimiter({ now }), match = null, findUser, admission, feedbackStore, accountStore, credentialStore, inviteStore, payloadStore, friendStore, social, shopStore, accoladeStore, catalog = openCatalog(), push = NO_PUSH, pushStore }) {
  if (!env.SESSION_KEY) throw new Error('/v1 needs SESSION_KEY');
  const config = () => remote.current();
  admission = admission || createAdmission({ env, config, now });
  const router = express.Router();

  const invites = inviteStore ? { invites: inviteStore } : {};
  const friends = friendStore ? { friends: friendStore } : {};
  const accounts = accountStore ? { accounts: accountStore } : {};
  const shop = shopStore ? { shop: shopStore } : {};
  const accolades = accoladeStore ? { accolades: accoladeStore } : {};
  if (!social) {
    const presenceOf = match && typeof match.presenceOf === 'function' ? match.presenceOf : undefined;
    const lobbyOf = match && typeof match.lobbyOf === 'function' ? match.lobbyOf : undefined;
    const partyOf = match && typeof match.partyOf === 'function' ? match.partyOf : undefined;
    const partyExitOf = match && typeof match.partyExitOf === 'function' ? match.partyExitOf : undefined;
    const partyMates = match && typeof match.partyMates === 'function' ? match.partyMates : undefined;
    social = createSocialHub({
      ...(friendStore ? { store: friendStore } : {}), now, presenceOf, lobbyOf, partyOf, partyExitOf, partyMates, push,
    });
    if (match && typeof match.onPresence === 'function') match.onPresence(social.presenceChanged);
    if (match && typeof match.onParty === 'function') match.onParty(social.partyChanged);
  }
  router.use(requestId());
  registerPublicInviteRoutes(router, { env, now, limiter, rateLimited, ...invites });
  router.use(clientHeaders({ serverEnv: env.ENV, config, now }));
  router.use(express.json({ limit: BODY_LIMIT }));

  const deps = {
    env, config, now, limiter, rateLimited, admission,
    requireSession: requireSession({ keyHex: env.SESSION_KEY, serverEnv: env.ENV, now }),
  };
  registerSessionRoutes(router, { ...deps, social, ...(credentialStore ? { credentials: credentialStore } : {}) });
  registerAccountRoutes(router, deps);
  registerMeRoutes(router, { ...deps, match, social, ...accounts, ...shop, ...accolades, catalog, ...(payloadStore ? { payload: payloadStore } : {}) });
  registerShopRoutes(router, { ...deps, ...accounts, ...shop, catalog, match });
  registerUserRoutes(router, deps);
  registerInviteRoutes(router, { ...deps, ...invites });
  registerFriendRoutes(router, { ...deps, social, match, ...friends, ...accounts });
  registerPushRoutes(router, { ...deps, push, social, ...accounts, ...(pushStore ? { store: pushStore } : {}) });
  if (match) registerMatchRoutes(router, { ...deps, match, social, ...(findUser ? { findUser } : {}), ...invites, ...friends });
  if (match) registerPartyRoutes(router, { ...deps, match, social, ...invites, ...friends, ...accounts });
  registerQueueRoutes(router, { admission, match });
  registerFeedbackRoutes(router, { ...deps, ...(feedbackStore ? { store: feedbackStore } : {}) });

  router.use(notFound);
  router.use(errors({ config }));
  return router;
}

module.exports = { createV1Router, BODY_LIMIT };
