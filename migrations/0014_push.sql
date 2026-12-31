-- RJ 497: a phone's address for push notifications, on its device credential. Wobble Planet specs/push.md, 2.1 and 2.5;
-- the reads and writes are src/storage/push.js (and auth/credentials.js, whose revoke clears the three).
--
-- user_credentials gains, all NULL for a phone with notifications off:
--   push_provider  fcm (Android, a Firebase Installation ID) or apns (iOS, a device token)
--   push_address   opaque; unique, so one phone is never on two credentials. ascii_bin: it matches exactly
--   push_at        when it was last registered, UTC by the brain's clock, in ms
-- They are set only on a live credential and cleared in the statement that sets revoked_at, so no revoked row keeps one.
-- An account's delete, the guest cull and the dev scrub already take the whole row.
--
-- IF NOT EXISTS (MariaDB 10.0.2+): running it again changes nothing. Nothing here rewrites a row.

ALTER TABLE user_credentials
  ADD COLUMN IF NOT EXISTS push_provider ENUM('fcm', 'apns') CHARACTER SET ascii COLLATE ascii_bin NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS push_address VARCHAR(512) CHARACTER SET ascii COLLATE ascii_bin NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS push_at DATETIME(3) NULL DEFAULT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_credentials_push_address ON user_credentials (push_address);
