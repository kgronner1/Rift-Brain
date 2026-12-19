'use strict';
// RJ 601 over HTTP without a database (Wobble Planet specs/shop.md, 2.6-2.8): every shop route's checks in order and
// its answers, the rate limits and their buckets, AUTH_INVALID, the codes' details and every details.reason, the closed
// shop's INTERNAL and [], the internal loadout read and its lobby key, unlocked_items on both accolade answers (the
// stand-in's ids, [] when the reconcile throws), and the private-lobby guard. The stores are stand-ins (shopStore,
// accoladeStore, accountStore, the internal store), the catalog a test handle, the clock fake; test/shop.db.test.js
// drives the real storage.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublicApp, createInternalApp } = require('../src/app');
const { createRemoteConfig, defaultView } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const { openCatalog } = require('../src/contract/shop');
const { LOBBY_MASTER_KEY, lobbyKey } = require('./match_fixture');

const KEY = 'ab'.repeat(32);
const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;
const GOOD = {
  'X-RJ-Api': '1', 'X-RJ-Build': '29612345', 'X-RJ-Wire': '1', 'X-RJ-Wire-Fp': '9f2c4e1a0b7d3c55', 'X-RJ-Env': 'dev',
  'X-RJ-Platform': 'android', 'X-RJ-Install': '6f1c2b8e-0000-4000-8601-000000000001',
};
const CATALOG = openCatalog({ schema: 1, items: [
  { id: 'frame_brass', category: 'card_frame', source: 'shop', price: 200 },
  { id: 'frame_arena', category: 'card_frame', source: 'accolade', accolade_key: 'StepInTheArena', price: 300 },
  { id: 'decor_pennant', category: 'ship_decor', source: 'shop', price: 300 },
] });
const CLOSED = openCatalog({ schema: 2, items: [] });
const EMPTY = {
  ship_decor: '', ship_vfx: '', ship_sfx: '', card_frame: '', menu_star: '', menu_background: '', menu_planets: '', menu_dressing: '',
};
const LIVE = 7;
const OTHER = 8;
// Deleted between the route's checks and storage's transaction.
const GONE_MID_CALL = 12;
const ITEM = { id: 'frame_brass', category: 'card_frame', price: 200, source: 'shop', state: 'owned', acquired_at: 1766145600, price_paid: 200 };

assert.equal(CATALOG.open, true);
assert.equal(CLOSED.open, false);

function fakeShop() {
  const calls = [];
  return {
    calls,
    unlocks: ['frame_arena'],
    reconcileThrows: false,
    purchase: { status: 'purchased', item: ITEM, balance: 900, earned_alltime: 5400 },
    equip: null,
    async reconcileUnlocks(uid, opts) {
      calls.push(['reconcile', uid, opts.via, opts.catalog]);
      if (this.reconcileThrows) throw new Error('the reconcile broke');
      return this.unlocks;
    },
    async getShopView(uid, opts) {
      calls.push(['view', uid, opts.catalog]);
      if (uid === GONE_MID_CALL) return null;
      return { items: [], slots: ['ship_decor'], loadout: EMPTY, balance: 1200, earned_alltime: 5400 };
    },
    async purchaseItem(uid, itemId, price, opts) {
      calls.push(['purchase', uid, itemId, price, opts.catalog]);
      return this.purchase;
    },
    async equipItem(uid, slot, itemId, opts) {
      calls.push(['equip', uid, slot, itemId, opts.catalog]);
      return this.equip || { loadout: { ...EMPTY, [slot]: itemId } };
    },
    async getLoadout(uid, opts) {
      calls.push(['loadout', uid, opts.catalog]);
      return uid === 404 ? null : { ...EMPTY, card_frame: 'frame_brass' };
    },
  };
}

function fakeAccounts() {
  const calls = [];
  const live = new Set([LIVE, OTHER, GONE_MID_CALL]);
  return { calls, live, async userExists(uid) { calls.push(uid); return live.has(uid); } };
}

