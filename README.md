# rift-brain

This is a node server endpoint that will control game lobbies and placement of players who connect to the server.

Players will ping this api, a receive either a port to connect to for the game or a wait code.

Game lobbies will contact the api for health checks and to update game status and player counts.

This api will create and destroy game instances as needed.

AUTOMATIC START UP:

Rift-Brain should automatically start on server bootup using pm2

To list and check active instances type "pm2 list".

ON NEW SERVER:

"pm2 stop rift-brain"
will stop an instance
"pm2 start rift-brain" 
will start it
"ps -ef" 
will show a full list of processes
"mysql -u USER -p"
type password then you're into db.
"use rift_brain"
tables are user and user_stats

allow scp uploads
chmod u+w /home/ec2-user

TO MANUALLY START SERVER:

node ./src/app.js

Must be done in Rift-Brain folder for .env reasons

## Layout (RJ 462)

```
src/app.js              bootstrap: env, database, lobby registry, listeners
src/config/env.js       every setting, from .env, validated at boot (see .env.example)
src/db.js               the MySQL pool
src/match/lobbies.js    the legacy brain's game instances and join queue (in process memory)
src/match/registry.js   a new environment's lobbies, seats and lobby-wait queue, per wire protocol (RJ 466)
src/match/parties.js    parties' membership and each member's app, in process memory; the registry owns it (RJ 604)
src/match/manifest.js   SERVERS_DIR/manifest.json: which server binary serves which (wire, fp) (RJ 466)
src/match/host.js       the box side: UDP port test, starting and stopping game servers (RJ 466)
src/routes/internal/    the internal API, game server -> brain, on 127.0.0.1:INTERNAL_PORT (RJ 466)
src/match/ports.js      which game port is free
src/match/process.js    spawning and killing game server processes
src/storage/            today's storage.js, split by table; payloadLedger.js is the payload ledger (RJ 587); shop.js the
                        shop's purchases, unlocks and loadouts (RJ 601)
src/routes/legacy/      today's routes, unchanged in path and shape; served only by the legacy brain (RJ 494)
src/migrate.js          schema migrations (see "Migrations")
src/config/remoteSchema.js  the remote config document's rules (RJ 463)
src/config/remote.js    the brain's copy of its remote config document, read every 30 s (RJ 465)
src/contract/           the /v1 envelope and the error code registry (RJ 465); payload.js, the ledger's entry rules (RJ 587);
                        shop.js and shopCatalog.json, the shop's catalog and its rules (RJ 601)
src/middleware/         /v1's request id, client-header gates, session auth, rate limits, errors (RJ 465)
src/auth/               tokens (sign/verify, the lobby key) and device credentials (RJ 465)
src/routes/v1/          API v1 (RJ 465); /v1/match/join and /v1/queue's lobby kind (RJ 466); its admission kind (RJ 468)
src/guests/cull.js      the hourly cull of idle guest accounts (RJ 493)
src/invites/sweep.js    the hourly sweep of expired invites (RJ 458); src/storage/invites.js is the table
src/social/hub.js       friends' long-poll, presence and in-app invites, in process memory (RJ 496);
                        src/storage/friends.js is the friendships and user_blocks tables
src/push/               push notifications for lobby invites (RJ 497): the FCM and APNs senders, the keys;
                        src/storage/push.js is the phones' addresses, on user_credentials
src/social/partyRoom.js the party room (RJ 614): the WebSocket that relays members' main menu jumps to each other
web/join/               the invite link site (RJ 458): its values, page, fonts and build; ops/join/publish.sh
                        publishes it to join.riftjumpers.space (infra/README.md, "The invite link site (RJ 458)")
src/admission/          the admission queue in front of sign-in (RJ 468, spec M6), in process memory
src/feedback/           player feedback (RJ 488/489): the entry's cleaning, the sheet's row, the sheet forwarder
ops/feedback/           the Player Feedback sheet's Apps Script and its runbook (RJ 489)
src/log.js              every log line, with tokens, credentials and passwords redacted (RJ 465)
fixtures/               join_token_v1.txt and its builder: the client's cross-language token test (RJ 465)
test/                   npm test (node --test); pure tests need no database
config/                 the remote config documents, one per environment (RJ 463)
ops/config/             validate.mjs, publish.sh, rollback.sh (RJ 463)
ops/db/scrub_snapshot.sh  scrubs a copy of player data (RJ 469): "Player data outside production"
infra/                  CloudFormation, the box's provisioning, and their tests (RJ 463): infra/README.md
```

With `ENV` unset the brain behaves exactly as before RJ 462 (port 3000 on every interface, UDP 8080-8085,
the single server binary in /home/ec2-user), so the legacy box keeps its `.env` as it is. A new environment
(`ENV=dev|alpha|prod`) must spell out `PUBLIC_PORT`, `INTERNAL_PORT`, `GAME_PORTS`, `GAME_HOST`, `SERVERS_DIR` and
its three keys, binds 127.0.0.1, and serves none of today's matchmaking routes (only `GET /` and
`/server_health_check` of them): it matches through `/v1/match/join`.

`npm test` runs every test. Database tests run only when `RJ_TEST_DB` is set.

## Migrations

The schema is `migrations/NNNN_name.sql`, applied in order by `src/migrate.js` and recorded (with each file's
SHA-256) in `schema_migrations`. No new dependencies: it uses mysql2.

```
npm run migrate                  # apply what is pending
npm run migrate -- --baseline    # on a copy of rift_brain: mark 0001 applied without running it
npm run migrate -- --status      # list applied and pending, change nothing
```

- It reads `MYSQL_*` from `.env` and runs only with `ENV=dev|alpha|prod`. It refuses the legacy `rift_brain`
  database outright: the legacy brain still reads `users.access_token` until cutover.
- A fresh database is built from 0001. A database that already has tables needs `--baseline` first, and
  0001 is refused on it, so the baseline can never be replayed over real data.
- An applied migration's file must never change (the run stops); fix forward with a new number.
- `GET_LOCK` keeps two runs from overlapping. DDL is not transactional, so a migration that fails part way is
  not recorded; write each step to check before it acts (0002 does), so it can simply be run again.
- A new table, a new `users` column, or a string column in a table the dev scrub keeps is named in
  `ops/db/scrub_snapshot.sh`'s "Every table" block with how the scrub treats it. Until it is, every scrub stops, and
  `npm test` fails for a table or a `users` column ("Player data outside production").

| File | What |
|---|---|
| `0001_baseline.sql` | today's `rift_brain` schema, dumped from the box (not yet in git, see below) |
| `0002_hardening.sql` | `UNIQUE` on `users.username` and `users.email`; `user_credentials`; drops `users.access_token` |
| `0003_feedback.sql` | the `feedback` table (RJ 488) |
| `0004_guests.sql` | `users.is_guest`; `users.email` and `users.password` NULL-able; the cull's index (RJ 493) |
| `0005_stats_defaults.sql` | `user_stats.num_jumps_alltime` and `mp_num_items_stolen_alltime` default to 0, NULLs backfilled (RJ 495) |
| `0006_feedback_drop_ip.sql` | drops `feedback.ip` and rebuilds the table, so no address stays in its data file (RJ 504) |
| `0007_invites.sql` | the `invites` table: one row per invite link, cascading on the user's delete (RJ 458) |
| `0008_rj565_accolades.sql` | 17 accolade columns in both accolade tables; `user_stats.sp_num_rivals_killed_alltime` and `sp_most_rivals_killed_in_a_run` (RJ 565) |
| `0009_payload_ledger.sql` | the `payload_ledger` table: one row per payload change, unique per (user, entry id), cascading on the user's delete; no backfill (RJ 587) |
| `0010_rj585_mode_wins.sql` | `user_stats.mp_num_stock_matches_won_alltime`, `mp_num_domination_matches_won_alltime` and `mp_num_time_matches_won_alltime`, after `mp_num_matches_won_alltime`, NOT NULL DEFAULT 0; no backfill (RJ 585) |
| `0011_rj585_accolades.sql` | 3 accolade columns in both accolade tables: `GlovesOff`, `WolvesatBay`, `WhosHouse` (RJ 585) |
| `0012_friends.sql` | `friendships` and `user_blocks` (RJ 496): "Friends (RJ 496)" |
| `0013_rj601_shop.sql` | `user_item_unlocks`, `user_items` and `user_loadout`, `user_id` typed from `users.user_id` as 0009's; each cascading on the user's delete, `user_items` on its ledger row and `user_loadout` on its item (RJ 601) |
| `0014_push.sql` | `user_credentials.push_provider`, `push_address` (unique) and `push_at`, NULL: "Push notifications (RJ 497)" |

**A new accolade** is a migration and nothing else (0008, 0011): a column named by the client's `Accolade.key` (its title
less every character but a letter) in `user_accolades` -- `int(10) unsigned NOT NULL DEFAULT 0`, its earn count -- and
in `user_accolades_time_earned` -- `timestamp NULL DEFAULT NULL`, its first-earned time -- `ADD COLUMN IF NOT EXISTS`.
Both lists are read from INFORMATION_SCHEMA, the valid keys cached for five minutes. Until the columns exist every sync
and match report answers the key in `ignored_keys`, and the game server pays no first it cannot see recorded. A
per-match fact an accolade reads travels in the match's stats, which `findUpdatedPlayerStats()` reads by name and
otherwise ignores (Who's House?'s hill takes); only a fact kept for all time needs a `user_stats` column (0010).

**Making `0001_baseline.sql`** (once, by hand, on the box). Over SSH:

```
mysqldump -u <db user> -p --no-data --skip-comments --skip-add-drop-table --routines --triggers rift_brain \
  | sed -E 's/ AUTO_INCREMENT=[0-9]+//' > ~/0001_baseline.sql
```

`--skip-add-drop-table` matters: a default dump starts each table with `DROP TABLE IF EXISTS`. The `sed` drops
today's row counters, so a fresh database starts its ids at 1. Then, on the Mac, from this checkout:

```
scp -i <pem> ec2-user@<host>:~/0001_baseline.sql migrations/0001_baseline.sql
grep -c '^CREATE TABLE' migrations/0001_baseline.sql     # users, user_stats, user_accolades, ... (5 or more)
grep -nE 'DROP TABLE|INSERT INTO' migrations/0001_baseline.sql   # nothing
```

Commit it as it is: migrate records its checksum, and an edit after the first run stops every later run.

**Tests.** `npm test` runs the pure tests. The database tests (`test/migrate.db.test.js`) run when
`RJ_TEST_DB=mysql://user:pass@127.0.0.1:3306/rj_migrate_test` names a disposable database (the name must contain
`test`; every test drops and recreates it). They build from a miniature 0001, and from the real one once it exists.

## API v1 (RJ 465)

A new environment (`ENV=dev|alpha|prod`) serves `/v1` on its public listener, and of today's routes only the probes
`GET /` and `/server_health_check`: today's storage routes (`/single_player_stats_sync`, `/user_all_stats`, ...) take
a `user_id` without any auth, so they are no longer served outside the legacy brain (RJ 494) and answer 404 there.
The legacy brain (`ENV` unset) serves no `/v1` and is otherwise unchanged. The contract is the alpha-readiness spec,
section 4: any change to it needs Alex and Kyler.

- **Every response is an envelope** (`src/contract/envelope.js`): `{result:"ok",data}`, `{result:"error",error}` or
  `{result:"queued",queued}`. A route raises `fail('VALIDATION', { message })`; `src/contract/codes.js` fills the
  retry, scope, action and status, and config `messages.<CODE>` overrides the text. Every response carries
  `X-RJ-Ref`, the same `ref` as the error body and the request's `[v1]` log line.
- **In order**, for every `/v1` request: the ref; the client-header gates of spec 4.9 (`ENV_MISMATCH`,
  `API_UNSUPPORTED`, `UPDATE_REQUIRED` app then multiplayer, `MAINTENANCE`), before the body is read; the body
  (64 KB); then the route, whose locked ones check `Authorization: Bearer <session>` (`AUTH_REQUIRED`,
  `AUTH_EXPIRED`) and their rate limits.
