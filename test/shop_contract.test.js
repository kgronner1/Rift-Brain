'use strict';
// RJ 601, the shop's catalog rules (Wobble Planet specs/shop.md, 2.2 and 2.4), with no database: the shipped catalog
// validates and opens; each rule of the validator refuses on its own; every purchase ref fits the ledger; the purchase
// source is the brain's alone. Whether each accolade_key is a real accolade is test/shop.db.test.js's.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const S = require('../src/contract/shop');
const P = require('../src/contract/payload');

const SHIPPED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'contract', 'shopCatalog.json'), 'utf8'));

function doc(items, extra = {}) {
  return { schema: 1, items, ...extra };
}
const SHOP = { id: 'frame_brass', category: 'card_frame', source: 'shop', price: 200 };
const ACC = { id: 'frame_arena', category: 'card_frame', source: 'accolade', accolade_key: 'StepInTheArena', price: 300 };

function problems(d) {
  return S.validateCatalog(d);
}

// Exactly one problem, matching re.
function refusedOnce(d, re, what) {
  const p = problems(d);
  assert.equal(p.length, 1, `${what}: ${JSON.stringify(p)}`);
  assert.match(p[0], re, what);
}

test('the shipped catalog validates, and opens into its 16 items in file order', () => {
  assert.deepEqual(problems(SHIPPED), []);
  const c = S.openCatalog();
  assert.equal(c.open, true);
  assert.deepEqual(c.problems, []);
  assert.deepEqual(c.items.map((i) => i.id), SHIPPED.items.map((i) => i.id));
  assert.equal(c.items.length, 16);
  assert.equal(c.byId.get('frame_arena').accolade_key, 'StepInTheArena');
  assert.deepEqual(c.accoladeItems.map((i) => i.accolade_key),
    ['Ghost', 'RiftJumper', 'BaitandSwitch', 'StepInTheArena', 'Eureka', 'Globetrotter', 'OneSmallStep']);
  for (const slot of S.SLOTS) assert.equal(c.items.filter((i) => i.category === slot).length, 2, `two items in ${slot}`);
  assert.equal(c.items.filter((i) => i.source === 'shop').length, 9);
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.items) && Object.isFrozen(c.items[0]), 'the handle is frozen');
  assert.deepEqual(Object.keys(c.byId.get('frame_brass')), ['id', 'category', 'source', 'price']);
  assert.deepEqual(Object.keys(c.byId.get('frame_arena')), ['id', 'category', 'source', 'accolade_key', 'price']);
});

test('openCatalog never throws: an invalid document is a closed handle naming its problems; a test passes its own', () => {
  for (const bad of [null, 'x', [], {}, doc([]), doc([{ ...SHOP, price: 0 }])]) {
    const c = S.openCatalog(bad);
    assert.equal(c.open, false, JSON.stringify(bad));
    assert.deepEqual([c.items, c.accoladeItems, c.byId.size], [[], [], 0]);
    assert.ok(c.problems.length >= 1);
  }
  const own = S.openCatalog(doc([SHOP, ACC]));
  assert.equal(own.open, true);
  assert.deepEqual(own.accoladeItems.map((i) => i.id), ['frame_arena']);
  const mine = doc([{ ...SHOP }]);
  const c = S.openCatalog(mine);
  mine.items[0].price = 9;
  assert.equal(c.byId.get('frame_brass').price, 200, 'the handle holds copies, not the document');
  const hostile = { schema: 1, get items() { throw new Error('boom'); } };
  assert.equal(S.openCatalog(hostile).open, false, 'a document that throws while read');
});

test('the document: exactly {schema: 1, items: [1..500]}', () => {
  refusedOnce(doc([SHOP], { extra: 1 }), /keys it should not: extra/, 'an unknown top-level key');
  refusedOnce({ schema: 2, items: [SHOP] }, /schema must be 1/, 'another schema');
  refusedOnce({ schema: '1', items: [SHOP] }, /schema must be 1/, 'a string schema');
  refusedOnce({ items: [SHOP] }, /schema must be 1/, 'no schema');
  refusedOnce(doc([]), /1\.\.500/, 'no items');
  refusedOnce({ schema: 1 }, /items must be an array/, 'no items key');
  const many = Array.from({ length: S.MAX_ITEMS + 1 }, (_, i) => ({ ...SHOP, id: `item_${i}` }));
  refusedOnce(doc(many), /1\.\.500/, 'over 500');
  assert.deepEqual(problems(doc(many.slice(0, S.MAX_ITEMS))), [], '500 exactly');
  assert.deepEqual(problems('[]'), ['the catalog is not a JSON object']);
});

