'use strict';
// The shop (RJ 601; the contract is Wobble Planet specs/shop.md, 2.6):
//   GET  /v1/shop                 🔒                    -> {items, slots, loadout, balance, earned_alltime}
//   POST /v1/shop/purchase        🔒 {item_id, price}   -> {item, status: "purchased" | "owned", balance, earned_alltime}
//   PUT  /v1/me/loadout           🔒 {slot, item_id}    -> {loadout}          item_id "" clears the slot
//   GET  /v1/users/:id/loadout       (public)           -> {user_id, loadout}
// None is a multiplayer route (gates 4 and 5 do not apply), none has admission, and the body limit is /v1's. While the
// catalog is invalid (catalog.open false: contract/shop.js openCatalog) each answers INTERNAL after its session check
// (the public read has none). Unknown body keys and query strings are ignored: the session's account is the only one a
// write or the shop read touches.
//
// GET /v1/shop: AUTH_INVALID for a gone account; then the unlock reconcile for every accolade item (via "shop read"; a
//   failure is INTERNAL: this read is the reconcile's home); then the read (storage getShopView). No rate limit.
// POST /v1/shop/purchase, in order: VALIDATION "Send the item to buy and its price." {reason: bad_request} (item_id not
//   an id, or price not an integer PRICE_MIN..PRICE_MAX: a JSON number with no fraction); VALIDATION 404 "That item isn't
//   in the shop." {reason: unknown_item}; RATE_LIMITED past PURCHASES_PER_HOUR (shop-purchase-uid); then the purchase
//   (storage purchaseItem): AUTH_INVALID, ITEM_LOCKED {accolade_key}, PRICE_CHANGED {price}, INSUFFICIENT_PAYLOAD
//   {balance, price}, or ok.
// PUT /v1/me/loadout, in order: VALIDATION "That isn't a slot." {reason: unknown_slot}; VALIDATION "Send the item to
//   equip, or \"\" for none." {reason: bad_request}; RATE_LIMITED past LOADOUTS_PER_HOUR (shop-loadout-uid); then the
//   equip (storage equipItem), whose transaction is the live-account check: AUTH_INVALID, or VALIDATION {reason:
//   unknown_item | wrong_slot | not_owned} with what was equipped left standing (as PUT /v1/me/player-card, RJ 547).
//   RJ 612: an equip that succeeds is what the caller wears in their party's view (match.noteLoadout, with the answer's
//   loadout), which wakes every member's held party poll; nothing for a caller in no party, or with no registry.
// GET /v1/users/:id/loadout: VALIDATION "That player id isn't valid." (requireUserId, no details); VALIDATION 404
//   "That player doesn't exist." {reason: unknown_user}; else ok. Public like the player card, guests' included.

const { fail, sendOk } = require('../../contract/envelope');
const storage = require('../../storage');
const { SLOTS, ITEM_ID_RE, PRICE_MIN, PRICE_MAX, openCatalog } = require('../../contract/shop');
const { route, body, requireUserId } = require('./util');

const HOUR_MS = 60 * 60 * 1000;
// Gap-fills (2.6.2, 2.6.3): generous, so only a script meets them; no config field, as party.js keeps its own.
const PURCHASES_PER_HOUR = 300;
const LOADOUTS_PER_HOUR = 600;

const BAD_PURCHASE = 'Send the item to buy and its price.';
const UNKNOWN_ITEM = "That item isn't in the shop.";
const BAD_SLOT = "That isn't a slot.";
const BAD_EQUIP = 'Send the item to equip, or "" for none.';
const EQUIP_REFUSALS = Object.freeze({
  unknown_item: UNKNOWN_ITEM,
  wrong_slot: "That item doesn't go in that slot.",
  not_owned: "You don't own that item yet.",
});

function isItemId(v) {
  return typeof v === 'string' && ITEM_ID_RE.test(v);
}

