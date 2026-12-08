-- RJ 496 (phase B): friends, and per-player mutes and blocks. Wobble Planet specs/friends.md, 2.4; the routes are in
-- src/routes/v1/friends.js, the reads and writes in src/storage/friends.js.
--
-- friendships: one row per pair, user_lo < user_hi (a CHECK holds it), requester_id the one who asked (one of the two).
--   pending until the other accepts (or asks back: the two requests meet); accepted_at is set then. A decline, a
--   removal and a block delete the row.
-- user_blocks: one row per (who did it, the other), kind mute or block; a new kind replaces the old. Directional (who
--   did it), but its effect is both ways (no emotes either way; a block also refuses requests, invites and follows).
--
-- Every user column takes users.user_id's exact type (read from INFORMATION_SCHEMA, as 0007 does), which a foreign key
-- needs, and cascades: an account's delete (RJ 473) and the guest cull (RJ 493) take every row naming it; storage
-- deleteUser also deletes them first (USER_TABLES, by each user column). Times are UTC with milliseconds, written by
-- the brain from its own clock (as invites' are).
--
-- CREATE TABLE IF NOT EXISTS: running it again changes nothing.

SET @user_id_type := (
  SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'user_id'
);
SET @uid := COALESCE(@user_id_type, 'users_user_id_NOT_FOUND');

SET @sql := CONCAT(
  'CREATE TABLE IF NOT EXISTS friendships (',
  '  user_lo ', @uid, ' NOT NULL,',
  '  user_hi ', @uid, ' NOT NULL,',
  '  requester_id ', @uid, ' NOT NULL,',
  '  status ENUM(''pending'', ''accepted'') NOT NULL,',
  '  created_at DATETIME(3) NOT NULL,',
  '  accepted_at DATETIME(3) NULL DEFAULT NULL,',
  '  PRIMARY KEY (user_lo, user_hi),',
  '  KEY ix_friendships_user_hi (user_hi),',
  '  KEY ix_friendships_requester_id (requester_id),',
  '  CONSTRAINT ck_friendships_pair CHECK (user_lo < user_hi AND requester_id IN (user_lo, user_hi)),',
  '  CONSTRAINT fk_friendships_user_lo FOREIGN KEY (user_lo) REFERENCES users (user_id) ON DELETE CASCADE,',
  '  CONSTRAINT fk_friendships_user_hi FOREIGN KEY (user_hi) REFERENCES users (user_id) ON DELETE CASCADE,',
  '  CONSTRAINT fk_friendships_requester_id FOREIGN KEY (requester_id) REFERENCES users (user_id) ON DELETE CASCADE',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := CONCAT(
  'CREATE TABLE IF NOT EXISTS user_blocks (',
  '  user_id ', @uid, ' NOT NULL,',
  '  other_id ', @uid, ' NOT NULL,',
  '  kind ENUM(''mute'', ''block'') NOT NULL,',
  '  created_at DATETIME(3) NOT NULL,',
  '  PRIMARY KEY (user_id, other_id),',
  '  KEY ix_user_blocks_other_id (other_id),',
  '  CONSTRAINT ck_user_blocks_pair CHECK (user_id <> other_id),',
  '  CONSTRAINT fk_user_blocks_user_id FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE,',
  '  CONSTRAINT fk_user_blocks_other_id FOREIGN KEY (other_id) REFERENCES users (user_id) ON DELETE CASCADE',
  ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