function fakeAccolades() {
  const calls = [];
  return {
    calls,
    async playerAccoladesSync(b) {
      calls.push(['sync', b.user_id, b.accolades]);
      return { user_id: b.user_id, user_accolades: { StepInTheArena: { earned: 1 } }, ignored_keys: ['Nope'] };
    },
  };
}

async function listen(t, app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function send(url, method, { headers = {}, body } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(url, init);
  return { status: r.status, body: JSON.parse(await r.text()) };
}

function code(r) {
  return r.body.result === 'error' ? r.body.error.code : r.body.result;
}

function reason(r) {
  return r.body.error && r.body.error.details ? r.body.error.details.reason : undefined;
}

function capture(t) {
  const lines = [];
  for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, (...a) => lines.push(a.join(' ')));
  return lines;
}

async function startPublic(t, { catalog = CATALOG } = {}) {
  const lines = capture(t);
  const remote = createRemoteConfig({ env: 'dev', url: null });
  remote._set(defaultView('dev'));
  const clock = { t: T0 };
  const shop = fakeShop();
  const accounts = fakeAccounts();
  const accolades = fakeAccolades();
  const base = await listen(t, createPublicApp(null, { v1: {
    env: { ENV: 'dev', SESSION_KEY: KEY }, remote, now: () => clock.t,
    accountStore: accounts, shopStore: shop, accoladeStore: accolades, catalog,
  } }));
  const call = (method, path, { uid = LIVE, body } = {}) => {
    const h = { ...GOOD };
    if (uid) h.Authorization = `Bearer ${signSession({ uid, env: 'dev', nowSec: Math.floor(clock.t / 1000), keyHex: KEY }).token}`;
    return send(`${base}${path}`, method, { headers: h, body });
  };
  return { call, shop, accounts, accolades, clock, lines };
}

const PURCHASE = '/v1/shop/purchase';
const LOADOUT = '/v1/me/loadout';

test('GET /v1/shop: the session, then the account, then the reconcile (shop read), then the read', async (t) => {
  const s = await startPublic(t);
  assert.equal(code(await s.call('GET', '/v1/shop', { uid: null })), 'AUTH_REQUIRED');
  const gone = await s.call('GET', '/v1/shop', { uid: 9 });
  assert.deepEqual([code(gone), gone.status, gone.body.error.scope], ['AUTH_INVALID', 401, 'account']);
  assert.deepEqual(s.shop.calls, [], 'nothing past the account check');

  const r = await s.call('GET', '/v1/shop?user_id=8');
  assert.deepEqual(r.body, { result: 'ok', data: { items: [], slots: ['ship_decor'], loadout: EMPTY, balance: 1200, earned_alltime: 5400 } });
  assert.deepEqual(s.shop.calls, [['reconcile', LIVE, 'shop read', CATALOG], ['view', LIVE, CATALOG]], '?user_id= is ignored');

  s.shop.calls.length = 0;
  s.shop.reconcileThrows = true;
  const broken = await s.call('GET', '/v1/shop');
  assert.deepEqual([code(broken), broken.status], ['INTERNAL', 500], 'a failed reconcile fails the read');
  assert.deepEqual(s.shop.calls.map((c) => c[0]), ['reconcile']);
  s.shop.reconcileThrows = false;

  const late = await s.call('GET', '/v1/shop', { uid: GONE_MID_CALL });
  assert.deepEqual([code(late), late.status], ['AUTH_INVALID', 401], 'deleted after the account check');
});