// accounts: {userExists} (storage/users.js); shop: {getShopView, purchaseItem, equipItem, getLoadout, reconcileUnlocks}
// (storage/shop.js); catalog: the one handle (contract/shop.js openCatalog). Tests pass their own. match (RJ 612): the
// registry (noteLoadout), or null.
function registerShopRoutes(router, {
  requireSession, limiter, rateLimited, accounts = storage, shop = storage, catalog = openCatalog(), match = null,
}) {
  const shopOpen = (req, res, next) => {
    if (!catalog.open) fail('INTERNAL');
    next();
  };
  const liveAccount = route(async (req, res, next) => {
    if (!(await accounts.userExists(req.session.uid))) fail('AUTH_INVALID');
    next();
  });

  router.get('/shop', requireSession, shopOpen, liveAccount, route(async (req, res) => {
    const uid = req.session.uid;
    await shop.reconcileUnlocks(uid, { via: 'shop read', catalog });
    const view = await shop.getShopView(uid, { catalog });
    if (!view) fail('AUTH_INVALID'); // deleted after liveAccount's check
    sendOk(res, view);
  }));

  router.post('/shop/purchase', requireSession, shopOpen, route(async (req, res) => {
    const { item_id: itemId, price } = body(req);
    if (!isItemId(itemId) || !Number.isInteger(price) || price < PRICE_MIN || price > PRICE_MAX) {
      fail('VALIDATION', { message: BAD_PURCHASE, details: { reason: 'bad_request' } });
    }
    if (!catalog.byId.has(itemId)) fail('VALIDATION', { message: UNKNOWN_ITEM, status: 404, details: { reason: 'unknown_item' } });
    const uid = req.session.uid;
    rateLimited(limiter.hit('shop-purchase-uid', String(uid), PURCHASES_PER_HOUR, HOUR_MS));
    const r = await shop.purchaseItem(uid, itemId, price, { catalog });
    if (r.status === 'gone') fail('AUTH_INVALID');
    if (r.status === 'locked') fail('ITEM_LOCKED', { details: r.details });
    if (r.status === 'price') fail('PRICE_CHANGED', { details: r.details });
    if (r.status === 'short') fail('INSUFFICIENT_PAYLOAD', { details: r.details });
    if (r.status !== 'purchased' && r.status !== 'owned') throw new Error(`purchaseItem answered ${r.status}`);
    sendOk(res, { item: r.item, status: r.status, balance: r.balance, earned_alltime: r.earned_alltime });
  }));

  router.put('/me/loadout', requireSession, shopOpen, route(async (req, res) => {
    const { slot, item_id: itemId } = body(req);
    if (typeof slot !== 'string' || !SLOTS.includes(slot)) fail('VALIDATION', { message: BAD_SLOT, details: { reason: 'unknown_slot' } });
    if (itemId !== '' && !isItemId(itemId)) fail('VALIDATION', { message: BAD_EQUIP, details: { reason: 'bad_request' } });
    const uid = req.session.uid;
    rateLimited(limiter.hit('shop-loadout-uid', String(uid), LOADOUTS_PER_HOUR, HOUR_MS));
    const r = await shop.equipItem(uid, slot, itemId, { catalog });
    if (r.refused === 'gone') fail('AUTH_INVALID');
    if (r.refused) fail('VALIDATION', { message: EQUIP_REFUSALS[r.refused], details: { reason: r.refused } });
    if (match && typeof match.noteLoadout === 'function') match.noteLoadout(uid, r.loadout);
    sendOk(res, { loadout: r.loadout });
  }));

  router.get('/users/:id/loadout', shopOpen, route(async (req, res) => {
    const userId = requireUserId(req.params.id);
    const loadout = await shop.getLoadout(userId, { catalog });
    if (!loadout) fail('VALIDATION', { message: "That player doesn't exist.", status: 404, details: { reason: 'unknown_user' } });
    sendOk(res, { user_id: userId, loadout });
  }));
}

module.exports = { registerShopRoutes, PURCHASES_PER_HOUR, LOADOUTS_PER_HOUR, HOUR_MS };
