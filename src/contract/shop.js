'use strict';
// RJ 601: the shop's catalog (Wobble Planet specs/shop.md, 2.2). The file is shopCatalog.json beside this module; this
// module validates it and opens it into the one handle the brain passes everywhere. Pure: it logs nothing and reads no
// database. Whether an accolade_key is a real accolade is checked outside it (storage/shop.js checkCatalogSources at
// boot, and test/shop.db.test.js).
//
// The file's rules over time (as an accolade key's): an id is never renamed, reused or removed, and an item's category
// and source never change once shipped. Its price may change (PRICE_CHANGED). Wobble Planet keeps a byte-identical copy
// at Tools/harness/fixtures/shopCatalog.json, for its tests only.

// The eight slots, one per category (specs/shop.md 1.1). Wobble Planet's ShopClient.SLOTS holds the same list: change
// both together.
const SLOTS = Object.freeze([
  'ship_decor', 'ship_vfx', 'ship_sfx', 'card_frame', 'menu_star', 'menu_background', 'menu_planets', 'menu_dressing',
]);
const SOURCES = Object.freeze(['shop', 'accolade']);
// 3..40 characters, so `purchase:<id>` (the ledger's ref) is at most 49, inside its 64.
const ITEM_ID_RE = /^[a-z][a-z0-9_]{2,39}$/;
// An Accolade.key is its title less every non-letter.
const ACCOLADE_KEY_RE = /^[A-Za-z]{1,64}$/;
const PRICE_MIN = 1;
// Gap-fill (2.2): the carry's ceiling; any real price is far below it.
const PRICE_MAX = 100000;
const MAX_ITEMS = 500;
const SCHEMA = 1;

// Each source's keys, exactly (gap-fill: strict, unlike a tolerant reader -- the file is ours, and a misspelt key
// should fail a test, not ship).
const KEYS = Object.freeze({
  shop: Object.freeze(['id', 'category', 'source', 'price']),
  accolade: Object.freeze(['id', 'category', 'source', 'accolade_key', 'price']),
});

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Every slot of SLOTS, empty: the base look.
function emptyLoadout() {
  return Object.fromEntries(SLOTS.map((s) => [s, '']));
}

function show(v) {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : (s.length > 60 ? `${s.slice(0, 57)}...` : s);
}

// The catalog document's problems, as strings; none is valid.
function validateCatalog(doc) {
  const problems = [];
  if (!isObject(doc)) return ['the catalog is not a JSON object'];
  const extra = Object.keys(doc).filter((k) => k !== 'schema' && k !== 'items');
  if (extra.length) problems.push(`the catalog has keys it should not: ${extra.join(', ')}`);
  if (doc.schema !== SCHEMA) problems.push(`schema must be ${SCHEMA} (it is ${show(doc.schema)})`);
  if (!Array.isArray(doc.items)) {
    problems.push('items must be an array');
    return problems;
  }
  if (doc.items.length < 1 || doc.items.length > MAX_ITEMS) {
    problems.push(`items must hold 1..${MAX_ITEMS} items (it holds ${doc.items.length})`);
  }
  const seen = new Set();
  doc.items.forEach((item, i) => {
    const at = `items[${i}]${isObject(item) && typeof item.id === 'string' ? ` (${item.id.slice(0, 40)})` : ''}`;
    if (!isObject(item)) {
      problems.push(`${at}: not an object`);
      return;
    }
    if (!SOURCES.includes(item.source)) {
      problems.push(`${at}: source must be one of ${SOURCES.join(', ')} (it is ${show(item.source)})`);
    } else {
      const want = KEYS[item.source];
      const unknown = Object.keys(item).filter((k) => !want.includes(k));
      const missing = want.filter((k) => !(k in item));
      if (unknown.length) problems.push(`${at}: a ${item.source} item has keys it should not: ${unknown.join(', ')}`);
      if (missing.length) problems.push(`${at}: a ${item.source} item is missing ${missing.join(', ')}`);
    }
    if (typeof item.id !== 'string' || !ITEM_ID_RE.test(item.id)) {
      problems.push(`${at}: id must match ${ITEM_ID_RE} (it is ${show(item.id)})`);
    } else if (seen.has(item.id)) {
      problems.push(`${at}: id ${item.id} is used twice`);
    } else {
      seen.add(item.id);
    }
    if (!SLOTS.includes(item.category)) problems.push(`${at}: category must be one of the slots (it is ${show(item.category)})`);
    if ('accolade_key' in item && (typeof item.accolade_key !== 'string' || !ACCOLADE_KEY_RE.test(item.accolade_key))) {
      problems.push(`${at}: accolade_key must match ${ACCOLADE_KEY_RE} (it is ${show(item.accolade_key)})`);
    }
    if (!Number.isInteger(item.price) || item.price < PRICE_MIN || item.price > PRICE_MAX) {
      problems.push(`${at}: price must be an integer ${PRICE_MIN}..${PRICE_MAX} (it is ${show(item.price)})`);
    }
  });
  return problems;
}

function closedHandle(problems) {
  return Object.freeze({ open: false, items: Object.freeze([]), byId: new Map(), accoladeItems: Object.freeze([]), problems: Object.freeze([...problems]) });
}

const SHIPPED = Symbol('the shipped catalog');

// The catalog handle, opened once and passed everywhere: {open: true, items (file order), byId (Map), accoladeItems,
// problems: []} for a valid document, {open: false, items: [], byId: new Map(), accoladeItems: [], problems} for an
// invalid one. Never throws. doc: the shipped file (./shopCatalog.json) unless a test passes its own. Each item is a
// frozen copy, {id, category, source, price} or {id, category, source, accolade_key, price}.
function openCatalog(doc = SHIPPED) {
  if (doc === SHIPPED) {
    try {
      // eslint-disable-next-line global-require
      doc = require('./shopCatalog.json');
    } catch (error) {
      return closedHandle([`src/contract/shopCatalog.json could not be read: ${error.message}`]);
    }
  }
  let problems;
  try {
    problems = validateCatalog(doc);
  } catch (error) {
    problems = [`the catalog could not be checked: ${error.message}`];
  }
  if (problems.length) return closedHandle(problems);
  const items = doc.items.map((it) => Object.freeze(it.source === 'accolade'
    ? { id: it.id, category: it.category, source: it.source, accolade_key: it.accolade_key, price: it.price }
    : { id: it.id, category: it.category, source: it.source, price: it.price }));
  return Object.freeze({
    open: true,
    items: Object.freeze(items),
    byId: new Map(items.map((it) => [it.id, it])),
    accoladeItems: Object.freeze(items.filter((it) => it.source === 'accolade')),
    problems: Object.freeze([]),
  });
}

module.exports = {
  SLOTS,
  SOURCES,
  ITEM_ID_RE,
  ACCOLADE_KEY_RE,
  PRICE_MIN,
  PRICE_MAX,
  MAX_ITEMS,
  emptyLoadout,
  validateCatalog,
  openCatalog,
};