test('POST /v1/shop/purchase: the session, the body\'s shape (bad_request), the catalog (unknown_item, 404), before anything else', async (t) => {
  const s = await startPublic(t);
  assert.equal(code(await s.call('POST', PURCHASE, { uid: null, body: { item_id: 'frame_brass', price: 200 } })), 'AUTH_REQUIRED');
  const bad = [
    {}, { item_id: 'frame_brass' }, { price: 200 }, { item_id: 5, price: 200 }, { item_id: 'Frame_Brass', price: 200 },
    { item_id: 'fb', price: 200 }, { item_id: 'frame_brass', price: '200' }, { item_id: 'frame_brass', price: 2.5 },
    { item_id: 'frame_brass', price: 0 }, { item_id: 'frame_brass', price: -200 }, { item_id: 'frame_brass', price: 100001 },
    { item_id: 'frame_brass', price: { amount: 200 } }, { item_id: 'frame_brass', price: null }, { item_id: ['frame_brass'], price: 200 },
    { item_id: 'x'.repeat(60000), price: 200 }, { item_id: 'frame_brass', price: 1e300 },
  ];
  for (const b of bad) {
    const r = await s.call('POST', PURCHASE, { body: b });
    assert.deepEqual([r.status, code(r), r.body.error.message, r.body.error.details], [400, 'VALIDATION', 'Send the item to buy and its price.', { reason: 'bad_request' }], JSON.stringify(b).slice(0, 80));
  }
  for (const id of ['frame_gold', 'ship_default', 'frame_arena_x']) {
    const r = await s.call('POST', PURCHASE, { body: { item_id: id, price: 200 } });
    assert.deepEqual([r.status, code(r), r.body.error.message, reason(r)], [404, 'VALIDATION', "That item isn't in the shop.", 'unknown_item'], id);
  }
  assert.deepEqual([s.shop.calls, s.accounts.calls], [[], []], 'nothing reached storage');
});

test('POST /v1/shop/purchase: storage\'s answers, mapped -- ok, AUTH_INVALID, and the three codes with their details', async (t) => {
  const s = await startPublic(t);
  const buy = (body = { item_id: 'frame_brass', price: 200 }) => s.call('POST', PURCHASE, { body });

  const ok = await buy({ item_id: 'frame_brass', price: 200, user_id: OTHER, extra: true });
  assert.deepEqual(ok.body, { result: 'ok', data: { item: ITEM, status: 'purchased', balance: 900, earned_alltime: 5400 } });
  assert.deepEqual(s.shop.calls, [['purchase', LIVE, 'frame_brass', 200, CATALOG]], 'the session\'s account, not the body\'s user_id');

  s.shop.purchase = { status: 'owned', item: ITEM, balance: 1100, earned_alltime: 5400, restored: 'purchase:frame_brass' };
  const owned = await buy();
  assert.deepEqual(owned.body.data, { item: ITEM, status: 'owned', balance: 1100, earned_alltime: 5400 }, 'only the four fields');

  const refusals = [
    [{ status: 'gone', code: 'AUTH_INVALID', details: null }, 401, 'AUTH_INVALID', undefined],
    [{ status: 'locked', code: 'ITEM_LOCKED', details: { accolade_key: 'StepInTheArena' } }, 403, 'ITEM_LOCKED', { accolade_key: 'StepInTheArena' }],
    [{ status: 'price', code: 'PRICE_CHANGED', details: { price: 250 } }, 409, 'PRICE_CHANGED', { price: 250 }],
    [{ status: 'short', code: 'INSUFFICIENT_PAYLOAD', details: { balance: 120, price: 200 } }, 409, 'INSUFFICIENT_PAYLOAD', { balance: 120, price: 200 }],
  ];
  for (const [answer, status, c, details] of refusals) {
    s.shop.purchase = answer;
    const r = await buy();
    assert.deepEqual([r.status, code(r), r.body.error.details, r.body.error.retry, r.body.error.scope, r.body.error.action.kind],
      [status, c, details, { kind: 'never' }, c === 'AUTH_INVALID' ? 'account' : 'request', c === 'AUTH_INVALID' ? 'login' : 'dismiss'], c);
    assert.equal('reason' in (r.body.error.details || {}), false, `${c} carries no reason: the code tells it apart`);
  }
  assert.equal((await buy()).body.error.message, "You don't have enough payload for that yet.");
});

