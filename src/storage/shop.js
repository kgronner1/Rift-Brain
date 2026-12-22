'use strict';
// RJ 601: the shop's tables (migrations/0013): user_item_unlocks, user_items, user_loadout. The contract is Wobble
// Planet specs/shop.md; the catalog is a file (src/contract/shopCatalog.json), opened once by the brain's main() and
// handed to every function here as `catalog` (contract/shop.js openCatalog); nothing here reads the file itself.
//
// A purchase spends through the payload ledger (storage/payloadLedger.js): one transaction whose first statements are
// lockTotals (users LOCK IN SHARE MODE, then user_stats FOR UPDATE: account deletion's order), so purchases, credits,
// match results and a delete of the same account are serialized. Every read after the lock is a locking read. The
// purchase and the equip run READ COMMITTED (implementation choice, not in the contract): a locking read of a row that
// is not there then takes no gap lock, so two accounts buying at the same moment never deadlock on a shared gap of
// user_items' or payload_ledger's index. Within one account the user_stats lock serializes purchases, and equips take the
// users row FOR UPDATE to serialize theirs (RJ 612: a shared lock let two equips of different slots both read before
// either committed, each answering without the other's, and the party view shows an equip's answer).
//
// Times in answers are whole Unix seconds (UNIX_TIMESTAMP of the database's own TIMESTAMP columns).

const { getDB } = require('../db');
const { loadAccoladeColumns, loadAccoladeTimeColumns, quoteColumn } = require('./columns');
const { lockTotals, insertLedgerRow } = require('./payloadLedger');
const { SLOTS, emptyLoadout } = require('../contract/shop');
const { PURCHASE_REF_PREFIX } = require('../contract/payload');
const log = require('../log');

// purchaseItem's refusals and the code each answers (specs/shop.md 2.6.2, step 5).
const REFUSAL_CODES = Object.freeze({ gone: 'AUTH_INVALID', locked: 'ITEM_LOCKED', price: 'PRICE_CHANGED', short: 'INSUFFICIENT_PAYLOAD' });

const OWNED_ROW = `SELECT price_paid, UNIX_TIMESTAMP(acquired_at) AS acquired_at FROM user_items
  WHERE user_id = ? AND item_id = ? LOCK IN SHARE MODE`;
const UNLOCK_ROW = `SELECT UNIX_TIMESTAMP(unlocked_at) AS unlocked_at FROM user_item_unlocks
  WHERE user_id = ? AND item_id = ? LOCK IN SHARE MODE`;
const READ_COMMITTED = 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED';

function secs(v) {
  return v === null || v === undefined ? null : Math.floor(Number(v));
}

// A loadout from user_loadout rows ({slot, item_id}; a LEFT JOIN's empty row is skipped), read-time validated: every
// slot of SLOTS is a key; a row whose item the catalog no longer holds, or holds in another category, reads ""; a row
// whose slot is not a slot is left out. Pure.
function loadoutView(rows, catalog) {
  const out = emptyLoadout();
  for (const r of rows) {
    if (!SLOTS.includes(r.slot)) continue;
    const item = catalog.byId.get(r.item_id);
    out[r.slot] = item && item.category === r.slot ? item.id : '';
  }
  return out;
}

// One catalog item as every answer writes it (2.6): id, category, price (the catalog's now), source and state always;
// accolade_key for an accolade item; unlocked_at for an accolade item with an unlock row; acquired_at and price_paid when
// owned. owned: {acquired_at, price_paid} or null. State: owned (a user_items row, unlock row or not), else available (a
// shop item, or an accolade item with its unlock row), else locked. Pure.
function itemView(item, { unlockedAt = null, owned = null } = {}) {
  const unlocked = item.source === 'accolade' && unlockedAt !== null;
  const v = { id: item.id, category: item.category, price: item.price, source: item.source };
  if (item.source === 'accolade') v.accolade_key = item.accolade_key;
  v.state = owned ? 'owned' : (item.source === 'shop' || unlocked ? 'available' : 'locked');
  if (unlocked) v.unlocked_at = unlockedAt;
  if (owned) {
    v.acquired_at = owned.acquired_at;
    v.price_paid = owned.price_paid;
  }
  return v;
}