- **The gates and the limits come from the remote config document** at `CONFIG_URL` (`src/config/remote.js`):
  fetched at boot and every 30 s, read field by field (a bad field keeps its last value), refused whole for another
  `env`, an older `serial` or another `schema`. If CloudFront is unreachable the brain keeps its last copy; until the
  first fetch, the compiled defaults (open gates, spec 4.5's limits).
- **Sign-in.** `POST /v1/accounts` and a password login at `POST /v1/session` issue a device credential (32 random
  bytes; the database keeps only its SHA-256 in `user_credentials`) and a one-hour session token. A credential restore
  at `/v1/session` issues a session. Logging out revokes one: see "Logging out (RJ 506)" below. To revoke a device by
  hand, `UPDATE user_credentials SET revoked_at = NOW(), push_provider = NULL, push_address = NULL, push_at = NULL WHERE
  id = ?` (a revoked row keeps no push address, RJ 497).
- **Tokens** (`src/auth/tokens.js`): `base64url(payload).base64url(HMAC-SHA256(key bytes, payload part))`, no
  padding, times in seconds. `SESSION_KEY` signs sessions; a dev token is invalid in alpha.
- **Rate limits** (`server.rate_limits` in config, per minute, in memory): password logins per IP and per account,
  account creation per IP and per username/email, credential restores per credential, credential revokes per credential
  (RJ 506, the restore's limit in a bucket of its own), account deletes per account (RJ 473). Over a limit:
  `RATE_LIMITED` with `retry: after` and `Retry-After`.
- **Logs** go through `src/log.js`, which redacts any value under a key naming a password, token, credential,
  authorization, grant or session, and anything shaped like one of our tokens. Request bodies are never logged. A
  `/v1` request gets its `[v1]` line; any other request gets morgan's `tiny` line (`GET /favicon.ico 404 150 - 0.3 ms`).
- **A health check the brain passed is not logged** (RJ 510). Route 53's check of alpha (`infra/cfn/rj-edge.yaml`)
  GETs `/` every few seconds, and was 99.8% of alpha's log (~1 MB a day). `src/app.js` leaves out a `GET /` with no
  query, answered 2xx, from a User-Agent starting `Amazon-Route53-Health-Check-Service`. Everything else at `/` is
  logged: a check answered otherwise (`GET / 503 ...`) or never answered (`GET / - ...`), a query string, another
  method or another User-Agent. Whether the check passes is its alarm's to tell, `rj-alpha-api-down`
  (infra/README.md, "Monitoring (RJ 487)"), not the log's.
- **`fixtures/join_token_v1.txt`** is the client's cross-language test (Wobble Planet copies it to
  `Tools/harness/fixtures/`). `node fixtures/build_join_token_v1.js --write` rebuilds it; `npm test` fails if it drifts.

**Tests.** `npm test` runs the contract tests (`test/contract.test.js` pins the registry to spec 4.3 and the
envelope's shapes; `test/v1_http.test.js` the gates' order and the middleware's), tokens, log redaction and the SQL
key filters with no database. `test/v1.db.test.js` drives every route against a database built from `migrations/`
when `RJ_TEST_DB` is set, e.g. with a throwaway MariaDB 10.11:

```
docker run -d --name rb-test-db -e MARIADB_ROOT_PASSWORD=pw -p 127.0.0.1:33306:3306 mariadb:10.11
RJ_TEST_DB=mysql://root:pw@127.0.0.1:33306/rj_migrate_test npm test
docker rm -f rb-test-db
```

Dev and alpha run on Node 20 (RJ 477, infra/README.md, "Node 20 (RJ 477)"); the legacy brain still runs on Node 16,
so runtime code uses no global `fetch` until cutover (the config fetcher is `https.get`). Tests may use newer Node.
On Node 20.12.2 (the box's), `test/v1_http.test.js`'s gate test fails in its own `fetch` client (that undici
retries a 421 and then reports `UND_ERR_REQ_CONTENT_LENGTH_MISMATCH`); the brain answers it correctly, and 20.20 passes.


### Logging out (RJ 506)

`POST /v1/session/revoke {credential: {user_id, token}}` revokes that credential: its `user_credentials.revoked_at` is
set, and every later restore or refresh with it is `AUTH_INVALID` (scope `account`). Without it, LOG OUT only forgot the
credential on the device, so a copy of the save kept signing in until the account was deleted. It is additive to spec
section 4.10, which said a credential is revocable but had no route for it. Alex approved it; Kyler approves it in
review. The choices made where the spec was silent, also in `src/routes/v1/session.js`:

- **The credential is the proof, not a session.** It takes the restore's shape, so a device whose one-hour session has
  lapsed can still log out. A bearer, if one is sent, is ignored.
- **It says nothing about the credential.** The answer is `ok {}` for a credential that was live, already revoked,
  unknown, or names another user. A second revoke keeps the first one's `revoked_at`.
- **Its refusals:** `VALIDATION` "That sign-in couldn't be read. Please sign in again." for an unreadable credential (as
  the restore). `RATE_LIMITED` per credential hash at `server.rate_limits.restore_per_min_credential`, in a bucket of
  its own (`revoke-credential`). No new code and no new config field.
- **No admission, and not a multiplayer route.** The app gates (env, api, `min_build`, app maintenance) apply; the
  multiplayer ones don't.
- **The phone's push address goes with it** (RJ 497), in the same statement.
- **Only that device is signed out.** The account's other credentials stay live. A session already issued is stateless
  and lives out its hour.
- **The name.** It sits beside the restore it undoes. `DELETE /v1/session` would name the session, which is stateless,
  and `/v1/me/...` routes take a session.
- **The log** gets `[session] user <id> revoked a credential` when a row changed, and nothing otherwise. The token is
  never logged.

The client (Wobble Planet `Net.session.logout()`) forgets the credential at once and sends the revoke without a bearer
through a small outbox on the device (RJ 509), which sends it again after no answer, a 5xx or `RATE_LIMITED`, the next
boot included; `ok`, `VALIDATION` and `AUTH_INVALID` end it. A password login or a new account over a guest's or another
account's credential revokes the replaced one the same way (RJ 508). Wobble Planet `docs/backend-accounts.md`,
"Logging out (RJ 506)".

**Tests.** `test/session_revoke_http.test.js` covers the checks in order, the one answer, no session, no admission and
the gates, with no database. `test/v1.db.test.js` covers the real revoke against `migrations/`: the restore and the
refresh are refused after it, the other devices are untouched, and the log line is written.

### The payload ledger (RJ 587)

The payload balance is the brain's. Every change to it is one row of `payload_ledger` (`migrations/0009_payload_ledger.sql`),
keyed by an entry id, `ref`, that counts once per account: a resent entry, the retry of a call whose answer was lost, and the
same first reported by single player and by a game server all pay once. `user_stats.currency_amount` and
`currency_earned_alltime` stay the running totals (the leaderboards, `GET /v1/users/:id/stats` and the post-match JSON read
them), written in the same transaction as each row, so a balance is always what `user_stats` held when 0009 ran (there is no
backfill) plus the account's rows. The contract is Wobble Planet's RJ 587 spec, additive to spec section 4 (Alex and Kyler,
2026-11-22).

- **`POST /v1/me/payload/credit`** 🔒 `{entries: [{ref, source, amount}, ...]}`, 0..32 entries; an empty array reads the
  balance. Not an array, more than 32, or an entry that is not an object: `VALIDATION` before any database work, and nothing
  is applied. Then `AUTH_INVALID` for a deleted account, as the syncs (a delete that lands during the call too), and
  `INTERNAL` for an account with no `user_stats` row: never an ok that would have the client drop its entries. No rate
  limit, no admission, not a multiplayer route. ok, one answer per entry in the order sent:

  ```
  {"balance": 520, "earned_alltime": 1020,
   "entries": [{"ref": "carry", "status": "applied", "credited": 50}, {"ref": "run:k3Jx9_aQ", "status": "duplicate"}, ...]}
  ```

  - `applied`: inserted now. `credited` is what it added.
  - `duplicate`: the account already holds that ref, from an earlier call or earlier in this one. Nothing is added.
  - `rejected`, with a `reason`: `bad source`, `source not allowed here`, `bad ref`, `bad amount`, `unknown accolade key` or
    `no such user`. It is permanent: the client drops the entry. A `ref` that is not a string answers `ref: null`.
  - `deferred`, with `reason` `accolade not recorded yet`: an accolade entry whose accolade the account has not recorded
    (`user_accolades` count < 1). The client sends it again later. An accolade ref already paid answers `duplicate`, whatever
    the count reads now.
- **The entries** (`src/contract/payload.js`; Wobble Planet's client holds the same numbers):

  | source | ref | amount | sent by |
  |---|---|---|---|
  | `sp_run` | `run:` + 8-40 of `[A-Za-z0-9_-]` | an integer 1..5000 | a client |
  | `accolade` | `accolade:<key>`, a `user_accolades` column | 50, 100, 250, 500 or 1000 | a client or a game server |
  | `carry` | `carry` | an integer 0..100000 | a client |
  | `legacy_sync` | `legacy:` + 24 hex | the brain's own (the single-player sync, below) | nobody |
  | `purchase` | `purchase:<item id>` | minus the item's price (the brain's own: "The shop (RJ 601)") | nobody |

  A ref is at most 64 characters. `carry` brings an install's balance to an account that was not tracking it (a new account,
  or a signed-in install's first contact after updating). It credits `max(0, amount - (the balance at its place in the
  batch + spent))`, once per account, ever, where `spent` is what the account has spent in the shop (its `purchase:`
  rows' total negated, RJ 601; 0 for an account that never bought, so its carry is RJ 587's): a carry landing after a
  purchase -- an old install of an account that never carried, updating later -- would otherwise give the spend back.
  A carry of 0 is applied and its row written all the same. The client leads its batch with
  it and sends its shown balance less its pending entries.
- **`POST /internal/v1/payload/credit`** `{user_id, entries}`, on the internal listener: a game server credits a seated
  player's paid multiplayer firsts. `VALIDATION` for a bad `user_id` or entries; `VALIDATION` (403) for a player with no seat
  in the calling lobby, as `/match/accolades`. Only `accolade` entries: any other source is `rejected`, `source not allowed
  here`. A deleted account answers ok `{balance: 0, earned_alltime: 0, entries: [...]}` with every entry rejected, `no such
  user`; one with no `user_stats` row, `INTERNAL`. Otherwise the answer is the v1 route's.
- **One transaction per call** (`applyPayloadEntries`, `src/storage/payloadLedger.js`). It locks the `users` row (shared)
  and the `user_stats` row (for update) in the order account deletion takes them, so a delete racing a credit waits for it.
  Each entry is inserted (a duplicate key is `duplicate`), and `user_stats` is written once. **`_last_updated` is left as it
  was** (`_last_updated = _last_updated`): the column is `ON UPDATE current_timestamp()`, and a restamp would make the
  brain's row newer than a client's save and refuse that client's next single-player sync of its sp_ columns.
- **Everything else that writes the totals takes the same locks, in the same order.** Match results
  (`postMatchPlayerStatsUpdate`, one transaction per player) write every non-sp_ column back as an absolute value, so
  unlocked they would write over a credit or a legacy rise that landed between their read and their write (the ledger row
  stays, a resend answers `duplicate`, and the payload is lost), and put back the stamp they read over a single-player
  sync's. They leave `_last_updated` as it was. The legacy sync (below) locks the same way.
- **An older build's single-player sync.** Play 0.2.0 and earlier send `currency_amount` / `currency_earned_alltime` as
  absolute values. When the client's stamp wins (today's rule), each is written as `GREATEST(current, sent)`, never lower, so
  an absolute sync cannot erase a server credit. Any rise is one `legacy_sync` row in the same transaction: its `amount` is
  `currency_amount`'s rise, 0 when only the all-time total rose. The ledger build sends neither key. Everything else about the
  sync is unchanged. The branch can go once the alpha floor is past 0.2.0. **An account that has bought in the shop
  (RJ 601) takes no currency from it:** neither key is written and no row, the `sp_` keys are written and the row
  restamped as ever (a device holding a balance from before a purchase would otherwise give the spend back).
- **A wager must go through the ledger.** `/internal/v1/match/results`' `currencyDelta` (the unbuilt wager, always 0 today)
  still adds to `currency_amount` directly, outside it.
- **The log:** `[payload] user <id> (client|server): <n> applied, <n> duplicate, <n> rejected, <n> deferred; balance <n>`
  for each call that sends entries (an empty read has only its request line), and `[payload] user <id>: a legacy
  single-player sync raised the balance by <n> (<ref>)`, and for an account that has bought, `[payload] user <id>: a legacy
  single-player sync's currency was not taken: the account has bought in the shop (it sent <n>; the brain holds <m>)`.
- **To see an account's:** `SELECT ref, source, amount, balance_after, created_at FROM payload_ledger WHERE user_id = <id>
  ORDER BY id`. The account's delete and the guest cull take its rows (`USER_TABLES`, and the foreign key cascades); the dev
  scrub keeps them.

**Tests.** `test/payload_contract.test.js` (the entry rules, no database), `test/payload_http.test.js` (both routes' checks
in order and their answers, no database) and `test/payload.db.test.js`, with `RJ_TEST_DB`: 0009, each status, a batch
resent and sent three times at once, carry, the stamp, the legacy sync, the internal route, one transaction, every balance
against its rows, and the delete and the cascade; and the races, each held open at the moment that matters: a credit, and a
single-player sync, landing between match results' read and write; a credit inside a legacy sync; two devices' credits at
once; a delete after the account check; an account with no `user_stats` row. `test/account_delete.db.test.js`, `test/guests.db.test.js` and
`ops/db/test/scrub_snapshot.sh` hold ledger rows too.

### The shop (RJ 601)

Players spend payload on cosmetics. The contract is Wobble Planet's `specs/shop.md` (RJ 601), additive to spec section 4;
Kyler co-owns it. The brain holds what an account owns and has equipped; the client draws it.

- **The catalog** is `src/contract/shopCatalog.json`, shipped with the code (no remote config, no admin route):
  `{schema: 1, items: [{id, category, source, price, accolade_key?}]}`. `id` is `^[a-z][a-z0-9_]{2,39}$`, unique;
  `category` one of the eight slots (`ship_decor`, `ship_vfx`, `ship_sfx`, `card_frame`, `menu_star`, `menu_background`,
  `menu_planets`, `menu_dressing`); `source` `shop` (buy it any time) or `accolade` (earn `accolade_key` once to unlock
  it, then buy it); `price` an integer 1..100000; 1..500 items, in the order the shop lists them. `openCatalog()`
  (`src/contract/shop.js`, pure) never throws: an invalid file is a **closed** shop, every shop route `INTERNAL` after
  its auth check, the accolade answers' `unlocked_items` `[]`, and the rest of the brain unchanged. At boot it logs
  `[shop] catalog: <n> items (...)` or `[shop] the catalog is not valid: <problems>; the shop is closed`, then checks
  each `accolade_key` is a column of both accolade tables (`checkCatalogSources`): one that is not is named at error
  level and its item stays locked. **To change the catalog:** edit the file, `npm test`, deploy. Change a price freely
  (a client holding the old one gets `PRICE_CHANGED` and the new price); never reuse or rename an id (ownership is by id),
  and only add an accolade item once its migration's columns are live.
- **The tables** (`migrations/0013_rj601_shop.sql`): `user_item_unlocks` (an accolade item unlocked, and when; never
  revoked), `user_items` (owned: the price paid and its `purchase:` ledger row, a foreign key, so nothing is owned
  without the row that paid for it) and `user_loadout` (one item per slot, a foreign key to `user_items`, so nothing
  unowned is equipped).
- **`GET /v1/shop`** 🔒: `{items, slots, loadout, balance, earned_alltime}`, every catalog item in file order with its
  `state` (`owned` > `available` > `locked`), one read-only transaction after the unlock reconcile.
- **`POST /v1/shop/purchase`** 🔒 `{item_id, price}`: `price` is what the client showed. In one transaction under the
  ledger's locks (`users` shared, then `user_stats` for update, as every writer of the totals): owned already answers
  `status: owned` at any price and writes nothing (the retry of a lost answer); then `ITEM_LOCKED`
  `{accolade_key}`, `PRICE_CHANGED` `{price}`, `INSUFFICIENT_PAYLOAD` `{balance, price}`; else one `payload_ledger` row
  (`purchase:<id>`, minus the price), one `user_items` row and `currency_amount` lowered, `currency_earned_alltime` and
  `_last_updated` as they were. ok: `{item, status: purchased|owned, balance, earned_alltime}`. `VALIDATION` with
  `details.reason` `bad_request` (the body's shape) or `unknown_item` (404); 300 an hour per account
  (`RATE_LIMITED`). Same-account purchases queue on the `user_stats` lock: five buys of one item at once are one
  `purchased` and four `owned`. The transaction runs at `READ COMMITTED`, so its locking reads of absent rows take no
  gap locks and two accounts never deadlock each other.
- **`PUT /v1/me/loadout`** 🔒 `{slot, item_id}`, `""` clears: `{loadout}`; `VALIDATION` with `details.reason`
  `unknown_slot`, `bad_request`, `unknown_item`, `wrong_slot` or `not_owned`; 600 an hour per account. An equip that
  succeeds is also what the caller wears in their party's view (RJ 612, "Parties (RJ 604)": `loadout`), and wakes every
  member's held poll. Two equips of one account queue on its `users` row (`FOR UPDATE`), so the later answer always holds
  both.
- **`GET /v1/users/:id/loadout`** (public) and **`GET /internal/v1/users/:id/loadout`** (the lobby key): `{user_id,
  loadout}`, every slot a key, the item id or `""`. A loadout is validated as it is read: an item the catalog no longer
  holds, or holds in another category, reads `""`. The public read answers `VALIDATION` (404, `unknown_user`) for no
  such account; the internal one answers every slot `""` for one, so a game server never fails a match over a missing
  player. While the catalog is closed both answer `INTERNAL`, as every shop route. The party view's `loadout` (RJ 612) is
  the same object, read the same way (`partyLoadout`), and every slot `""` while the catalog is closed.
- **Unlock on first earn.** `reconcileUnlocks` writes a `user_item_unlocks` row for each accolade item whose key the
  account has earned (a count of at least 1, or a first-earned time) and has none yet. It runs after both accolade routes
  (`POST /v1/me/accolades/sync` and `/internal/v1/match/accolades`, whose answers gain `unlocked_items`: the ids newly
  unlocked by this call, in catalog order, `[]` when none or when the reconcile failed), at the shop read, and before a
  purchase of an accolade item. So an accolade recorded before the shop existed unlocks at the next read, and a later sync
  lowering a count revokes nothing. **A private lobby's accolades are ignored** at `/internal/v1/match/accolades`: ok
  with nothing written and `unlocked_items: []`, and a warn line.
- **Deletion and the scrub.** `USER_TABLES` deletes `user_loadout`, `user_items` and `user_item_unlocks` before
  `payload_ledger` (the account's delete and the guest cull; the foreign keys cascade anyway). The dev scrub keeps all
  three.
- **The log** (`stack_loop.sh` greps these): `[shop] user <id> bought <item> for <price>; balance <n>`, `[shop] user
  <id>: <item> already owned; balance <n>`, `[shop] user <id>: purchase of <item> refused <CODE> (<k>=<v>, ...)`,
  `[shop] user <id>: unlocked <item>, ... (<via>)`, `[shop] user <id> equipped <item> in <slot>`, `[shop] user <id>
  cleared <slot>`; at error level `[shop] user <id>: ownership of <item> restored from its ledger row <ref>` (a hand edit
  left the row without its item: ownership comes back, nothing is charged) and `[shop] user <id>: the unlock reconcile
  (<via>) failed: <message>`; at warn level `[match] lobby <id>: accolades from a private lobby ignored (user <id>)`.
- **To see an account's:** `SELECT item_id, price_paid, acquired_at FROM user_items WHERE user_id = <id>`, `SELECT
  item_id, unlocked_at FROM user_item_unlocks WHERE user_id = <id>`, `SELECT slot, item_id FROM user_loadout WHERE
  user_id = <id>`; its spending is its `purchase` rows in `payload_ledger`.

**Tests.** `test/shop_contract.test.js` (the catalog's rules, no database), `test/shop_http.test.js` (every route's
checks in order, the limits, the codes' details, the closed shop, `unlocked_items` and the private-lobby guard; stand-in
stores, no database) and `test/shop.db.test.js` with `RJ_TEST_DB`: 0013, the catalog's keys against the columns, each
purchase branch and what it writes, the races held open (one item bought five and twenty times at once, two items with
the balance for one, a purchase and a credit, a delete during a purchase and an equip, two equips of one account), the unlocks by every path, the
loadout, the read, and every balance against its ledger. `test/payload.db.test.js` holds the legacy sync's rule;
`test/account_delete.db.test.js`, `test/guests.db.test.js` and `ops/db/test/scrub_snapshot.sh` hold the three tables;
`test/shop.db.test.js` also holds a carry landing after purchases (nothing given back, in a batch measured at its
place, an account that never bought unchanged). End to end, Wobble Planet's `Tools/harness/stack_loop.sh` with `SHOP_ONLY=1` and `BRAIN_DIR=` at this checkout runs a
real client (`--autoshop`) and real game servers against this brain and a MariaDB: every route and refusal, the
unlocks by every path, the client's flush before a purchase, a lost answer, the legacy guard, deletion and the cull
(its docs/harness-stack-loop.md, "The shop").

## Matchmaking (RJ 466, spec M4)

A new environment matches players through `POST /v1/match/join` and `/v1/queue/:ticket`, hands each a **join
token** (spec 4.8, signed with `JOIN_KEY`, 60 s, one seat in one lobby), and runs **one server binary per wire
protocol**. Game servers talk back on the **internal API**, `127.0.0.1:INTERNAL_PORT/internal/v1/*` (spec 4.11),
authenticated by their **lobby key**, hex `HMAC-SHA256(LOBBY_MASTER_KEY, lobby_id)`.

**The servers directory.** Wobble Planet's `deploy_server.sh --env dev|alpha` writes it; the brain only reads it,
again on every join, so a deploy needs no brain restart:

```
<SERVERS_DIR>/                                   /opt/rj/dev/servers, /opt/rj/alpha/servers
  manifest.json
  wire-<N>-<fp>/server.x86_64                    one directory per (wire VERSION, FINGERPRINT); executable
```

```json
{ "servers": [
  { "wire": 17, "fp": "9f2c4e1a0b7d3c55", "path": "wire-17-9f2c4e1a0b7d3c55/server.x86_64",
    "sha": "<the Wobble Planet commit>", "deployed_at": "2026-10-08T18:00:00Z", "status": "active" } ] }
```

- `wire` is a positive integer, `fp` 16 lower-case hex characters, `status` `active` or `retired`. `path` is
  relative to `SERVERS_DIR` (an absolute path must lie inside it). `sha` and `deployed_at` are for people.
- An entry the brain cannot use is skipped and logged (`[manifest]`); the others still serve. A missing or
  unparseable manifest is "nothing deployed": every join answers `SERVER_BEHIND`.
- Upload a binary as `server.x86_64.new` and `mv` it into place (running lobbies keep the old inode); write the
  manifest to a temporary file in `SERVERS_DIR` and `mv` it over `manifest.json`.
- `--retire N` sets `status: retired` on every entry of wire N; `--withdraw N` removes them (the binaries stay).

**Routing** a client on `(X-RJ-Wire, X-RJ-Wire-Fp)`: below `gates.min_wire`, or any entry of that wire `retired` ->
`UPDATE_REQUIRED` (scope multiplayer); an `active` entry for exactly that pair -> play, in lobbies of that pair only;
anything else -> `SERVER_BEHIND`. A friend's lobby that runs another pair -> `LOBBY_WRONG_VERSION`.

**Lobby codes are retired (RJ 605).** A private lobby is reached by `join_user`: a friend, or an invite link. It keeps a
four-letter code as an internal key (`--private_code=`, the heartbeat's `private_code`, and the join reply's, since the
contract removes no field); nothing finds a lobby by it and no client shows it. A build old enough to still send
`join_private` is told `UPDATE_REQUIRED`, "Lobby codes are gone. Update Rift Jumpers to join your friends.", with its
Update button; every other mode answers it as before.

**A lobby** is spawned on the first port of `GAME_PORTS` that no lobby holds and that passes a UDP bind test, as
`<binary> --port=<p> --lobby_id=<id> --net_env=<ENV> --brain_url=http://127.0.0.1:<INTERNAL_PORT> [--private_code=<c>]`,
with `RJ_JOIN_KEY` and `RJ_LOBBY_KEY` in its environment (never argv), its working directory the binary's, and nothing
else of the brain's environment but `PATH HOME USER LANG LC_ALL TMPDIR`. Its states come from its heartbeats
(`BOOTING`, `PREGAME`, `INGAME`, `POSTGAME`). `PREGAME` takes players; `INGAME` and `POSTGAME` take spectators, but only
from a server that says it admits them ("Spectating" below); `BOOTING` takes nobody. Capacity is seated humans (players
and spectators) + reservations + bots < 4. A join token's seat is reserved for 60 s; `player-joined` seats it,
`player-left` frees it. A lobby with no heartbeat for 45 s is stopped; an empty one ends after `POSTGAME`, or after
120 s empty in `PREGAME` or `INGAME`. A lobby whose server process exits ends at once (the brain hears it while it is
the process's parent).
When a lobby ends, its server is found by its command line (never by a pid alone) and sent SIGTERM, whether or not
this brain is its parent (an adopted lobby's is not), and logged as `[match] lobby <id>: SIGTERM to its server`; one
still there 5 s later gets SIGKILL (`[host] ... outlived SIGTERM`). A lobby the brain ends while its server should be
running, with no process found, logs `no server process found to stop` (RJ 482). To check the box for servers, anchor
the pattern, `pgrep -af '^/opt/rj/<env>/servers/'`: unanchored, `ssh <host> "pgrep -f <pattern> ..."` also matches the
remote shell running it, whose own command line holds the pattern.

**A crashing server** (2026-10-09: wire 2 SIGSEGV'd at boot before printing a line, and the brain respawned it every
45 s, each crash dumping a ~21 MB core on the shared box) is held three ways:

- **No core dumps.** A server is spawned as `/bin/sh -c 'ulimit -c 0 && exec "$0" "$@"' <binary> <args>`: soft and
  hard `RLIMIT_CORE` 0, then the shell execs the binary, so the pid and the command line are the server's own. Node has
  no rlimit option for `spawn()`. With systemd-coredump as the kernel's `core_pattern`, a crash is still logged to the
  journal, but no core is stored ("Resource limits disable core dumping").
- **Its output is kept**, in `SERVER_LOGS_DIR/lobby-<id>.log` (stdout and stderr, appended). A new environment
  defaults to `/opt/rj/<ENV>/logs/servers` (`provision.sh` makes it; the brain makes it too, or warns and discards);
  `SERVER_LOGS_DIR=off` discards, as the legacy brain does. Once a minute the sweep caps them: a log past 5 MB is copied
  to `lobby-<id>.log.1` and truncated in place (the server writes with `O_APPEND`, so its next line lands at the new
  start), and every lobby log older than 7 days, or beyond the newest 200 lobbies, is deleted.
- **The crash-loop breaker.** Three lobbies of one `(wire, fp)` in a row that die before their first heartbeat (an exit
  the brain sees, or 45 s without one) stop that protocol spawning for 10 minutes: its `quickplay` and
  `create_private` answer `SERVER_BEHIND`, a player already waiting for it is told the same, and the brain logs
  `[match] CRASH LOOP: wire <N> fp <fp> ...` at error. Each early death is logged with how it died. After the
  cool-down one spawn is tried; one more early death blocks it again at once. Any heartbeat from a server of that
  protocol clears the count. Read `lobby-<id>.log`, then fix the binary (`deploy_server.sh --replace`) or withdraw it.

**Spectating (RJ 539).** A game server that can take a player mid-match as a spectator (no ship; they watch, and get
one at the next `PREGAME`) says so in every heartbeat with the additive `admits_spectators: true`. An older server never
sends the field, and refuses a mid-match handshake (`MATCH_IN_PROGRESS`), so it never gets a mid-match join token.

- **Seatable:** a lobby in `PREGAME`, or in `INGAME` or `POSTGAME` while its latest verified heartbeat says
  `admits_spectators: true` (an adopted lobby's too, from its first heartbeat). Never `BOOTING`. Absent means false; a
  value that is not a boolean is `VALIDATION`, as any bad heartbeat field is. The brain logs
  `[match] lobby <id> admits spectators` when a lobby starts saying it (and `no longer admits` if it stops).
- **`join_user`, followers and the lobby wait** take a seat in a seatable lobby with room, as they do in
  `PREGAME` (a direct join while nobody waits ahead and not in a restart's first 30 s). An invite is never told
  `LOBBY_FULL`: a full lobby, running or not, is waited on, and a seat that opens there (mid-match too) goes to the next
  in line. A heartbeat or `player-left` from any seatable lobby drains the queue (the sweep does every second anyway). A
  lobby that does not admit spectators is waited on until its next `PREGAME`, exactly as before.
- **Quickplay** takes the fullest public `PREGAME` lobby with room for the player and their followers; else the fullest
  seatable `POSTGAME` one (it plays sooner); else the fullest seatable `INGAME` one; else it queues and spawns, counting
  only the players none of them has room for. The queue's quickplay tickets take the same order. A running lobby where
  no human holds a seat is passed by (the sweep is about to end it).
- **A spectator holds its seat as a player does:** its token reserves it, `player-joined` seats it, the heartbeat's
  `players` lists it (so it is kept). It has no ship, so the server reports no results for it until it plays. Nothing
  else in the heartbeat changes.

**The lobby-wait queue** is the `lobby` kind of spec 4.2's `queued`: FIFO, `poll_after_ms` 3000 ± 20% (1000 ± 20%
while the lobby boots or the brain is adopting), `expires_in_sec` 60 (each poll renews it), capped at
`server.lobby_queue_max` (beyond it, `NO_CAPACITY`; a player waiting on a lobby that is booting is not counted).
`create_private` always answers `queued` while its lobby boots; the poll that finds it ready answers as the join's ok.

**A brain restart** loses nothing that matters: pm2 runs it with `treekill: false`, so its game servers keep running.
For 30 s it spawns nothing and every join answers `queued`; meanwhile each lobby's next heartbeat (every 15 s) verifies
under its derived key and the brain adopts it, seats included. After 30 s it stops any of its own servers that never
heartbeated: a process carrying `--lobby_id=` that runs a binary under `SERVERS_DIR` or names this brain's
`--brain_url`. Nothing else on the box is ever signalled.

**The internal API's answers** are the 4.2 envelope. A missing or wrong lobby key is `AUTH_REQUIRED` (401).
`heartbeat`, `player-joined` and `player-left` answer `{}`; `player-joined` for a seat that is not that player's is
`VALIDATION` (409), and any call but a heartbeat from a lobby the brain does not know is `LOBBY_NOT_FOUND` (send a
heartbeat). `match/results` takes today's array, each entry optionally naming the match's mode (RJ 585, below), and answers
`{players, ignored_user_ids}`: `players` is today's `data` (each player's new all-time stats), for the players who took a
seat in this lobby; the rest are ignored, and so is everything a private lobby sends.
`match/accolades` answers `{user_accolades, ignored_keys}`, or `VALIDATION` (403) for a player with no seat.
`payload/credit` (RJ 587) answers `{balance, earned_alltime, entries}`, likewise only for a seated player, and takes only
`accolade` entries ("The payload ledger (RJ 587)").

**Wins per game mode (RJ 585).** Each `match/results` entry may name the match's game mode: `{user_id, stats, mode}`,
`mode` one of `stock`, `domination`, `time` (`src/contract/matchModes.js`; Wobble Planet's `GameConfig.modeKey()`, the
Mode enum's own words lower-cased, never an on-screen label). A WIN (`matchOutcome` 1, the same test that adds to
`mp_num_matches_won_alltime`; a tie for 1st is a draw) adds one to that mode's column in the same write: `mp_num_stock_matches_won_alltime`,
`mp_num_domination_matches_won_alltime`, `mp_num_time_matches_won_alltime` (`migrations/0010`). The answer's `players`
carry the new counts, so the match that reaches a lifetime accolade's number can award it (Wobble Planet's Gloves Off and
Wolves at Bay read them, as Ace reads `mp_num_kills_alltime`).

- **No mode** (a game server before RJ 585: wire 13 and older) is today's report, taken as it always was: the win counts
  toward `mp_num_matches_won_alltime` and toward no mode. So is a `mode` that is not one of the three keys exactly (another
  case, another type, a mode this brain does not know yet): never an error, so a match's stats are never lost over it.
- **The log:** `[match] lobby <id>: results for <n> seated player(s), mode <stock|domination|time|none named>`, a value
  the brain does not count shown as `"<value>" (not a mode the brain counts)`.
- **A private lobby's results are ignored** (RJ 498: a private match is an exhibition and earns no stats). Its game server
  never reports one; should it, the brain answers ok `{players: [], ignored_user_ids: [...every entry's id]}`, writes
  nothing and logs `[match] lobby <id>: results from a private lobby ignored (<n> entries)`. A lobby is private when it was
  spawned for `create_private`, or adopted from a heartbeat naming its `private_code`.
- **A new mode** needs a key here, a column (a new migration) and the same key in Wobble Planet; until then its wins count
  toward no mode. There is no backfill: the brain never kept a match's mode, so every count began at 0 when 0010 ran.
- **Guests** count as any account (RJ 493); bots are never reported (they have no account).
- **Bookkeeping, not a leaderboard** (Alex): the three columns are in the stats row (`GET /v1/users/:id/stats`) and the
  results' answer, but `GET /v1/stats/columns` leaves them out and `GET /v1/leaderboards/<column>` refuses them
  (`VALIDATION`), so the client's leaderboard never offers them (`src/routes/v1/users.js`, `ACCOLADE_ONLY`).

**Invite links** add a fourth mode, `join_user`, and a second ticket kind, `follow`: see "Invite links (RJ 458)".

**Tests.** `test/manifest.test.js`, `test/match_registry.test.js`, `test/match_http.test.js`
(`/v1/match/join`'s outcomes; `join_user`'s are in `test/invites_http.test.js` and `test/friends_http.test.js`),
`test/spectate_registry.test.js` (RJ 539: the `admits_spectators` gate, mid-match seats for
each kind of join, quickplay's order), `test/internal_http.test.js` (the lobby key, adoption after a restart, the seat
checks, RJ 585's mode reaching storage and a private lobby's results ignored)
`test/match_host.test.js` (a real spawn and UDP test), `test/crash_loop.test.js` (the breaker) and
`test/server_crash_guards.test.js` (a real spawn's core limit, its exit and its log; the log cap) need no database; `test/internal.db.test.js` writes match
results against one, and `test/rj585_mode_wins.db.test.js` the per-mode wins: 0010, a STOCK, DOMINATION and TIME win, a
loss, a draw, no mode, an unknown mode, the answer of the match that reaches ten, a private lobby's report. The pure
rules are in `test/stats.test.js`.


## Admission queue (RJ 468, spec M6)

A token bucket in front of sign-in, **off by default**. Every value is `server.admission` in the environment's config
document, read live: a publish switches it on or off, or retunes it, within the brain's 30 s config poll, with no
restart.

- **Who queues.** With `enabled: true`, when the bucket is empty **or** anyone is already waiting, `POST /v1/session`
  and `POST /v1/accounts` answer `queued` (202, kind `admission`) instead of signing in, unless the request is a
  **refresh** (`{credential, session}` whose session is genuine, issued to that credential's user, and younger than
  `session_refresh_grace_sec`) or carries a valid `grant`. Input checks and rate limits come first; the database comes
  after, so a queued request costs no bcrypt and no query.
- **The bucket** holds `burst` tokens and refills at `rate_per_min`. A sweep every second grants waiting tickets FIFO,
  one token each. While anyone waits, tokens are not capped at `burst` until the sweep has spent them.
- **A ticket** (`q_...`) is bound to `X-RJ-Install`, one per install (asking again returns the same place). `expires_in_sec`
  is `ticket_ttl_sec`, renewed by every poll; a ticket unpolled that long is dropped. `poll_after_ms` is
  `clamp(eta_ms / 10, 2000, 30000) x [0.8, 1.2]`, per response. Position and eta never rise for a ticket.
- **The grant.** `GET /v1/queue/:ticket` on a granted ticket answers `{grant}`: a token (`typ: "g"`, signed with
  `SESSION_KEY`, spec 4.8) naming the ticket and the install, valid `grant_ttl_sec`. Sent back as `grant` on
  `/v1/session` or `/v1/accounts` from the same install, it admits the request; it stays valid to its `exp` for that
  install (a mistyped password does not cost the place), and so does its ticket: polled again, a granted ticket answers
  the same `{grant}` until it is redeemed and, once redeemed, until the grant's `exp`, when it is dropped (never
  re-queued). The client polls a granted ticket until a session is issued, so this is what keeps a redemption the
  database refused, or whose answer was lost, from costing the grant. From another install, or forged, or of another
  env: `QUEUE_TICKET_INVALID`. Expired: the request is queued again at its ticket's place. An unredeemed grant lapses
  and its ticket re-queues at the front; one its ticket never collected (not polled since the grant) hands its token
  back.
- **Abandoned tickets are passed over, not dropped (RJ 481).** A waiting ticket that misses its poll -- not polled within
  the `poll_after_ms` it was last told plus 15 s -- is *idle*: the sweep grants past it, it spends no token, and it is not
  counted in anyone's `position`; and a newcomer finding only idle tickets waiting is admitted on a free token. It keeps
  its place in the line, and its next poll makes it live again, ahead of everyone who was behind it. A killed client
  (drill 6, 2026-10-09) therefore costs the line nothing: before, each dead ticket was granted at the head, lapsed back
  to the front every `grant_ttl_sec` and held the line for its whole `ticket_ttl_sec`. Missing a poll is exactly what a
  dead client and a backgrounded one have in common, so neither is dropped for it; the difference is that the
  backgrounded one comes back, and when it does (5 minutes later, or after a kill and relaunch that resumes the saved
  ticket) it is first among everyone still waiting and is granted at the next token. What it gives up is only the tokens
  that came round while it was away, which went to the live tickets behind it. A granted ticket the client is
  collecting is polled every `queue_poll_default_ms`, so a mistyped password keeps the grant exactly as before; a
  ticket nobody polls for `ticket_ttl_sec` is still dropped.
- **Off** (`enabled: false`) admits everyone at once; every waiting ticket is granted at its next poll or within a
  second, and the bucket is held full for the next time it is switched on.
- `/v1/queue/:ticket` serves both kinds: the admission queue is asked first, then the match registry's lobby wait.
  An unknown, expired or foreign ticket is `QUEUE_TICKET_INVALID` (404). `DELETE` leaves the line.
- In memory, single host: a brain restart empties the line (players re-queue at their next sign-in; a grant already
  issued still verifies). The brain logs `[admission] on` / `off` as the switch flips; never a ticket's grant.

**Tests.** `test/admission.test.js` (the queue itself over an injected clock; no fetch, so it also runs on Node 16),
`test/admission_http.test.js` (the routes, no database) and `test/admission.db.test.js` (a grant redeemed for a
session, against a database built from `migrations/`, with `RJ_TEST_DB`).

## Player data outside production (RJ 469, spec M7; every table, RJ 511)

**The rule.** Real player data lives only in production's database: `rift_brain_alpha` since the cutover
(2026-10-11), the legacy `rift_brain` before it. Any copy of it anywhere else -- `rift_brain_dev`, a laptop, a test
fixture -- is scrubbed before anyone uses it, with `ops/db/scrub_snapshot.sh`. Alpha and production are never
scrubbed in place: the script refuses any target whose name contains `alpha` or `prod`, and `rift_brain` itself.

```
bash ops/db/scrub_snapshot.sh dev rift_brain_dev                  # PLAN: read-only, says what it would change
bash ops/db/scrub_snapshot.sh dev rift_brain_dev --apply          # scrub dev in place
bash ops/db/scrub_snapshot.sh legacy rj_snapshot_x --apply        # copy rift_brain into a new database, then scrub it
... --box                                                         # from the Mac: the same, run on the box over SSH
```

A scrub, in one transaction, table by table:

- **`users`:** `email = user<id>@example.invalid`, `username = user<id>`, every `password` the one fixed bcrypt hash
  of `riftjumpers-dev` (printed at the end; every account then signs in with it, by either name), and
  `access_token` cleared where it still exists.
- **`user_credentials`:** every row deleted, each device's install id with it. Every device signed in must sign in
  again; a guest never signs in with a password, so a scrub leaves it no way back in, and the guest cull removes it.
- **`invites`:** every row deleted (RJ 458): each is a live link anyone holding it can use to follow that account.
- **`friendships` and `user_blocks`:** every row deleted (RJ 496): a social graph re-identifies the accounts in it,
  and who muted or blocked whom is the most personal thing a player leaves.
- **`feedback`:** every row deleted. A row holds its sender's username and install id, text a player typed (which
  can hold anything), and the device's details; dev needs no other environment's feedback, and with no rows the
  forwarder can never send a copied one to the sheet. In place, the scrub deletes dev's own feedback too: rows
  `sent` are on the sheet already, it warns of any still `pending`, and it refuses while any is `anon_pending` (the
  sheet names a deleted account until the forwarder rewrites that row).
- **Kept as they are:** `user_stats`, `user_accolades`, `user_accolades_time_earned`, `user_player_card`,
  `payload_ledger` (RJ 587), `user_item_unlocks`, `user_items`, `user_loadout` (RJ 601) and `schema_migrations` hold
  numbers, times, an accolade key, the ledger's game-made entry ids and sources, the shop's item ids and slots, and the
  migrations' names, keyed by the `user_id` the `users` step has made anonymous. Emptying the
  ledger would leave dev's balances no longer its sum and let an account's carry pay twice.

**Nothing new slips through.** The script names every table in its "Every table" block. Before it copies or changes
anything, PLAN included, it fails on a table it does not name, a `users` column it does not name, or a string column
in a kept table other than the ones it names; a new number column (the next accolade) passes. `npm test`
(`test/scrub_tables.test.js`) fails on a migration's new table or `users` column the script does not name. A copy
the script made is dropped, its dump with it, if anything after the copy fails. A scrub is safe to re-run, and a
scrubbed database scrubs to itself.

A fresh copy into dev (`provision_box.sh --env dev --recopy-db`; it copies `rift_brain`, so it needs the retired
legacy database restored first) brings real data back: scrub straight after it. The scrubbed password is public on
purpose (this repository is public), so a scrubbed database holds no account worth protecting.
`infra/test/provision_db.sh` tests the script in Docker with the box's provisioning, the refusals included;
`ops/db/test/scrub_snapshot.sh` tests every table: a player's details in every string column before a scrub and
none after, in place and in a copy, and the guard.

## Release drills (RJ 470, spec M8)

Every alpha release runs the drill checklist against dev first: Wobble Planet's `docs/release-drills.md` holds the
table, the exact commands, what to watch on the phone, and the dated results. Drills 1, 2, 5 and 7 are scripts here, each
PLAN (read-only probes, nothing published, no sign-in) by default and `--run` to do it, each printing
`DRILL<n> PASS` / `DRILL<n> FAIL` lines and a `DRILL<n> RESULT:`:

```
bash ops/drills/drill1_version_floor.sh --build <N> --user user<id> --run [--pause]   floors above the build, then put back
bash ops/drills/drill2_server_behind.sh --user user<id> --run                         a newer wire: SERVER_BEHIND
bash ops/drills/drill7_env_isolation.sh --user user<id> --run                         dev's token and credential at alpha
bash ops/drills/drill5_stampede.sh --run                                              500 clients; brain-dev stopped 30 s
bash ops/drills/test/drills_local.sh                                                  1, 2 and 7 against local brains (Docker)
bash ops/drills/test/drill5_local.sh                                                  5 against a local brain (Docker)
```

**Capacity (RJ 484)** is not a release drill but lives beside them: `ops/drills/measure_capacity.sh` measures the box's
memory, CPU and CPU credits idle and with 1, 2 and 3 bots' matches at once (dev's server, `--open_mode --bots=3`), and the
brains' own figures. PLAN (the default) only reads; `--run` uploads `ops/drills/capacity_agent.sh`, which runs detached on
the box, samples `/proc` every 5 s and stops every server it started on any exit; it never runs more than 3 matches, uses
only ports 8100-8104, and kills everything if MemAvailable drops under 150 MB. `capacity_report.py` turns the samples and
CloudWatch's `CPUCreditBalance` into the tables for Wobble Planet's `docs/backend-ops.md`, "Capacity".

```
bash ops/drills/measure_capacity.sh                          PLAN: read-only; what --run would do
bash ops/drills/measure_capacity.sh --run --session 45       stages (~14 min), then 45 min of 2 matches back to back
bash ops/drills/measure_capacity.sh --report <run dir>       re-render, CloudWatch fetched again (it lags ~10 min)
bash ops/drills/test/measure_capacity_local.sh <server.x86_64>   against a stand-in box (Docker amazonlinux:2023)
```

**Drill 5 (RJ 471, spec M9)** runs Wobble Planet's swarm (`--net_swarm=N`: N real HTTP clients in one headless Godot,
from the checkout beside this one) against dev. `ops/drills/swarm_accounts.sql` makes its accounts, `swarm0001` ..
`swarm1000` with the dev password, and refuses any database whose name does not end in `_dev` (load it with
`sudo mysql rift_brain_dev` on the box). `drill5_stampede.sh --run` raises dev's `server.rate_limits.login_per_min_ip`
for the drill, runs the swarm, stops and starts `rift-brain-dev` over SSH, reports, and puts the limit back, with an EXIT
trap that starts the brain and republishes on any failure. `ops/drills/swarm_report.py <requests.csv>...` turns the
swarm's request log into a 1 s histogram and the verdict: no 1 s reconnect bucket above 2x the mean of the first full
steady window. `drill5_local.sh` runs it all against a local dev brain, the outage included.

Drill 1 republishes the dev document it started from on any exit (an EXIT trap), unless someone else published dev
meanwhile. A drill that signs in keeps the one credential it was issued in `~/.config/rift-jumpers/` and restores from
it afterwards, so drills never pile credentials up in the dev database. `drills_local.sh` stands up MariaDB, a dev and
an alpha brain and a local HTTPS config server, runs every drill in both modes, stops drill 1 on purpose after its
first publish to see it restore, and shows drills 2 and 7 failing on a broken setup.

The cutover runbook is infra/README.md, "The cutover, in order".

## Player feedback (RJ 488, RJ 489)

`POST /v1/feedback` takes a player's note, signed in or not (Wobble Planet `specs/player-feedback.md` is the plan; the
contract is Wobble Planet `docs/backend-api.md`, "Player feedback"). The `feedback` table (`migrations/0003_feedback.sql`, utf8mb4) is the source of truth; the
forwarder copies it to the Player Feedback sheet through an Apps Script web app. Setup, the box's `.env` and redeploys:
`ops/feedback/README.md`.

- **Who:** a valid bearer -> its user and their username at receipt; no bearer -> anonymous (`X-RJ-Install` kept only
  when it is a UUID); a bad or expired bearer -> `AUTH_REQUIRED` / `AUTH_EXPIRED`.
- **Refused only when malformed** (`VALIDATION`: the id is not a UUID, the message is not a non-blank string). The rest
  is repaired: the message cut to 2000 code points, unknown tags dropped, `written_at` cut to 40, a context over 4 KB
  kept as `{"truncated": true}` plus the top-level keys that fit. A repeat id answers ok and changes nothing.
- **Limits:** `server.rate_limits.feedback_per_min_ip` and `feedback_per_day_ip`. The brain never reads `flags.feedback`.
- **No IP address is stored** (RJ 504, Alex 2026-10-20): the sender's address keys the two limits, in memory only.
  0006 dropped the column 0003 made. What a row does hold about its sender: the user and username when signed in, the
  install id, build and platform, and the client's context (device model, OS, locale, screen size, the run or match).
- **Account deletion** (RJ 473) calls `storage.anonymizeFeedbackForUser(userId)`: the feedback stays, nothing names the
  player, and the sheet's Player cell becomes `deleted account`.

## Account deletion (RJ 473)

`DELETE /v1/me` 🔒 `{password}` deletes the signed-in player's account for good (App Store guideline 5.1.1(v)). The
contract is Wobble Planet `docs/backend-accounts.md`, "Account deletion (RJ 473)".

- **Refusals, in order:** the session (`AUTH_REQUIRED` / `AUTH_EXPIRED`); `RATE_LIMITED`
  (`server.rate_limits.login_per_min_account`, per account, in a bucket apart from logins); `AUTH_INVALID` when the
  account is already gone; then, for an account with a login, `VALIDATION` "Enter your password." (missing, not a
  string, over 1024) and `AUTH_INVALID` "That password isn't right.". A guest (RJ 493) needs no password: one sent is
  ignored. It is not a multiplayer route (the multiplayer floor and maintenance never block it) and has no admission.
  ok: `{}`.
- **One transaction** (`deleteUser(uid, {db})`, `src/storage/users.js`; it runs outside a request too) deletes the
  user's rows in `user_blocks` and `friendships` (RJ 496: either side of a pair, by each user column),
  `user_loadout`, `user_items` and `user_item_unlocks` (RJ 601), `payload_ledger` (RJ 587), `invites`, `user_credentials`
  (every device), `user_player_card`,
  `user_accolades_time_earned`, `user_accolades`, `user_stats` (the leaderboard entries with it) and `users`, and anonymises the account's feedback, which is kept
  (`anonymizeFeedbackForUser`; the sheet's Player cell follows). Then the social hub drops the account's in-app
  invites and wakes its friends' polls, and the match registry drops the uid's reserved seats and waiting tickets; a
  player seated in a running match plays on. The username and email are free again.
- **The log** gets one line, `[account] user <id> deleted`: never the name, the email or the password.
- **Nothing brings it back.** A session is stateless and lives up to an hour after the delete:
  `/v1/me/sp-stats/sync`, `/v1/me/accolades/sync`, `/v1/me/payload/credit` and `PUT /v1/me/player-card` check the
  account first and answer `AUTH_INVALID`, writing nothing, as `/v1/match/join` does, and so do the shop's signed-in
  routes (RJ 601: `GET /v1/shop`, `POST /v1/shop/purchase` past its body checks, `PUT /v1/me/loadout`); its public
  `GET /v1/users/<id>/loadout` answers `VALIDATION` (404, `unknown_user`), as below. The internal API ignores a deleted
  uid: `/match/results` lists it in `ignored_user_ids`; `/match/accolades` answers ok with `user_accolades: {}`, every
  key in `ignored_keys` and `unlocked_items: []`; `/payload/credit` answers ok with balance 0 and every entry rejected, `no such user`. Every credential restore is `AUTH_INVALID` (scope `account`), so the other devices sign out.
  `GET /v1/users/<id>/...` answers as for an id that never existed, and the leaderboards drop it. Feedback sent with
  the old session is stored as anonymous.
- **To see that it happened:** `SELECT COUNT(*) FROM users WHERE user_id = <id>` is 0, and the account's feedback rows
  have `user_id` NULL and `anonymized_at` set (`sheet_state` `anon_pending` for a row the sheet already held).

**Tests.** `test/account_delete_http.test.js` (the route's checks in order and the /me refusals, no database) and
`test/account_delete.db.test.js` (the delete and each path above, against a database built from `migrations/`, with
`RJ_TEST_DB`); `test/internal_http.test.js` and `test/match_registry.test.js` hold the internal API's and the
registry's side.

## Guest accounts (RJ 493)

A player with no login plays online as a guest: a real account (`users` row, uid > 0, stats, accolades, a credential)
with `is_guest = 1`, a generated name and no email or password (`migrations/0004_guests.sql`). Matchmaking, join
tokens, the internal API and match results treat it like any account. The contract is Wobble Planet
`docs/backend-accounts.md`, "Guest play (RJ 493)".

- **Creation:** `POST /v1/accounts {guest: true}` (optional `grant`; `username`, `email` and `password` are ignored).
  In order: `VALIDATION` "Guest play is off right now. Log in or create an account." when `flags.guest_play` is false
  (the brain's own kill switch, read live from remote config); `RATE_LIMITED` by `accounts-ip`
  (`login_per_min_ip`); admission as for any sign-in (`queued` / `grant`); `RATE_LIMITED` by
  `server.rate_limits.guest_per_day_ip` (default 20, a fixed 24-hour window per IP in memory, counted only once
  admission lets the request through). The name is `Pilot-NNNN` (four random digits; six after three collisions on
  the UNIQUE key). ok: `{user: {id, username, guest: true}, session: {token, expires_in}, credential}`.
- **`user.guest`** is in every `user` `/v1/session` and `/v1/accounts` return. A password login never matches a guest
  (`AUTH_INVALID`, whatever is typed); a restore of a guest's credential answers `guest: true`.
- **Reserved names:** a new real username (account creation and upgrade) matching `/^pilot-?\d+$/i` is `VALIDATION`
  "That username is reserved.", checked after the bad words and before "already taken".
- **Upgrade:** `POST /v1/me/upgrade` 🔒 `{username, email, password}` gives a guest a login on the same row: same id,
  credentials, session and stats. Account creation's limits and rules (`checkNewUser`, its messages, the field
  maxima, the reserved names); no admission. `AUTH_INVALID` when the account is gone; `VALIDATION` "This account
  already has a login." for a non-guest. ok: `{user: {id, username, guest: false}}`.
- **Leaderboards** leave guests out: not in `list`, not counted in anyone's `rank`, and `&user_id=<a guest>` answers
  `user: null`. A guest's own `GET /v1/users/<id>/...` reads as any account's. An upgraded guest is on them at once.
- **Delete:** `DELETE /v1/me` needs no password from a guest ("Account deletion" above).
- **The cull** (`src/guests/cull.js`): every hour (the first run 5 minutes after boot), guests idle for
  `server.guest_cull_days` (1..365, default 7; read live) are deleted through the account deletion, at most 500 a
  sweep. Idle: `users.last_login`, `users.created_date` and every credential's `last_used_at` (a restore, and so every
  hourly session refresh, touches it) all older than that, by the database's clock. A guest holding a seat or ticket in
  the match registry is passed by, and the delete checks again under the row lock, so a guest who upgraded or came back
  meanwhile stays. One line per sweep that culled anything: `[guests] culled <n> idle guest(s)`.
  `GUEST_CULL_FIRST_SEC` (default 300) and `GUEST_CULL_EVERY_SEC` (default 3600) in `.env` move the timer; a local
  stack testing the cull sets them to a few seconds, backdates a guest, and waits for the line:

```
UPDATE users SET last_login = NOW() - INTERVAL 8 DAY, created_date = NOW() - INTERVAL 8 DAY WHERE user_id = <id>;
UPDATE user_credentials SET last_used_at = NOW() - INTERVAL 8 DAY WHERE user_id = <id>;
```

- **Remote config, schema 1, additive:** `flags.guest_play` (default true), `server.guest_cull_days`,
  `server.rate_limits.guest_per_day_ip`; both sources in `config/` carry them.

**Tests.** `test/guest_http.test.js` (creation's checks in order and the upgrade's refusals, no database),
`test/guest_cull.test.js` (the sweep and its timers), `test/guest_config.test.js` (both config readers, the sources,
the two `.env` settings), `test/guests.db.test.js` (everything above against a database built from `migrations/`), and
`test/migrate.db.test.js` (0004 on a populated table, and over a baselined copy).

## Invite links (RJ 458)

A player shares a link that means "join me, wherever I am", live for 24 hours and good for any number of friends. The
contract is Wobble Planet `specs/invite-links.md`, section 2 (additive to spec section 4; Kyler signs it off in review).

- **Mint:** `POST /v1/me/invites` 🔒 `{}`, ok `{invite: {id, url, expires_in}}`. Every call is a new row in `invites`
  (`migrations/0007_invites.sql`): 10 characters of `23456789abcdefghjkmnpqrstuvwxyz` from `crypto.randomInt`, live
  86400 s. `url` is `JOIN_URL_BASE/<id>`; the client never builds one. Refusals, in order: the session;
  `VALIDATION` "Invite links are off right now." while `flags.invites` is false; `RATE_LIMITED`
  30 an hour per account (`invite-mint-uid`); `AUTH_INVALID` for a gone account. Guests may mint. Not a multiplayer
  route.
- **Lookup:** `GET /v1/invites/:id`, public: mounted ahead of the client-header gates, so a browser calls it with no
  `X-RJ-*` headers. ok `{valid: true, inviter: {username}, expires_in}` or `{valid: false}` (unknown, expired,
  malformed, inviter deleted: all alike). `RATE_LIMITED` 60 a minute per IP (`invite-lookup-ip`). CORS allows only
  `JOIN_PAGE_ORIGINS`, for GET and its preflight; `Cache-Control: no-store`. It answers while `flags.invites` is false.
  The id never reaches a log line: the request's `[v1]` line shows `/v1/invites/:id`.
- **Join:** `POST /v1/match/join {mode: "join_user", invite}` 🔒🎮 (the multiplayer gates apply). In order:
  `VALIDATION` (flag off, no `invite` string); `AUTH_INVALID`; `INVITE_INVALID` (unknown, expired, malformed);
  `VALIDATION` "That's your own invite."; then where the inviter is. A seat in a lobby of another `(wire, fp)`:
  `LOBBY_WRONG_VERSION`. A seat in a seatable lobby of the caller's (`PREGAME`, or mid-match on a server that admits
  spectators: "Spectating (RJ 539)" under Matchmaking) with room: ok. Not seatable, or full: `queued`,
  kind `lobby` (which waits through a full `PREGAME` too). No seat: `queued`, kind **`follow`**, message
  `Waiting for <name> to start a match...`, `expires_in_sec` the window left (600 s; a poll does not extend it). "Holds a seat" is the inviter's reservation if
  they hold one, else a seat they took.
- **A follow** is polled at `GET /v1/queue/:ticket` and cancelled with `DELETE`, like any lobby ticket, but dropped
  only after a whole window unpolled, not 60 s: a phone stops polling in the background, and a friend who goes to
  Messages to say "I'm in" must still be following on their way back. So is the lobby wait a follow starts as or
  turns into (`expires_in_sec` says so). Seated while away, a follower's 15 s admitted hold lapses and is taken again
  at the next sweep while the lobby has room (else the lobby wait), so the first poll back collects a seat in the
  inviter's lobby. The moment the inviter holds a seat, the brain reserves seats there for the live followers while it
  is seatable with room (FIFO), and their next poll answers ok; the rest turn into the lobby wait for that lobby; a
  follower on another protocol gets `LOBBY_WRONG_VERSION`. A follower's own followers come along. A window that ends
  seatless: `FOLLOW_TIMEOUT`. An inviter's deleted account: its followers get `INVITE_INVALID`. A lobby wait from an
  invite whose lobby ends: `LOBBY_NOT_FOUND` "That match has ended...". Follow tickets live in memory and do not count
  against `server.lobby_queue_max`; a brain restart drops them (`QUEUE_TICKET_INVALID`).
- **Quickplay with followers:** a player with live followers on their protocol is placed only in a public lobby with
  room for 1 + followers (at most a whole lobby), and the spawn counts them. `create_private` and `join_user` take
  the followers in as above when the inviter's seat comes.
- **Codes** (additive): `INVITE_INVALID` (404) and `FOLLOW_TIMEOUT` (410), both retry never, scope request, action
  dismiss. **Config:** `flags.invites` (default true) in both sources; publish it only after Wobble Planet's half has
  merged, since `publish.sh` runs the client's parser.
- **Settings (`.env`):** `JOIN_URL_BASE` (unset: dev `https://join.riftjumpers.space/dev`, alpha
  `https://join.riftjumpers.space`, so a box's existing `.env` needs no new line; prod and legacy have none, and their
  mint answers `INTERNAL`); `JOIN_PAGE_ORIGINS` (the CORS origins, comma-separated; unset: `JOIN_URL_BASE`'s origin);
  `FOLLOW_WINDOW_SEC` (default 600; a local stack sets it short to see `FOLLOW_TIMEOUT`). The boot log names all three.
- **Expired rows** go a few at every mint and the rest in an hourly sweep on the guest cull's cadence
  (`GUEST_CULL_FIRST_SEC`, `GUEST_CULL_EVERY_SEC`): `[invites] swept <n> expired invite(s)`. An account's delete and
  the guest cull take its invites (`USER_TABLES`, and the foreign key cascades); the dev scrub empties the table.

**Tests.** `test/invite_registry.test.js` (every join_user outcome, the follow ticket's paths, quickplay with
followers), `test/invites_http.test.js` (the three routes over HTTP, no database), `test/invite_config.test.js` (the
flag, the settings, the ids, the sweep), and `test/invites.db.test.js` (0007, mint, lookup, expiry, the sweeps, the
cascade, the cull and a real join, with `RJ_TEST_DB`). `ops/db/test/scrub_snapshot.sh` holds the scrub's side.

## Friends (RJ 496)

Friends, presence, in-app invites, and per-player mutes and blocks. The contract is Wobble Planet `specs/friends.md`,
section 2; the routes are `src/routes/v1/friends.js`, the tables `src/storage/friends.js`, the long-poll and presence
`src/social/hub.js`.

- **Tables** (`migrations/0012_friends.sql`, utf8mb4, every user column users.user_id's own type, every foreign key
  `ON DELETE CASCADE`): `friendships`, one row per pair (`user_lo < user_hi`, a CHECK holds it; `requester_id`;
  `pending` or `accepted`; `accepted_at`), and `user_blocks`, one row per (who did it, the other), `mute` or `block`.
  A decline, a removal and a block delete the pair's row; a new kind replaces the old.
- **Routes** (🔒, none a multiplayer route): `POST /v1/friends/requests {username} | {user_id}` -> `{status: pending |
  accepted}` (the two requests meet: accepted); `POST /v1/friends/requests/:user_id/accept` and `/decline`;
  `DELETE /v1/friends/:user_id` (a friendship, or your own request); `POST /v1/friends/:user_id/invite` ->
  `{invite: {id, expires_in}}`; `GET /v1/me/social?since=&wait=` (the long-poll); `POST /v1/blocks {user_id, kind}`,
  `DELETE /v1/blocks/:user_id`, `GET /v1/me/blocks`. Every friends route checks, in order: the session;
  `VALIDATION` "Friends are off right now." while `flags.friends` is false (`messages.FRIENDS_OFF.message` overrides
  the text); the request's shape (`VALIDATION`); `AUTH_INVALID` for a gone account, `ACCOUNT_REQUIRED` for a guest;
  the rate limit; the work. The three block routes skip the flag and take guests: a guest reads its mutes and blocks
  from `GET /v1/me/blocks`, never polls.
- **Refusals:** `USER_NOT_FOUND` (no such account, or a guest), `VALIDATION` "You can't add that player." for
  yourself, already friends, already asked or a block either way (one text, so a block is not given away),
  `FRIEND_LIMIT` (either side at 100 friends, or 50 requests out; checked under row locks on both users, so two
  requests crossing make one pending and one accepted), `NOT_FRIENDS` (an invite or `join_user {friend}` to someone
  not an accepted friend, or across a block). **Limits** (in memory, per account an hour): requests 30
  (`friend-request-uid`), blocks 60 (`block-uid`), invites 60 (`friend-invite-uid`) and one a pair per 10 s
  (`friend-invite-pair`), polls 360 (`social-poll-uid`; the spec's 120 would refuse a client holding polls as it
  says, ~144 an hour with nothing happening), and accept, decline, unfriend and unblock 300 together
  (`friend-write-uid`).
- **A block** also ends the friendship and any request both ways, drops the in-app invites both ways, and drops every
  follow ticket between the two (`registry.dropFollowsBetween`: its next poll is `QUEUE_TICKET_INVALID`, the blocked
  player told nothing more). `join_user {invite}` across a block is `INVITE_INVALID`. A mute changes only the muter's
  own view. Ending a friendship drops the pair's in-app invites and the follows `join_user {friend}` made between
  them (a follow from an invite link stands, as the link does). A block or unfriend can land between a join's or an
  invite's check and its act: `join_user` and `POST /v1/friends/:user_id/invite` look again once their ticket, seat
  or invite exists, and take it back (`NOT_FRIENDS`, or `INVITE_INVALID` for a link); the block's write commits
  before its route drops anything, so one side always sees the other. Both filter emotes: `GET /internal/v1/users/:id/mutes` -> `{user_id, muted_user_ids}`, every account with
  a row either way, for the game server as each player takes a seat.
- **The long-poll** (`GET /v1/me/social`): the view is `{version, poll_after_ms, friends: [{user_id, username,
  presence}], incoming / outgoing: [{user_id, username, at}], blocked: [{user_id, username, kind}], invites: [{id,
  from: {user_id, username}, expires_in}]}`; friends and blocked by username (any case) then id, requests oldest
  first. `version` is this process's epoch and a hash of the view, opaque. No `since`, or one that is not the current
  version: answered at once. The current version with `wait` > 0 (capped at 25 s): held until the view changes or
  `wait` runs out. One held poll per account: a newer one answers the older at once with `poll_after_ms` 25000, and so
  does `wait` 0 with the current version. A client that goes away mid-hold (the response's `close`) is released and
  forgotten. An ok poll is not logged (the request log would be mostly polls); a refused one is.
- **What wakes a poll:** a write by either account (the routes tell the hub after the database has it; a held poll
  reads its rows again), a friend's presence changing, an invite arriving or expiring. Presence is `match` (a seat in
  an `INGAME` or `POSTGAME` lobby) or `lobby` (a seat elsewhere; a reservation's lobby wins) from the match registry,
  which tells the hub after every seat or state change (`onPresence`, a hook, not a timer); else `online` while the
  account holds a poll or has polled in the last 40 s; else `offline`. A 5 s sweep notices accounts going offline and
  invites expiring. All of it is in memory: a brain restart drops held polls and invites and changes every version.
- **In-app invites:** one per (inviter, invitee), 60 s, a newer one replacing the older (RJ 497 changes both for a
  friend whose app is closed: "Push notifications (RJ 497)"); ids are 12 characters of
  base64url. `POST /v1/match/join {mode: "join_user", friend: <user_id>}` (exactly one of `invite` and `friend`, else
  `VALIDATION`) goes where the friend is exactly as an invite link does (a seat, the lobby wait, a follow); a guest is
  `ACCOUNT_REQUIRED`, `flags.invites` off does not refuse it, and it drops the friend's invite to the caller.
- **Friends' lobbies (RJ 602, the contract's 2.8):** a friend in a lobby or a match carries `lobby: {ref, kind, state,
  mode?, arena?, players, bots, max, access, invited}` in the view (`registry.lobbyOf()`, the hub's `friendEntry()`):
  `ref` 12 characters of base64url off a hash of the lobby's id, the same for everyone in it; `kind` quickplay or
  private; `state` lobby, match or postmatch; `mode` and `arena` off the game server's heartbeat (a value that is no key
  is none); `access` the lobby's join policy (the heartbeat's `join_policy` in a private lobby: absent `friends`, a
  value not known `invite_only`; a Quickplay lobby always `friends`); `invited` the viewer's own, whether anyone seated
  holds a live invite to them. The lobby's seated members never leave the registry. A change to any of it notifies
  presence for everyone seated, so their friends' views move. A player two servers both list (the one they left has
  not seen them go yet) is in the seat they took last, for their friends' view and for a JOIN on them
  (`seatLobbies()`). **INVITE ONLY:** `join_user {friend}` into a private
  `invite_only` lobby is `LOBBY_INVITE_ONLY` unless someone seated there invited the joiner (`invitedBy`, read off the
  hub as they join and kept on the ticket); a follow or a lobby wait about to seat them there fails the same way. A
  link and Quickplay are never refused by it. `[match] lobby <id> plays <mode> <arena>` and
  `[match] lobby <id> join policy <was> -> <now>` log each change.
- **An account's delete and the guest cull** take every row naming it in any user column (`USER_TABLES` lists each
  table with its user columns; the foreign keys cascade too), and tell the hub, which drops its invites and wakes the
  polls naming it. The dev scrub empties both tables (a social graph re-identifies; blocks are the most personal).
- **Holding a poll through the box:** Node 20's listener (src/app.js sets no timeouts: `requestTimeout` 300 s,
  `headersTimeout` 60 s, which a held poll's headers are long past, `keepAliveTimeout` 5 s between requests,
  `timeout` 0) and Caddy's `reverse_proxy` (no response timeout by default; `site.caddy.tmpl` sets none) hold a request
  as long as the brain does. Checked with caddy 2.11.7 and the box's site file in front of a Node 20 upstream: 35 s and
  70 s holds answered 200 over HTTP/1.1 and HTTP/2, and a client gone after 5 s closed the upstream request at 5 s.
- **Config:** `flags.friends` (default true; the brain's kill switch, blocks keep working) and
  `tunables.social_wait_sec` (default 25, `[5, 25]` as the client's `RemoteConfigSchema.gd`) in both sources. Publish
  them only after Wobble Planet's half has merged, since `publish.sh` runs the client's parser.
- **Codes** (additive): `ACCOUNT_REQUIRED` (403), `USER_NOT_FOUND` (404), `FRIEND_LIMIT` (409), `NOT_FRIENDS` (403),
  `LOBBY_INVITE_ONLY` (403, RJ 602); each retry never, scope request, action dismiss.

**Tests.** `test/social_hub.test.js` (the hub with a fake clock: holding, waking, the cap, superseding, restarts,
races, presence, invites), `test/friends_http.test.js` (every route over HTTP, no database: the checks in order, the
limits, the poll held and released on a real socket, `join_user {friend}`'s outcomes, the internal mute list),
`test/friends_registry.test.js` (presence from the registry, `dropFollowsBetween`), `test/friends_lobbies.test.js`
(RJ 602: the heartbeat's mode, arena and join policy, the view's `lobby`, INVITE ONLY at the join, the follow and the
lobby wait, over HTTP too), `test/friends_config.test.js`, and
`test/friends.db.test.js` (0012, the pair rows, two requests meeting in parallel, the caps, blocks, the cascade, the
cull, and the routes end to end, with `RJ_TEST_DB`). `ops/db/test/scrub_snapshot.sh` holds the scrub's side.

## Push notifications (RJ 497)

A lobby invite reaches a friend whose game is closed as a notification on their phone. The contract is Wobble Planet
`specs/push.md`, section 2; the routes are `src/routes/v1/push.js`, the addresses `src/storage/push.js`, the invite's
rules `src/social/hub.js`, the sending `src/push/`. Everything below is off until `flags.push` is true **and** the brain
has a provider's key. Choices the contract leaves open are marked `(gap-fill)` in the code or listed here.

- **The address** is what Google or Apple calls that installation of the game, opaque. It lives on the phone's
  `user_credentials` row (`push_provider`, `push_address`, `push_at`), unique, only while the credential is live.
  `POST /v1/me/push {credential, provider: "fcm" | "apns", address}` 🔒 keeps it there, in place of any it had and off any
  other credential; `POST /v1/me/push/off {credential}` deletes it, with no session and whatever the flag says. It is
  also deleted by a revoke (in the same statement), with the account, and when Google or Apple says it is dead. It is
  never logged, and never sent to a client.
- **Refusals** of `/me/push`, in order: the session; `VALIDATION` "Notifications are off right now."
  (`messages.PUSH_OFF.message` overrides the text) while the flag is off, or, once the body reads, while there is no key
  for that provider; `VALIDATION` for a credential, provider or address that does not read; `AUTH_INVALID`;
  `ACCOUNT_REQUIRED` for a guest; `RATE_LIMITED` past 60 an hour (`push-uid`); `AUTH_INVALID` for a credential that is not
  a live one of the session's account. `/me/push/off`: `VALIDATION`, `RATE_LIMITED` per credential
  (`push-off-credential`, at the restore's limit).
- **`notify: true`** on a friend's entry in the view while they are `offline` and can be pushed to; absent otherwise. It is
  in the version, and a change wakes the friends' held polls (the hub's `pushChanged`).
- **An invite** to a friend who is offline and can be notified lives 10 min and is pushed once the inviter has been
  answered. To one who still looks online, it is 60 s as ever; if no poll of theirs arrives within 10 s, their app is
  closed after all, so it is pushed then and lives 10 min from when it was made. One push per inviter and friend every
  2 min (in memory: a restart forgets it). While an invite is live and the friend's app has not polled since, a newer one
  is the same invite renewed, `id` and all, whatever the flag says. The answer's `expires_in` is how long the inviter's
  app shows SENT: 60, or for a 10 min invite the seconds until another would push, at least the 10 in which another is
  refused.
- **A mute is told to nobody.** An invite to a friend who muted the inviter runs every rule above as if its push had
  gone; only the last look before sending finds the mute, after the answer. Keep it so: nothing in the hub, the route or
  an answer may read a mute. `test/push_invites.test.js` compares whole transcripts, muted and not.
- **Sending** (`src/push/index.js`): to every phone of the account, looking again before each try, once signed in (the
  invite live and unseen, no mute, the address still there, the flag on). What each answer does is the table in
  `specs/push.md` 2.4: a dead address is deleted; FCM's 500, 503 and 429 and a broken connection are tried again;
  anything else is an error in the log and the address stays. Google's sign-in follows the same rows as FCM.
- **The log:** `[push] user <id> <provider>: <outcome>`, one line a send; at boot `[push] keys for ...`, or one warning
  for a provider that is half set or whose key does not read. Never an address, an inviter's name or a key.
- **The keys:** `FCM_KEY_FILE`; `APNS_KEY_FILE`, `APNS_KEY_ID`, `APNS_TEAM_ID` (`.env.example`). `infra/push_keys.sh` puts
  them on the box (infra/README.md, "Push keys"). A brain without them runs as before.
- **To see a push without a phone:** `test/fake_fcm.js` runs on its own (its header says how): it writes a throwaway key
  file whose sign-in is itself, takes the brain's messages (`FCM_URL=http://127.0.0.1:<port>`), records each to a file,
  and answers an error when told to.
- **Undo:** `flags.push` off in the config document, within 30 s. The columns can stay.

**Tests.** `test/push_invites.test.js` (the invite's table, the 10 s look, the 2 min, the kept id, `notify`, the mute),
`test/push_send.test.js` (what is sent and what each answer does, against `test/fake_fcm.js` and `test/fake_apns.js`),
`test/push_http.test.js` (the routes, the invite and the mute over HTTP), `test/push_config.test.js` (the flag, the
environment, the key files), `test/push_keys_script.test.js` (`infra/push_keys.sh`), and `test/push.db.test.js` (0014 and
the addresses, with `RJ_TEST_DB`).

## Parties (RJ 604)

Stage 1 of parties: the party is one place. The contract is Wobble Planet `specs/friends.md`, section 2.9 (rewritten to
Alex's 2026-12-17 rules); the party itself is in memory beside the lobby registry (`src/match/parties.js`, owned by
`src/match/registry.js`), the routes are `src/routes/v1/party.js`, each member's view is the social hub's. A brain
restart ends every party. Choices the spec leaves open are marked `(gap-fill)` in the code.

- **The party:** an id (16 hex), a leader and its members, the leader included, at most 4 (`PARTY_FULL`); a player is
  in at most one. Slots 1-4: the leader 1, the others the lowest free slot as they join; a slot is kept for good. Each
  member keeps how they came (`friend`, an in-app invite, or `link`) and whose invite it was. Guests may be in one.
- **Routes** (🔒, not multiplayer routes): `POST /v1/party/join {friend: <user_id>} | {invite: <id>}` -> `{party}` (the
  caller's view of it, as the long-poll's) or `{party: null}` (the inviter cannot have a party: the client follows as
  before, `join_user`); `POST /v1/party/leave` -> `{}`; `POST /v1/party/kick {user_id}` -> `{party}`;
  `POST /v1/party/return {ref?}` -> `{party}`; `POST /v1/party/away` -> `{}`. Leave and away answer in a party or not, flags or
  not, each `RATE_LIMITED` past 300 an hour (`party-leave-uid`, `party-away-uid`); kick and return are `VALIDATION` while parties are off or unless the caller leads one
  ("You don't lead a party."), and kick also for a `user_id` that is not another member ("That pilot isn't in your
  party.").
- **party/join** checks, in order: the session; `VALIDATION` for the shape (exactly one of the two); `{party: null}`
  while `flags.parties` or `flags.friends` is off; `AUTH_INVALID`; `RATE_LIMITED` past 300 an hour (`party-join-uid`);
  for `{friend}` `ACCOUNT_REQUIRED` (a guest), `NOT_FRIENDS`, `INVITE_INVALID` (no live in-app invite from them); for
  `{invite}` as `join_user {invite}`; `PARTY_UNAVAILABLE` (a block either way with any member; it names no one); then,
  under the registry's lock, `{party: null}` when the inviter leads no party and their app has not polled with
  `party=1` within 600 s, `PARTY_FULL`, `PARTY_OTHER_VERSION` (against the leader's latest protocol, else the
  inviter's), `PARTY_MATCH_FULL` (the party is in a lobby with no free seat for the joiner). Nothing under the lock
  reads the database: a join that put the caller in a party reads the inviter's relation and the members' blocks again
  afterwards, and a block or unfriend that landed meanwhile takes them out again and refuses the join. Another party's
  invite leaves the old party first (a leader's passes the lead); joining gives up the joiner's own tickets. Only a join
  that succeeds drops the inviter's in-app invites to the caller (by a link too); a refusal or `{party: null}` keeps
  them. A link is never used up.
- **The party's lobby:** where the leader holds a seat of their own (a reservation or a taken seat), else where a seat
  is kept for the leader. Every member not seated there has a seat held for them there (`call` on the seat: reserved,
  15 s, `ADMITTED_HOLD_MS`, made again in place whenever it runs out, never once per lobby), made while the lobby has
  room. A held seat counts for room but is not where the member is (presence, `lobbyOf()`, a follow of them, INVITE
  ONLY's who-is-there) until they take it; the reservation sweep and a stranger's Quickplay, JOIN or lobby wait pass it
  by. One member, one seat.
- **Together or not at all:** while the party is in a lobby a joiner needs a free seat there: they get a held seat at
  once, or `PARTY_MATCH_FULL` (409) "<LEADER>'s match is full. Try again when a seat opens." and nothing changes.
- **Versions:** `PARTY_OTHER_VERSION` (409) names the inviter and says who updates: "Update Rift Jumpers to join
  <INVITER>'s party." (`details.update` `you`, action `open_store` "Update"), "<INVITER> needs to update Rift Jumpers
  first." (`them`, dismiss), "You and <INVITER> are on different builds of Rift Jumpers." (`both`, dismiss). A
  protocol not known (no poll naming one) refuses no one. `error.details` is new and additive (`src/contract/envelope.js`).
- **join_party** (`POST /v1/match/join {mode: "join_party"}`): a seat of the caller's own in the party's lobby, seated
  or reserved, again (a fresh reservation, never a second), else the seat held or kept for them as a 60 s
  reservation, else a free seat there, else `LOBBY_FULL`; no lobby wait. Nothing changes before a refusal (the
  caller's other reservations go only with the seat). `VALIDATION` "You're not in a
  party.", "You lead this party." (a leader without a kept seat) or "Parties are off right now."; `LOBBY_NOT_FOUND`
  "<NAME> isn't in a lobby right now."; `LOBBY_WRONG_VERSION`. Never refused for an INVITE ONLY lobby's policy. A
  leader takes their kept seat back this way, members away or not. `join_user {friend}` naming one's own leader is
  `join_party`.
- **The leader's other joins:** `PARTY_AWAY` (409, "Can't start or join a match with party members away.") while a
  member is away, before anything changes; then only into a lobby with a free seat for each member: Quickplay counts
  every member (a public lobby only with room for all, else a spawn for that many), `join_user` and a follow that
  resolves are `LOBBY_FULL` "That lobby doesn't have room for your party."; a new lobby of their own always fits. A member's own join (any mode but `join_party`) leaves the party first.
- **Kept seats:** a member's seat in the party's lobby that goes (`player-left`, or a heartbeat no longer listing it)
  is kept for them as a held seat under a new seat id until they take it back, leave or are kicked. A leader's lapsed
  reservation is not kept. A member who cannot be given a seat there at all (their reservation lapsed unused and the
  room went to bots or a stranger) leaves the party, `removed`.
- **Away:** `POST /v1/party/away`, or no poll for 40 s (the hub's `ONLINE_MS`); any poll ends it. A member away for
  `server.party_away_kick_sec` (default 120, 30..1800, counted from the away mark, else the last poll; the earlier of
  the two when the mark came once they were away by silence; never from before they joined) is removed at the sweep,
  `inactive`. A poll refused `RATE_LIMITED` is still word from the app. A member who never saw their party (the
  leader it was made around, with no poll since) gets no `party_exit` when it ends.
  A party made around an inviter with no app open (no poll held, none in the last 5 s: the hub's `isOpen()`) has them away
  from its first moment (RJ 632).
- **Closing the game** (RJ 632; specs/friends.md, 2.11): `POST /v1/me/closed` 🔒 `{}` -> `{}`, from an app that is closing
  or whose player logs out, a guest's too, flags or not; 300 an hour (`closed-uid`). Unless another of the account's apps
  (`X-RJ-Install`) polled in the last 40 s: offline at once, the in-app invites they have out withdrawn (the hub's
  `closed()`), out of their party as by LEAVE, and no party made around them until they poll again. A `party/join`, an
  invite or a poll of that app's still at the database then puts nothing back (the hub's `closeMark()` and
  `closedSince()`; `INVITE_INVALID`, `NOT_FRIENDS`). Best effort: the
  client never sends it twice, and the away kick and the 40 s stand for an app that said nothing.
- **Leaving:** LEAVE; KICK (`kicked`, `by` the leader's name; a seat of their own stays theirs); the away kick; a block
  between two members (the blocker goes, unless they lead, then the blocked one; `removed`; a mute is no block); the end
  of a friendship (a member who came by that friend's in-app invite; `removed`); an account's delete. A leader leaving
  passes the lead to the lowest slot not away, else the lowest slot; slots stay. A party left with one ends (`ended`
  for that one). Anyone in a lobby stays there. A party member holds (`registry.holds()`: the guest cull passes them).
- **BRING PARTY / ABANDON:** `POST /v1/party/return {ref?}` takes the party out of its lobby: the leader's
  reservations and kept seat go, a seat they have taken stays theirs but no longer the party's (`parted`: not counted
  as the party's lobby, not kept when it goes), as does every member's seat there, and every held seat goes. Given
  `ref` (the lobby the client left), nothing happens unless the party is still in that lobby: a return sent again late
  never takes the party out of a newer one. A lead that passes keeps the party where it is: the new leader's own seats
  in other lobbies are `parted` when they hold a seat in the party's.
- **For the game server (RJ 622):** `GET /internal/v1/users/:id/party` -> `{user_id, party_user_ids}`, the others in the
  account's party, ascending; `[]` in none. Read for each account as a match starts: a match that ends because only
  party mates left it has no result (nothing reported here). A game server that gets no answer reports as before.
- **The view:** `GET /v1/me/social?party=1` (exactly `1`) marks the app as one with parties for 600 s and adds `party`,
  `null` outside one: `{id, leader, members: [{user_id, username, slot, presence, guest, with_leader, away, loadout}],
  lobby?: {ref, kind, state, players, bots, max, access, free}, call?: {ref, expires_in}}`, members by slot. `presence`
  as a friend's, seen by every member; `with_leader` seated (or holding a reservation) in the party's lobby; `call` the
  viewer's own held seat. While `party` is null, `party_exit: {reason, by?, at}` (`kicked`, `inactive`, `removed`,
  `ended`; `at` unix seconds) for 10 min, never for one's own leave. The version hashes both but not
  `call.expires_in`. A guest polling with `party=1` gets the view instead of `ACCOUNT_REQUIRED`. Without `party=1` the
  poll is exactly as before, its version too. What wakes a party poll: a member joining or leaving, the lead, away,
  `with_leader`, the lobby and its free seats, a call made or ended, a name, a `party_exit` set or lapsing, a member's
  equip (`registry.onParty`), a party mate's presence (`onPresence`), besides everything that wakes a poll.
- **Loadouts (RJ 612):** each member's `loadout` is their whole loadout, exactly `GET /v1/users/:id/loadout`'s: every
  slot of the shop's `SLOTS`, the item id or `""`, validated as it is read. The client draws every member's ship slots
  and card frame, and only the leader's menu slots. Kept on the party's member in memory (the view is built from memory
  on every wake), read when they join (`storage/shop.js` `partyLoadout()`, through the registry's `readLoadout`):
  party/join reads the joiner's, and the inviter's (so a party it makes has its leader's) and any member's that is not
  known yet, before the registry's lock, so the join's answer already carries them. Each `PUT /v1/me/loadout` that succeeds
  replaces the caller's (`registry.noteLoadout()`, from the answer's `loadout`), which is in the version's hash, so every
  member's held poll wakes; an equip landing while a read of that account is in flight wins over the read. A read that
  fails is logged and never replaces a known loadout; with none known the member reads every slot `""` until their next
  equip or the party's next join (a member's sent again, or a refused one, included). A joiner whose read finds no such
  account (deleted meanwhile) is refused `AUTH_INVALID`. The shop closed: every member's loadout is every slot `""`, and
  nothing is read. An older brain sends no `loadout` (the client reads it as
  every slot `""`).
- **Config:** `flags.parties` (default true) in both sources. Off (or `flags.friends` off): party/join answers
  `{party: null}`, join_party, kick and return `VALIDATION`, no seat is held and no member counted, and the next sweep
  ends every party with no `party_exit` (`[party] parties are off ...`, once). `server.party_away_kick_sec` (default
  120) in both sources; a local stack may set 30. Publish only after Wobble Planet's half has merged.
- **Codes** (additive): `PARTY_FULL` (409), `PARTY_UNAVAILABLE` (403), `PARTY_MATCH_FULL` (409), `PARTY_OTHER_VERSION`
  (409), `PARTY_AWAY` (409); retry never, scope request, action dismiss (`PARTY_OTHER_VERSION`'s `open_store` when the
  joiner must update). Logs: `[party] <id> made`, `joined, slot`, `called to lobby`, `took their seat in lobby`,
  `'s seat in lobby ... kept`, `away`, `left (<why>)`, `the lead passed to`, `returned from lobby`, `ended: <why>`,
  `<uid>'s loadout changed` (RJ 612: a member's equip that changed it); at error level `[party] reading user <id>'s
  loadout failed: <message>; the base look until their next equip or the party's next join`, or `...; what they wore
  stands`.

**Tests.** `test/party_registry.test.js` (the registry on a fake clock: joining, together or not at all, versions, held
seats and their renewal, Quickplay's count, the leader's joins, PARTY_AWAY, own moves, kept seats against `player-left`
and a stranger's Quickplay, the away kick, KICK, the new leader, return, INVITE ONLY, blocks, unfriending, party_exit,
the flags, the hook, the guest cull, `join_user` beside it), `test/party_hub.test.js` (the view's JSON, party_exit, a
poll without `party=1` unchanged, waking non-friend members, `expires_in` outside the hash; RJ 612: each member's
`loadout`, an equip waking every member's held poll, an equip racing the join's read, a failed read, its mend and never
taking a known loadout away, a joiner whose account is gone, the shop closed), `test/party_http.test.js` (every route over HTTP, PARTY_OTHER_VERSION's details, PARTY_MATCH_FULL keeping
the invite, PARTY_AWAY, the guest's poll, join_party, blocks, unfriending, an account's delete; RJ 612: the loadouts read
at the join, an equip over `PUT /v1/me/loadout` waking the other members, an account deleted during its join), `test/party_config.test.js`,
`test/contract.test.js`, and `test/parties.db.test.js` (end to end over the real stores, with `RJ_TEST_DB`; RJ 612:
each member's `loadout` against `GET /v1/users/:id/loadout`, an equip and a clear waking a mate's held poll).

## The party room (RJ 614)

`GET /v1/party/room`, upgraded to a WebSocket (`src/social/partyRoom.js`, with the `ws` package): a party's members see
each other's ships jump around the main menu. A member's client holds one connection while it is on the main menu in a
party; the brain tells it which menu planet every member's ship is at, then relays each jump as it is made. It rules
nothing: who is in the party is the registry's (above) and reaches the client in the long-poll's `party`, a planet's id
is any `[a-z0-9_]{1,32}`, and no message reads or writes the database. Choices the contract leaves open are marked
`(gap-fill)` in the code.

- **Connecting:** the session token in `Authorization: Bearer`, checked as the connection opens; the connection ends at
  the first ping after the token's `exp`. The handshake is always completed; a refusal then closes with a code, since
  Godot's client cannot read an HTTP refusal. Checked in order: the session, the flags, the connects a minute, the
  party. The `X-RJ-*` headers are not read.
- **Messages:** JSON objects in text frames, `t` the type. A type or a field not known is ignored, and so is an `at` or a
  `jump` whose planet is missing or no id.

  | from | message | |
  |---|---|---|
  | client | `{"t":"at","planet":"<id>"}` | my ship is at this planet (once on connecting, and when placed without a jump) |
  | client | `{"t":"jump","to":"<id>"}` | my ship jumps there now |
  | brain | `{"t":"room","members":[{"user_id":7,"planet":"<id>"}]}` | first, once: every member by slot, the client's own (`""`) included |
  | brain | `{"t":"at","user_id":7,"planet":"<id>"}` | another member's ship was placed; `""`: it is off the menu, their connection is over |
  | brain | `{"t":"jump","user_id":7,"from":"<id>","to":"<id>"}` | another member's ship jumps; `from` `""` when they had said nothing yet |

  A `planet` of `""` is "not on the menu": not connected, or connected and nothing said yet. It lives on the connection,
  so a member who connects again starts from `""`, and it goes as soon as their close frame arrives. Nobody hears their
  own messages.
- **Closing**, and what the client does next:

  | code | | the client |
  |---|---|---|
  | 4400 | a message that can't be read (no JSON object with a string `t`, a binary frame, text not UTF-8, a broken frame) or over 256 bytes | reconnects with backoff |
  | 4401 | no session, a bad one or an expired one, also one that ran out while connected (the reason says `AUTH_REQUIRED` or `AUTH_EXPIRED`) | refreshes the session, then reconnects |
  | 4403 | not in the party this connection was opened for: LEAVE (signing out sends it), KICK, the away kick, a block, the party's end, an account's delete, moving to another party; or in none | reconnects only if the social view's party is not the one this connection was opened for; else waits for a party change |
  | 4404 | `flags.party_room`, `flags.parties` or `flags.friends` is off; an open connection closes within 20 s of the brain reading it | tries again at the next arrival on the main menu |
  | 4409 | the account opened a newer connection (the newest wins) | not until the next arrival on the main menu |
  | 4429 | over 12 connects a minute by one account (the connection it has stays), or a connection that had 1,000 things dropped | reconnects with backoff |
  | 1012 | the brain is stopping (SIGINT or SIGTERM: it says so, for at most a second, then ends as before) | reconnects with backoff |
  | 1001 | not the brain's: a Caddy reload closes every connection through it | reconnects with backoff |
  | 1006 | nobody's: the connection was lost without a goodbye (Godot reads -1) | reconnects with backoff |

- **Limits:** a burst of 20 messages, then 10 a second, per connection, a client's own pings and the pongs nobody asked
  for counted with them (the rest dropped, logged once a minute, and the connection closed at 1,000 dropped); a ping
  every 20 s, and a connection that misses two pongs is cut, as is one that lets 64 KB wait to be read. Any other upgrade
  on the listener is refused with 400.
- **Config:** `flags.party_room` (default true) in both sources; publish it only after Wobble Planet's half has merged,
  since `publish.sh` runs the client's parser.
- **Logs:** `[room] <party>: <uid> connected`, `gone (<why>)`, `sends too much; <n> dropped so far`;
  `[room] <uid or -> refused (<code> <why>)`; `[room] the brain is stopping: closing <n> connection(s)`. With
  `LOG_DEBUG=1` in `.env`, each `[room] <party>: <uid> jumps <from> -> <to>` too (`log.debug()`).
- **By hand**, from this directory, with the session token of an account in a party (it says where its ship is, then
  prints what it hears):

  ```
  node -e 'const W=require("ws"); const w=new W("ws://127.0.0.1:3001/v1/party/room",{headers:{Authorization:"Bearer "+process.argv[1]}}); w.on("open",()=>w.send(JSON.stringify({t:"at",planet:"options"}))); w.on("message",(m)=>console.log(String(m))); w.on("close",(c,r)=>console.log(c,String(r)))' "$TOKEN"
  ```

**Tests.** `test/party_room.test.js` (a real listener and real `ws` clients: every message and close code, members taken
out every way, a jump arriving once its member is out, two parties, reconnects, messages broken, too big and too many,
missed pongs, a session running out, floods, closes never answered, the brain's stop), `test/party_config.test.js` (the
flag). Checked by hand (2026-12-20) through the box's site file in caddy 2.11, held for 65 s, and with Godot 4.6's
`WebSocketPeer`.