test('POST /v1/shop/purchase: RATE_LIMITED past 300 an hour per account (shop-purchase-uid), counted after the shape checks', async (t) => {
  const s = await startPublic(t);
  for (let i = 0; i < 300; i++) assert.equal(code(await s.call('POST', PURCHASE, { body: { item_id: 'frame_brass', price: 200 } })), 'ok', `call ${i}`);
  const over = await s.call('POST', PURCHASE, { body: { item_id: 'frame_brass', price: 200 } });
  assert.deepEqual([over.status, code(over), over.body.error.retry.kind], [429, 'RATE_LIMITED', 'after']);
  assert.ok(over.body.error.retry.after_ms > HOUR_MS - 60000 && over.body.error.retry.after_ms <= HOUR_MS, String(over.body.error.retry.after_ms));
  assert.equal(code(await s.call('POST', PURCHASE, { body: { item_id: 'frame_brass', price: 'x' } })), 'VALIDATION', 'a bad shape is refused before the limit');
  assert.equal(code(await s.call('POST', PURCHASE, { body: { item_id: 'frame_gold', price: 200 } })), 'VALIDATION', 'an unknown item too');
  assert.equal(code(await s.call('POST', PURCHASE, { uid: OTHER, body: { item_id: 'frame_brass', price: 200 } })), 'ok', 'another account has its own');
  assert.equal(code(await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: 'frame_brass' } })), 'ok', 'the loadout has its own bucket');
  assert.equal(s.shop.calls.filter((c) => c[0] === 'purchase').length, 301);
  s.clock.t += HOUR_MS;
  assert.equal(code(await s.call('POST', PURCHASE, { body: { item_id: 'frame_brass', price: 200 } })), 'ok', 'an hour on');
});

test('PUT /v1/me/loadout: the session, unknown_slot, bad_request, then storage: AUTH_INVALID or VALIDATION with its reason', async (t) => {
  const s = await startPublic(t);
  assert.equal(code(await s.call('PUT', LOADOUT, { uid: null, body: { slot: 'card_frame', item_id: '' } })), 'AUTH_REQUIRED');
  for (const b of [{}, { slot: 'hat', item_id: 'frame_brass' }, { slot: 'CARD_FRAME', item_id: '' }, { slot: 3, item_id: '' }, { slot: 'emote', item_id: 5 }]) {
    const r = await s.call('PUT', LOADOUT, { body: b });
    assert.deepEqual([r.status, code(r), r.body.error.message, reason(r)], [400, 'VALIDATION', "That isn't a slot.", 'unknown_slot'], JSON.stringify(b));
  }
  for (const b of [{ slot: 'card_frame' }, { slot: 'card_frame', item_id: null }, { slot: 'card_frame', item_id: 5 }, { slot: 'card_frame', item_id: 'Frame Brass' }, { slot: 'card_frame', item_id: ' ' }]) {
    const r = await s.call('PUT', LOADOUT, { body: b });
    assert.deepEqual([r.status, code(r), r.body.error.message, reason(r)], [400, 'VALIDATION', 'Send the item to equip, or "" for none.', 'bad_request'], JSON.stringify(b));
  }
  assert.deepEqual([s.shop.calls, s.accounts.calls], [[], []]);

  const ok = await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: 'frame_brass', user_id: OTHER } });
  assert.deepEqual(ok.body, { result: 'ok', data: { loadout: { ...EMPTY, card_frame: 'frame_brass' } } });
  const cleared = await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: '' } });
  assert.deepEqual(cleared.body.data.loadout, EMPTY);
  assert.deepEqual(s.shop.calls, [['equip', LIVE, 'card_frame', 'frame_brass', CATALOG], ['equip', LIVE, 'card_frame', '', CATALOG]]);
  assert.deepEqual(s.accounts.calls, [], 'the equip\'s transaction is the live-account check');

  const refusals = {
    unknown_item: "That item isn't in the shop.",
    wrong_slot: "That item doesn't go in that slot.",
    not_owned: "You don't own that item yet.",
  };
  for (const [why, message] of Object.entries(refusals)) {
    s.shop.equip = { refused: why };
    const r = await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: 'frame_arena' } });
    assert.deepEqual([r.status, code(r), r.body.error.message, r.body.error.details], [400, 'VALIDATION', message, { reason: why }], why);
  }
  s.shop.equip = { refused: 'gone' };
  const gone = await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: '' } });
  assert.deepEqual([code(gone), gone.status, gone.body.error.scope], ['AUTH_INVALID', 401, 'account']);
});

