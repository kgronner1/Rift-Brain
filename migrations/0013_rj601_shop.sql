-- RJ 601: the shop (Wobble Planet specs/shop.md, 2.3). src/storage/shop.js reads and writes these; the catalog itself
-- is a file, src/contract/shopCatalog.json.
--
-- user_item_unlocks: accolade items only, one row per account and item, written once (INSERT IGNORE) when the account
--   has earned the item's accolade, and never deleted but by the account's delete. accolade_key is the key the item
--   named when it unlocked, for audit.
-- user_items: ownership. ledger_ref is the purchase's payload_ledger row (purchase:<item_id>); its foreign key onto
--   payload_ledger's (user_id, ref) key means no item is owned without the row that paid for it.
-- user_loadout: one row per filled slot; clearing a slot deletes its row. Its foreign key onto user_items means nothing
--   unowned is ever equipped. updated_at's ON UPDATE is harmless: nothing reads it to settle a sync.
--
-- Every user column takes users.user_id's exact type (read from INFORMATION_SCHEMA, as 0009 and 0012 do), which a
-- foreign key needs, and cascades: an account's delete (RJ 473) and the guest cull (RJ 493) take every row; storage
-- deleteUser also deletes them first (USER_TABLES). Ids and keys are ascii_bin, so they match exactly. Times are the
-- database's clock. In this order: user_items references payload_ledger (0009), user_loadout references user_items.
--
-- CREATE TABLE IF NOT EXISTS: running it again changes nothing.

SET @user_id_type := (
  SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'user_id'
);
SET @uid := COALESCE(@user_id_type, 'users_user_id_NOT_FOUND');

SET @sql := CONCAT(
  'CREATE TABLE IF NOT EXISTS user_item_unlocks (',
  '  user_id ', @uid, ' NOT NULL,',
  '  item_id VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,',
  '  accolade_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,',
  '  unlocked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,',
  '  PRIMARY KEY (user_id, item_id),',
  '  CONSTRAINT fk_user_item_unlocks_user_id FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := CONCAT(
  'CREATE TABLE IF NOT EXISTS user_items (',
  '  user_id ', @uid, ' NOT NULL,',
  '  item_id VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,',
  '  price_paid INT NOT NULL,',
  '  ledger_ref VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,',
  '  acquired_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,',
  '  PRIMARY KEY (user_id, item_id),',
  '  UNIQUE KEY uq_user_items_user_ledger_ref (user_id, ledger_ref),',
  '  CONSTRAINT fk_user_items_user_id FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE,',
  '  CONSTRAINT fk_user_items_ledger FOREIGN KEY (user_id, ledger_ref) REFERENCES payload_ledger (user_id, ref) ON DELETE CASCADE',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := CONCAT(
  'CREATE TABLE IF NOT EXISTS user_loadout (',
  '  user_id ', @uid, ' NOT NULL,',
  '  slot VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,',
  '  item_id VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,',
  '  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,',
  '  PRIMARY KEY (user_id, slot),',
  '  KEY ix_user_loadout_user_item (user_id, item_id),',
  '  CONSTRAINT fk_user_loadout_user_id FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE,',
  '  CONSTRAINT fk_user_loadout_item FOREIGN KEY (user_id, item_id) REFERENCES user_items (user_id, item_id) ON DELETE CASCADE',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