function ownedOf(row) {
  return row ? { acquired_at: secs(row.acquired_at), price_paid: Number(row.price_paid) } : null;
}

// The boot line (2.10): the counts per category, or why the shop is closed. Pure.
function catalogLine(catalog) {
  if (!catalog.open) {
    return { level: 'error', line: `[shop] the catalog is not valid: ${catalog.problems.join('; ')}; the shop is closed` };
  }
  const counts = SLOTS.map((s) => `${s} ${catalog.items.filter((it) => it.category === s).length}`);
  return { level: 'info', line: `[shop] catalog: ${catalog.items.length} items (${counts.join(', ')})` };
}

function logCatalogOpened(catalog) {
  const { level, line } = catalogLine(catalog);
  log[level](line);
}

// The accolade keys that are a column of both user_accolades and user_accolades_time_earned (each list cached as
// loadAccoladeColumns() is). An item whose key is not one stays locked.
async function accoladeKeysInBoth() {
  const [counts, times] = await Promise.all([loadAccoladeColumns(), loadAccoladeTimeColumns()]);
  return new Set([...counts].filter((k) => times.has(k)));
}

// At boot, once the listeners are up (2.2): every accolade item's key checked against the two accolade tables. Never
// throws. Logs an error per item whose key is no column of both (it stays locked), or one warning when the columns
// could not be read. Returns the ids of the items it named, or null when nothing was checked.
async function checkCatalogSources(catalog) {
  try {
    if (!catalog || !catalog.open) return null;
    let known;
    try {
      known = await accoladeKeysInBoth();
    } catch (error) {
      log.warn(`[shop] the catalog's accolade keys were not checked: ${error && error.message}`);
      return null;
    }
    const bad = catalog.accoladeItems.filter((it) => !known.has(it.accolade_key));
    for (const it of bad) {
      log.error(`[shop] item ${it.id}: its accolade_key ${it.accolade_key} is not a column of user_accolades and user_accolades_time_earned; it stays locked`);
    }
    return bad.map((it) => it.id);
  } catch (error) {
    log.warn(`[shop] the catalog's accolade keys were not checked: ${error && error.message}`);
    return null;
  }
}

// The unlock on first earn (2.8): for each accolade item the account has earned and holds no unlock row for, one
// INSERT IGNORE INTO user_item_unlocks (one statement per item, no transaction). items: the items to look at (default:
// every accolade item of the catalog). Earned: a user_accolades count of 1 or more, or a first-earned time in
// user_accolades_time_earned that is not NULL -- so a count a later sync lowered to 0 still unlocks, and so does every
// accolade earned before the shop. Returns the ids newly unlocked by this call (its insert affected a row), in catalog
// order; two reconciles at once report each item once between them. An account that is gone unlocks nothing (no users
// row to read, or the foreign key refuses the insert). Columns are quoted after the column check, never otherwise.
async function reconcileUnlocks(userId, { items, via = 'reconcile', catalog, db = getDB() } = {}) {
  if (!catalog || !catalog.open) return [];
  let candidates = (items || catalog.accoladeItems).filter((it) => it && it.source === 'accolade');
  if (!candidates.length) return [];
  const known = await accoladeKeysInBoth();
  candidates = candidates.filter((it) => known.has(it.accolade_key));
  if (!candidates.length) return [];

  const [held] = await db.execute('SELECT item_id FROM user_item_unlocks WHERE user_id = ?', [userId]);
  const have = new Set(held.map((r) => r.item_id));
  const missing = candidates.filter((it) => !have.has(it.id));
  if (!missing.length) return [];

  const keys = [...new Set(missing.map((it) => it.accolade_key))];
  const selects = keys.flatMap((k, i) => [`a.${quoteColumn(k)} AS n${i}`, `t.${quoteColumn(k)} AS t${i}`]);
  const [rows] = await db.execute(
    `SELECT ${selects.join(', ')} FROM users u
     LEFT JOIN user_accolades a ON a.user_id = u.user_id
     LEFT JOIN user_accolades_time_earned t ON t.user_id = u.user_id
     WHERE u.user_id = ?`,
    [userId],
  );
  if (!rows.length) return [];
  const row = rows[0];
  const earned = new Set(keys.filter((k, i) => Number(row[`n${i}`]) >= 1 || (row[`t${i}`] !== null && row[`t${i}`] !== undefined)));

  const fresh = [];
  for (const it of missing) {
    if (!earned.has(it.accolade_key)) continue;
    let r;
    try {
      [r] = await db.execute(
        'INSERT IGNORE INTO user_item_unlocks (user_id, item_id, accolade_key) VALUES (?, ?, ?)',
        [userId, it.id, it.accolade_key],
      );
    } catch (error) {
      if (error && (error.code === 'ER_NO_REFERENCED_ROW_2' || error.code === 'ER_NO_REFERENCED_ROW')) continue;
      throw error;
    }
    if (r && r.affectedRows === 1) fresh.push(it.id);
  }
  const order = new Map(catalog.items.map((it, i) => [it.id, i]));
  fresh.sort((a, b) => (order.has(a) ? order.get(a) : Infinity) - (order.has(b) ? order.get(b) : Infinity));
  if (fresh.length) log.info(`[shop] user ${userId}: unlocked ${fresh.join(', ')} (${via})`);
  return fresh;
}