test('PUT /v1/me/loadout: RATE_LIMITED past 600 an hour per account (shop-loadout-uid)', async (t) => {
  const s = await startPublic(t);
  for (let i = 0; i < 600; i++) assert.equal(code(await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: '' } })), 'ok', `call ${i}`);
  const over = await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: '' } });
  assert.deepEqual([over.status, code(over)], [429, 'RATE_LIMITED']);
  assert.equal(code(await s.call('PUT', LOADOUT, { body: { slot: 'hat', item_id: '' } })), 'VALIDATION', 'the shape first');
  assert.equal(code(await s.call('PUT', LOADOUT, { uid: OTHER, body: { slot: 'card_frame', item_id: '' } })), 'ok');
  assert.equal(code(await s.call('POST', PURCHASE, { body: { item_id: 'frame_brass', price: 200 } })), 'ok', 'purchases have their own bucket');
  s.clock.t += HOUR_MS;
  assert.equal(code(await s.call('PUT', LOADOUT, { body: { slot: 'card_frame', item_id: '' } })), 'ok');
});

test('GET /v1/users/:id/loadout: public; the shared id check (no details), unknown_user (404), else {user_id, loadout}', async (t) => {
  const s = await startPublic(t);
  const r = await s.call('GET', '/v1/users/7/loadout', { uid: null });
  assert.deepEqual(r.body, { result: 'ok', data: { user_id: 7, loadout: { ...EMPTY, card_frame: 'frame_brass' } } });
  for (const id of ['0', '-3', 'abc', '1.5', '99999999999']) {
    const bad = await s.call('GET', `/v1/users/${id}/loadout`, { uid: null });
    assert.deepEqual([bad.status, code(bad), bad.body.error.message, 'details' in bad.body.error], [400, 'VALIDATION', "That player id isn't valid.", false], id);
  }
  const none = await s.call('GET', '/v1/users/404/loadout', { uid: null });
  assert.deepEqual([none.status, code(none), none.body.error.message, reason(none)], [404, 'VALIDATION', "That player doesn't exist.", 'unknown_user']);
  assert.deepEqual(s.shop.calls, [['loadout', 7, CATALOG], ['loadout', 404, CATALOG]]);
});

test('POST /v1/me/accolades/sync: unlocked_items is the reconcile\'s (accolade sync), after the sync; [] when it throws or none', async (t) => {
  const s = await startPublic(t);
  const body = { accolades: { _last_updated: 5, StepInTheArena: 1 } };
  const r = await s.call('POST', '/v1/me/accolades/sync', { body });
  assert.deepEqual(r.body, { result: 'ok', data: { user_accolades: { StepInTheArena: { earned: 1 } }, ignored_keys: ['Nope'], unlocked_items: ['frame_arena'] } });
  assert.deepEqual(s.accolades.calls, [['sync', LIVE, body.accolades]]);
  assert.deepEqual(s.shop.calls, [['reconcile', LIVE, 'accolade sync', CATALOG]]);

  s.shop.unlocks = [];
  assert.deepEqual((await s.call('POST', '/v1/me/accolades/sync', { body })).body.data.unlocked_items, []);
  s.shop.reconcileThrows = true;
  const broken = await s.call('POST', '/v1/me/accolades/sync', { body });
  assert.deepEqual([code(broken), broken.body.data.unlocked_items, broken.body.data.ignored_keys], ['ok', [], ['Nope']], 'the sync wrote: still ok');
  assert.ok(s.lines.includes(`[shop] user ${LIVE}: the unlock reconcile (accolade sync) failed: the reconcile broke`), s.lines.join('\n'));

  const gone = await s.call('POST', '/v1/me/accolades/sync', { uid: 9, body });
  assert.equal(code(gone), 'AUTH_INVALID');
  assert.equal(s.accolades.calls.length, 3, 'a gone account syncs nothing');
});