test('each item rule refused on its own', () => {
  const cases = [
    [{ ...SHOP, id: 'frame_brass' }, /used twice/, 'a duplicate id', [SHOP]],
    [{ ...SHOP, id: 'Frame' }, /id must match/, 'a capital'],
    [{ ...SHOP, id: 'fb' }, /id must match/, 'too short'],
    [{ ...SHOP, id: `f${'x'.repeat(40)}` }, /id must match/, '41 characters'],
    [{ ...SHOP, id: '9frame' }, /id must match/, 'a leading digit'],
    [{ ...SHOP, id: 'frame-brass' }, /id must match/, 'a dash'],
    [{ ...SHOP, id: 7 }, /id must match/, 'a number'],
    [{ ...SHOP, category: 'hat' }, /category must be one of the slots/, 'an unknown category'],
    [{ ...SHOP, category: 'emote' }, /category must be one of the slots/, 'an emote (not in this catalog)'],
    [{ ...SHOP, price: 0 }, /price must be an integer 1\.\.100000/, 'price 0'],
    [{ ...SHOP, price: -5 }, /price must be/, 'a negative price'],
    [{ ...SHOP, price: 2.5 }, /price must be/, 'a fractional price'],
    [{ ...SHOP, price: 100001 }, /price must be/, 'over PRICE_MAX'],
    [{ ...SHOP, price: '200' }, /price must be/, 'a string price'],
    [{ ...SHOP, colour: 'red' }, /keys it should not: colour/, 'an unknown key'],
    [{ ...SHOP, accolade_key: 'Ghost' }, /a shop item has keys it should not: accolade_key/, 'a shop item with a key'],
    [{ id: 'frame_arena', category: 'card_frame', source: 'accolade', price: 300 }, /missing accolade_key/, 'an accolade item without its key'],
    [{ ...ACC, accolade_key: 'Step In' }, /accolade_key must match/, 'a key with a space'],
    [{ ...ACC, accolade_key: 'x'.repeat(65) }, /accolade_key must match/, 'a key over 64'],
    [{ ...SHOP, source: 'Ghost' }, /source must be one of shop, accolade/, 'the brief\'s one-field source'],
    [{ id: 'frame_brass', category: 'card_frame', source: 'shop' }, /missing price/, 'no price', null, 2],
    ['frame_brass', /not an object/, 'a string item'],
  ];
  for (const [item, re, what, before = null, count = 1] of cases) {
    const p = problems(doc([...(before || []), item]));
    assert.equal(p.length, count, `${what}: ${JSON.stringify(p)}`);
    assert.match(p[0], re, what);
  }
  assert.deepEqual(problems(doc([SHOP, ACC, { ...ACC, id: 'star_arena', category: 'menu_star' }])), [], 'several items may name one accolade');
  assert.deepEqual(problems(doc([{ ...SHOP, price: 1 }, { ...ACC, price: 100000 }])), [], 'the price range is inclusive');
});

test('SLOTS is the eight, in order; the constants', () => {
  assert.deepEqual(S.SLOTS, ['ship_decor', 'ship_vfx', 'ship_sfx', 'card_frame', 'menu_star', 'menu_background', 'menu_planets', 'menu_dressing']);
  assert.deepEqual(S.SOURCES, ['shop', 'accolade']);
  assert.deepEqual([S.PRICE_MIN, S.PRICE_MAX, S.MAX_ITEMS], [1, 100000, 500]);
  assert.ok(Object.isFrozen(S.SLOTS));
});

test('every purchase:<id> fits the ledger\'s ref; the longest id possible does too', () => {
  assert.equal(P.PURCHASE_REF_PREFIX, 'purchase:');
  for (const item of SHIPPED.items) assert.ok(`${P.PURCHASE_REF_PREFIX}${item.id}`.length <= P.REF_MAX, item.id);
  const longest = `a${'b'.repeat(39)}`;
  assert.ok(S.ITEM_ID_RE.test(longest));
  assert.equal(`${P.PURCHASE_REF_PREFIX}${longest}`.length, 49);
  assert.ok(49 <= P.REF_MAX);
});

test('purchase is a ledger source the brain alone writes: in SOURCES, in neither caller\'s list, refused for both', () => {
  assert.ok(P.SOURCES.includes('purchase'));
  assert.equal(P.FROM_CLIENT.includes('purchase'), false);
  assert.equal(P.FROM_SERVER.includes('purchase'), false);
  for (const from of ['client', 'server']) {
    for (const amount of [-100, 5000, 200]) {
      assert.deepEqual(P.checkEntry({ ref: 'purchase:frame_brass', source: 'purchase', amount }, from), { ok: false, reason: 'source not allowed here' });
    }
  }
  // A purchase: ref under another source is a bad ref: no client entry can take one first.
  assert.deepEqual(P.checkEntry({ ref: 'purchase:frame_brass', source: 'sp_run', amount: 10 }), { ok: false, reason: 'bad ref' });
  assert.deepEqual(P.checkEntry({ ref: 'purchase:frame_brass', source: 'accolade', amount: 100 }), { ok: false, reason: 'bad ref' });
  assert.deepEqual(P.checkEntry({ ref: 'purchase:frame_brass', source: 'carry', amount: 10 }), { ok: false, reason: 'bad ref' });
  assert.deepEqual(P.checkEntry({ ref: 'purchase:frame_brass', source: 'accolade', amount: 100 }, 'server'), { ok: false, reason: 'bad ref' });
});