// GET /v1/shop's read (2.6.1), after the route's reconcile: in one read-only transaction (one moment's balance, items
// and loadout), {items, slots, loadout, balance, earned_alltime}. Every catalog item in file order with this account's
// state; an owned item the catalog no longer holds is not listed. null when the account is gone (deleted after the
// route's live-account check: AUTH_INVALID); an account with no user_stats row throws (INTERNAL).
async function getShopView(userId, { catalog, db = getDB() } = {}) {
  const conn = await db.getConnection();
  let rows;
  try {
    await conn.query('START TRANSACTION READ ONLY');
    const [users] = await conn.execute('SELECT user_id FROM users WHERE user_id = ?', [userId]);
    if (!users.length) {
      await conn.rollback();
      return null;
    }
    const [stats] = await conn.execute(
      'SELECT COALESCE(currency_amount, 0) AS amount, COALESCE(currency_earned_alltime, 0) AS earned FROM user_stats WHERE user_id = ?',
      [userId],
    );
    if (!stats.length) throw new Error('No matching user stats found.');
    const [owned] = await conn.execute(
      'SELECT item_id, price_paid, UNIX_TIMESTAMP(acquired_at) AS acquired_at FROM user_items WHERE user_id = ?', [userId]);
    const [unlocks] = await conn.execute(
      'SELECT item_id, UNIX_TIMESTAMP(unlocked_at) AS unlocked_at FROM user_item_unlocks WHERE user_id = ?', [userId]);
    const [loadout] = await conn.execute('SELECT slot, item_id FROM user_loadout WHERE user_id = ?', [userId]);
    await conn.commit();
    rows = { stats: stats[0], owned, unlocks, loadout };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
  const ownedBy = new Map(rows.owned.map((r) => [r.item_id, ownedOf(r)]));
  const unlockedBy = new Map(rows.unlocks.map((r) => [r.item_id, secs(r.unlocked_at)]));
  return {
    items: catalog.items.map((it) => itemView(it, {
      unlockedAt: unlockedBy.has(it.id) ? unlockedBy.get(it.id) : null, owned: ownedBy.get(it.id) || null,
    })),
    slots: [...SLOTS],
    loadout: loadoutView(rows.loadout, catalog),
    balance: Number(rows.stats.amount),
    earned_alltime: Number(rows.stats.earned),
  };
}

function refused(status, details = null) {
  return { status, code: REFUSAL_CODES[status], details };
}

// Steps 3-8 of 2.5, under lockTotals' locks; every read a locking read. Returns {commit, out}.
async function purchaseSteps(conn, userId, item, price, ref, totals) {
  const unlockedAt = async () => {
    const [r] = await conn.execute(UNLOCK_ROW, [userId, item.id]);
    return r.length ? secs(r[0].unlocked_at) : null;
  };
  const answer = async (status, unlocked, balance, extra = {}) => {
    const [owned] = await conn.execute(OWNED_ROW, [userId, item.id]);
    return { status, item: itemView(item, { unlockedAt: unlocked, owned: ownedOf(owned[0]) }), balance, earned_alltime: totals.earned, ...extra };
  };

  // 3. Already owned: the retry after a lost answer, at any price, unlock row or not.
  const [owned] = await conn.execute(OWNED_ROW, [userId, item.id]);
  if (owned.length) return { commit: true, out: await answer('owned', await unlockedAt(), totals.amount) };

  // 4. Paid for but not owned (only a hand edit does it): the ownership row from the ledger row, nothing charged.
  const [paid] = await conn.execute('SELECT amount FROM payload_ledger WHERE user_id = ? AND ref = ? LOCK IN SHARE MODE', [userId, ref]);
  if (paid.length) {
    await conn.execute('INSERT INTO user_items (user_id, item_id, price_paid, ledger_ref) VALUES (?, ?, ?, ?)',
      [userId, item.id, -Number(paid[0].amount), ref]);
    return { commit: true, out: await answer('owned', await unlockedAt(), totals.amount, { restored: ref }) };
  }

  // 5. Locked: an accolade item with no unlock row.
  const unlocked = item.source === 'accolade' ? await unlockedAt() : null;
  if (item.source === 'accolade' && unlocked === null) return { commit: false, out: refused('locked', { accolade_key: item.accolade_key }) };
  // 6. The price sent is not the catalog's.
  if (price !== item.price) return { commit: false, out: refused('price', { price: item.price }) };
  // 7. The balance is short (NULL read as 0 by lockTotals). A balance exactly the price buys it.
  if (totals.amount < item.price) return { commit: false, out: refused('short', { balance: totals.amount, price: item.price }) };

  // 8. The purchase: the ledger row, the ownership row, the balance; _last_updated as it was.
  const balance = totals.amount - item.price;
  if (!(await insertLedgerRow(conn, userId, { ref, source: 'purchase', amount: -item.price, balanceAfter: balance }))) {
    throw new Error(`${ref} is already in user ${userId}'s ledger`);
  }
  await conn.execute('INSERT INTO user_items (user_id, item_id, price_paid, ledger_ref) VALUES (?, ?, ?, ?)', [userId, item.id, item.price, ref]);
  await conn.execute('UPDATE user_stats SET currency_amount = ?, _last_updated = _last_updated WHERE user_id = ?', [balance, userId]);
  return { commit: true, out: await answer('purchased', unlocked, balance) };
}

function logPurchase(userId, item, out) {
  if (out.status === 'purchased') {
    log.info(`[shop] user ${userId} bought ${item.id} for ${item.price}; balance ${out.balance}`);
  } else if (out.status === 'owned' && out.restored) {
    log.error(`[shop] user ${userId}: ownership of ${item.id} restored from its ledger row ${out.restored}`);
  } else if (out.status === 'owned') {
    log.info(`[shop] user ${userId}: ${item.id} already owned; balance ${out.balance}`);
  } else {
    const d = out.details ? ` (${Object.entries(out.details).map(([k, v]) => `${k}=${v}`).join(', ')})` : '';
    log.info(`[shop] user ${userId}: purchase of ${item.id} refused ${out.code}${d}`);
  }
}

// A purchase (2.5). The route has checked the body's shape and that the catalog holds the item. Returns
//   {status: 'purchased' | 'owned', item, balance, earned_alltime}     ok (item: itemView, state owned)
//   {status: 'gone' | 'locked' | 'price' | 'short', code, details}     a refusal, nothing written; code is REFUSAL_CODES'
// and throws for an account with no user_stats row (INTERNAL), or a duplicate key under the lock (cannot happen).
async function purchaseItem(userId, itemId, price, { catalog, db = getDB() } = {}) {
  const item = catalog && catalog.open ? catalog.byId.get(itemId) : undefined;
  if (!item) throw new Error(`purchaseItem: ${String(itemId).slice(0, 40)} is not in the catalog`);

  // 1. An accolade item is reconciled first, autocommitted, on its own connection: an accolade earned a moment ago
  // buys without a shop read. A failure does not stop the purchase.
  if (item.source === 'accolade') {
    try {
      await reconcileUnlocks(userId, { items: [item], via: 'purchase', catalog, db });
    } catch (error) {
      log.error(`[shop] user ${userId}: the unlock reconcile (purchase) failed: ${error && error.message}`);
    }
  }

  // 2. One transaction, its first statements lockTotals.
  const ref = `${PURCHASE_REF_PREFIX}${item.id}`;
  const conn = await db.getConnection();
  let out;
  try {
    await conn.query(READ_COMMITTED);
    await conn.beginTransaction();
    const totals = await lockTotals(conn, userId);
    if (totals.missing === 'user') {
      await conn.rollback();
      out = refused('gone');
    } else if (totals.missing) {
      throw new Error('No matching user stats found.');
    } else {
      const step = await purchaseSteps(conn, userId, item, price, ref, totals);
      if (step.commit) await conn.commit();
      else await conn.rollback();
      out = step.out;
    }
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
  logPurchase(userId, item, out);
  return out;
}

// PUT /v1/me/loadout's write (2.6.3): one transaction whose first statement locks the users row FOR UPDATE (deletion's
// order; two equips of one account queue on it, so the later answer always holds the earlier's change, RJ 612). The
// route has checked that slot is a slot and item_id is "" or an id. Returns {loadout} (the whole loadout as this
// transaction read it), or {refused: 'gone' | 'unknown_item' | 'wrong_slot' | 'not_owned'}, nothing written. item_id
// "" clears the slot (nothing there is fine).
async function equipItem(userId, slot, itemId, { catalog, db = getDB() } = {}) {
  const conn = await db.getConnection();
  let out;
  try {
    await conn.query(READ_COMMITTED);
    await conn.beginTransaction();
    const [users] = await conn.execute('SELECT user_id FROM users WHERE user_id = ? FOR UPDATE', [userId]);
    if (!users.length) {
      await conn.rollback();
      return { refused: 'gone' };
    }
    if (itemId === '') {
      await conn.execute('DELETE FROM user_loadout WHERE user_id = ? AND slot = ?', [userId, slot]);
    } else {
      const item = catalog.byId.get(itemId);
      let refusal = null;
      if (!item) refusal = 'unknown_item';
      else if (item.category !== slot) refusal = 'wrong_slot';
      else {
        const [own] = await conn.execute('SELECT 1 AS owned FROM user_items WHERE user_id = ? AND item_id = ? LOCK IN SHARE MODE', [userId, itemId]);
        if (!own.length) refusal = 'not_owned';
      }
      if (refusal) {
        await conn.rollback();
        return { refused: refusal };
      }
      await conn.execute(
        'INSERT INTO user_loadout (user_id, slot, item_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE item_id = VALUES(item_id)',
        [userId, slot, itemId],
      );
    }
    const [rows] = await conn.execute('SELECT slot, item_id FROM user_loadout WHERE user_id = ?', [userId]);
    await conn.commit();
    out = { loadout: loadoutView(rows, catalog) };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
  if (itemId === '') log.info(`[shop] user ${userId} cleared ${slot}`);
  else log.info(`[shop] user ${userId} equipped ${itemId} in ${slot}`);
  return out;
}

// An account's loadout (2.6.4, 2.6.5), read-time validated; null when there is no such account.
async function getLoadout(userId, { catalog, db = getDB() } = {}) {
  const [rows] = await db.execute(
    'SELECT l.slot, l.item_id FROM users u LEFT JOIN user_loadout l ON l.user_id = u.user_id WHERE u.user_id = ?',
    [userId],
  );
  if (!rows.length) return null;
  return loadoutView(rows, catalog);
}

// RJ 612: what a party member wears in the party view (Wobble Planet specs/friends.md 2.9): getLoadout()'s, or every
// slot "" while the shop is closed (the catalog failed its check at boot), with no read. null when there is no such
// account. The match registry's readLoadout (app.js).
async function partyLoadout(userId, { catalog, db } = {}) {
  if (!catalog || !catalog.open) return emptyLoadout();
  return getLoadout(userId, db ? { catalog, db } : { catalog });
}

module.exports = {
  REFUSAL_CODES,
  emptyLoadout,
  loadoutView,
  itemView,
  catalogLine,
  logCatalogOpened,
  checkCatalogSources,
  reconcileUnlocks,
  getShopView,
  purchaseItem,
  equipItem,
  getLoadout,
  partyLoadout,
};