test('the closed shop: every shop route INTERNAL after its session check; the accolade sync answers [] and never reconciles', async (t) => {
  const s = await startPublic(t, { catalog: CLOSED });
  assert.equal(code(await s.call('GET', '/v1/shop', { uid: null })), 'AUTH_REQUIRED', 'the session first');
  for (const [method, path, body, uid] of [
    ['GET', '/v1/shop', undefined, LIVE],
    ['POST', PURCHASE, { item_id: 'frame_brass', price: 200 }, LIVE],
    ['POST', PURCHASE, { item_id: 'Bad', price: 'x' }, LIVE],
    ['PUT', LOADOUT, { slot: 'card_frame', item_id: '' }, LIVE],
    ['GET', '/v1/users/7/loadout', undefined, null],
    ['GET', '/v1/users/abc/loadout', undefined, null],
    ['GET', '/v1/shop', undefined, 9],
  ]) {
    const r = await s.call(method, path, { uid, body });
    assert.deepEqual([r.status, code(r)], [500, 'INTERNAL'], `${method} ${path} ${JSON.stringify(body)}`);
  }
  assert.equal(code(await s.call('POST', PURCHASE, { uid: null, body: { item_id: 'frame_brass', price: 200 } })), 'AUTH_REQUIRED');
  const acc = await s.call('POST', '/v1/me/accolades/sync', { body: { accolades: { _last_updated: 5, StepInTheArena: 1 } } });
  assert.deepEqual([code(acc), acc.body.data.unlocked_items], ['ok', []]);
  assert.deepEqual([s.shop.calls, s.accounts.calls], [[], [LIVE]], 'no store call; only the sync\'s account check');
});

// The internal API with a registry stand-in: every player seated; privateIds the lobbies the brain knows as private.
async function startInternal(t, { catalog = CATALOG } = {}) {
  const lines = capture(t);
  const privateIds = new Set();
  const match = { verifiedSeat: () => true, isPrivate: (id) => privateIds.has(id) };
  const shop = fakeShop();
  const accolades = fakeAccolades();
  const deleted = new Set();
  const store = {
    async userExists(uid) { return !deleted.has(uid); },
    playerAccoladesSync: (b) => accolades.playerAccoladesSync(b),
    reconcileUnlocks: (uid, opts) => shop.reconcileUnlocks(uid, opts),
    getLoadout: (uid, opts) => shop.getLoadout(uid, opts),
  };
  const base = await listen(t, createInternalApp({ env: { LOBBY_MASTER_KEY }, match, store, catalog }));
  const lobby = 'f'.repeat(24);
  const call = (method, path, { body, id = lobby, keyed = true } = {}) => {
    const h = { 'X-RJ-Wire': '17' };
    if (keyed) Object.assign(h, { 'X-RJ-Lobby': id, 'X-RJ-Lobby-Key': lobbyKey(id) });
    return send(`${base}/internal/v1${path}`, method, { headers: h, body });
  };
  return { call, shop, accolades, deleted, privateIds, lobby, lines };
}

test('GET /internal/v1/users/:id/loadout: the lobby key, a positive id, then the loadout -- every slot "" for no account', async (t) => {
  const s = await startInternal(t);
  const nokey = await s.call('GET', '/users/7/loadout', { keyed: false });
  assert.deepEqual([nokey.status, code(nokey)], [401, 'AUTH_REQUIRED']);
  for (const id of ['-3', '0', 'abc']) assert.equal(code(await s.call('GET', `/users/${id}/loadout`)), 'VALIDATION', `${id}: no bot's negative id`);
  assert.deepEqual((await s.call('GET', '/users/7/loadout')).body, { result: 'ok', data: { user_id: 7, loadout: { ...EMPTY, card_frame: 'frame_brass' } } });
  assert.deepEqual((await s.call('GET', '/users/404/loadout')).body, { result: 'ok', data: { user_id: 404, loadout: EMPTY } });
  assert.deepEqual(s.shop.calls, [['loadout', 7, CATALOG], ['loadout', 404, CATALOG]]);

  const closed = await startInternal(t, { catalog: CLOSED });
  assert.equal(code(await closed.call('GET', '/users/7/loadout', { keyed: false })), 'AUTH_REQUIRED', 'the lobby key first');
  assert.deepEqual([(await closed.call('GET', '/users/7/loadout')).status, code(await closed.call('GET', '/users/7/loadout'))], [500, 'INTERNAL']);
  assert.deepEqual(closed.shop.calls, []);
});

test('POST /internal/v1/match/accolades: unlocked_items (match accolades); [] when the reconcile throws, the account is gone, or the shop is closed', async (t) => {
  const s = await startInternal(t);
  const accolades = { _last_updated: 9, StepInTheArena: 1 };
  const r = await s.call('POST', '/match/accolades', { body: { user_id: 7, accolades } });
  assert.deepEqual(r.body, { result: 'ok', data: { user_accolades: { StepInTheArena: { earned: 1 } }, ignored_keys: ['Nope'], unlocked_items: ['frame_arena'] } });
  assert.deepEqual(s.shop.calls, [['reconcile', 7, 'match accolades', CATALOG]]);

  s.shop.reconcileThrows = true;
  const broken = await s.call('POST', '/match/accolades', { body: { user_id: 7, accolades } });
  assert.deepEqual([code(broken), broken.body.data.unlocked_items], ['ok', []]);
  assert.ok(s.lines.includes('[shop] user 7: the unlock reconcile (match accolades) failed: the reconcile broke'), s.lines.join('\n'));
  s.shop.reconcileThrows = false;

  s.deleted.add(7);
  const gone = await s.call('POST', '/match/accolades', { body: { user_id: 7, accolades } });
  assert.deepEqual(gone.body.data, { user_accolades: {}, ignored_keys: ['StepInTheArena'], unlocked_items: [] });
  assert.equal(s.accolades.calls.length, 2, 'a gone account syncs nothing');

  const closed = await startInternal(t, { catalog: CLOSED });
  const c = await closed.call('POST', '/match/accolades', { body: { user_id: 7, accolades } });
  assert.deepEqual([code(c), c.body.data.unlocked_items, c.body.data.ignored_keys], ['ok', [], ['Nope']]);
  assert.deepEqual(closed.shop.calls, [], 'never reconciled');
});

test('the private-lobby guard: a private lobby\'s accolades are ignored -- nothing synced or unlocked, a warn line, the deleted shape', async (t) => {
  const s = await startInternal(t);
  s.privateIds.add(s.lobby);
  const bad = await s.call('POST', '/match/accolades', { body: { user_id: 0, accolades: {} } });
  assert.equal(code(bad), 'VALIDATION', 'the user_id check first, unchanged');
  const r = await s.call('POST', '/match/accolades', { body: { user_id: 7, accolades: { _last_updated: 9, StepInTheArena: 1, Ghost: 2 } } });
  assert.deepEqual(r.body, { result: 'ok', data: { user_accolades: {}, ignored_keys: ['StepInTheArena', 'Ghost'], unlocked_items: [] } });
  const odd = await s.call('POST', '/match/accolades', { body: { user_id: 7, accolades: 'none' } });
  assert.deepEqual(odd.body.data, { user_accolades: {}, ignored_keys: [], unlocked_items: [] });
  assert.deepEqual([s.accolades.calls, s.shop.calls], [[], []], 'the sync and the reconcile never called');
  assert.ok(s.lines.some((l) => l.includes(`[match] lobby ${s.lobby}: accolades from a private lobby ignored (user 7)`)), s.lines.join('\n'));

  // The measurement: the same call from a public lobby reaches the sync.
  s.privateIds.clear();
  assert.equal((await s.call('POST', '/match/accolades', { body: { user_id: 7, accolades: { _last_updated: 9, StepInTheArena: 1 } } })).body.data.unlocked_items.length, 1);
  assert.equal(s.accolades.calls.length, 1);
});
