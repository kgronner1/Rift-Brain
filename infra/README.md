# Infrastructure (RJ 463, alpha-readiness M1)

Everything outside the brain's code: the AWS edge for `config.riftjumpers.space`, the box's security group and
DNS records, the box's provisioning, and the remote config documents. The spec is
Wobble Planet's `specs/alpha-readiness-2026-10-02.md`, sections 4.5, 5 and M1.

```
infra/stacks.env            fixed, public settings (domain, stack names, regions, AWS profile "rj")
infra/cfn/rj-edge.yaml      us-east-1: ACM certificate, S3 bucket (private, versioned), CloudFront + OAC, alias records;
                            the same again for join.<domain>, the invite link site, with a CloudFront Function (RJ 458)
infra/cfn/rj-box.yaml       us-west-1: security group rj-public, A records api / api-dev / play
infra/deploy_stacks.sh      plan (default) | --changeset | --apply; then attaches rj-public to the box
infra/provision_box.sh      the Mac side: copies infra/box/ to the box and runs it over SSH
infra/push_keys.sh          the Mac side: puts an environment's push keys on the box (RJ 497), plan by default;
                            infra/box/push_keys.sh is the box side
infra/box/provision.sh      the box side: Caddy, /opt/rj/<env>, .env, database, pm2 (plan by default)
infra/box/*.caddy*, caddy.service   Caddy's config and unit, as provision.sh installs them
infra/box/rj-logrotate.*            the brain logs' rotation rule (a template) and its hourly unit + timer (RJ 505)
infra/test/caddy_envelope.sh        Docker: the Caddy config validates; brain down -> 503 NET_UNREACHABLE envelope
infra/test/provision_db.sh          Docker: provision.sh's .env + database steps against MariaDB 10.11
infra/test/provision_node.sh        Docker: provision.sh's Node 20 steps on the box's own AL2023 release (RJ 477)
infra/test/provision_logrotate.sh   Docker: provision.sh's logrotate step, and the rule against live pm2 apps (RJ 505)
config/<env>.client.v1.json the remote config sources (changes go through PRs)
ops/config/validate.mjs     checks a document: types, clamps, env (src/config/remoteSchema.js)
ops/config/publish.sh       validate, client parser, lock guard, serial, upload, invalidate, fetch back
ops/config/rollback.sh      republish an earlier S3 version under a new serial
web/join/                   the invite link site's source: site.json (its values), the page, the fonts (RJ 458)
ops/join/publish.sh         build web/join, upload with explicit types, invalidate, fetch back (--dry-run first)
ops/drills/                 release drills 1, 2, 5 and 7 (plan by default), the swarm's accounts and report (RJ 471);
                            ops/drills/test/drills_local.sh and drill5_local.sh run them locally; measure_capacity.sh, the
                            box's capacity per match (RJ 484), with capacity_agent.sh and capacity_report.py
```

Machine-specific values live in `~/.config/rift-jumpers/deploy.env`, never in git (the repository is public):

```
RJ_DEPLOY_PEM=...            the box's SSH key
RJ_DEPLOY_HOST=ec2-user@...  the box
RJ_SSH_CIDRS="a.b.c.d/32"    1-3 CIDRs rj-public lets SSH in (required by deploy_stacks.sh)
# RJ_INSTANCE_ID=i-...       optional; otherwise found by RJ_DEPLOY_HOST's IP
```

The `rj` AWS profile (IAM user `rj-deploy`) is enough for all of it: CloudFormation, S3, CloudFront, ACM and
Route 53, plus `ec2:Describe*`, the security-group calls, `CreateTags` and `ModifyInstanceAttribute`.
CloudFormation runs as that user (no service role).

## The dev stand-up, in order

Each step is safe to re-run, and each has a mode that changes nothing; run that first.

| # | Command | Changes | Undo |
|---|---|---|---|
| 0 | `bash infra/deploy_stacks.sh` | nothing (plan: validates, looks every parameter up, prints what --apply does) | -- |
| 1 | `bash infra/deploy_stacks.sh --apply --edge-only` | us-east-1 stack `rj-edge`: certificate for config.riftjumpers.space (+ its validation CNAME), bucket `rj-config-<account>`, CloudFront distribution, OAC, cache policy, A/AAAA alias `config` | "Undo", step 1 |
| 2 | `bash infra/deploy_stacks.sh --apply --box-only` | us-west-1 stack `rj-box`: security group `rj-public`; A records `api`, `api-dev`, `play` -> the box's current IP; then adds rj-public to the instance beside launch-wizard-2 | "Undo", step 2 |
| 3 | `bash ops/config/publish.sh dev --skip-client-check --dry-run` | nothing (prints the document, serial and commands) | -- |
| 4 | `bash ops/config/publish.sh dev --skip-client-check` | uploads `dev/client.v1.json` (serial 1), invalidates it, fetches it back from https://config.riftjumpers.space/dev/client.v1.json | publish again, or "Undo", step 1 |
| 5 | `bash infra/provision_box.sh --env dev` | nothing on the box (plan: preflight checks, what --apply would do). Copies the script to `~/rj-provision/` | -- |
| 6 | `bash infra/provision_box.sh --env dev --apply` | the box: Caddy (binary, `caddy` user, unit, `/etc/caddy`), `/opt/rj/dev/`, its `.env` (fresh keys), database `rift_brain_dev` (a copy of `rift_brain`, baselined + 0002) and its user, pm2 app `rift-brain-dev`, `pm2 save` | "Undo", step 3 |

Steps 1 and 2 can run together (`--apply` alone does both). `--changeset` instead of `--apply` shows the change
sets without executing them. Step 1 takes 5-20 minutes (the certificate's DNS validation, then CloudFront).
`--skip-client-check` is needed until M2 lands Wobble Planet's `Tools/harness/check_remote_config.gd`; after
that, drop it. Step 6 needs the commit it runs pushed to GitHub (the box clones from there), and DNS from step 2
(Caddy fetches api-dev's certificate on first start).

After step 6: https://api-dev.riftjumpers.space/ is the dev brain (today's legacy routes, on the copy), and
with the brain stopped it answers 503 with the `NET_UNREACHABLE` envelope. Dev multiplayer starts with M4 (RJ 466):
the brain then matches through `/v1/match/join` and runs the binaries `/opt/rj/dev/servers/manifest.json` names, which
Wobble Planet's `deploy_server.sh --env dev` uploads (the root README, "Matchmaking"). A re-run of step 6 at an M4
commit appends to an older `.env` only the M4 settings it lacks, and reports what the manifest deploys.

## The alpha stand-up, in order (RJ 469, spec M7)

Alpha sits beside dev on the same box and Caddy: `api.riftjumpers.space` -> `127.0.0.1:3002` (internal 3102),
`/opt/rj/alpha/`, its own `.env` and keys, `rift_brain_alpha` **built fresh from migrations** (no player data, ever
copied in) with its own user, pm2 `rift-brain-alpha` (`treekill: false`), UDP 8090-8099. The edge stacks, the DNS
record `api` and the security group's 8090-8099 already exist from the dev stand-up. This is **not** the cutover
(spec 7): no build points at alpha until one is made to, and the legacy brain is untouched.

| # | Command | Changes | Undo |
|---|---|---|---|
| 0 | (recommended, Alex) resize the box to a t3.small | 2 GB instead of 949 MB (spec 5). A stop/start changes the public IP: re-run `bash infra/deploy_stacks.sh --apply --box-only` after | resize back |
| 1 | `bash ops/config/publish.sh alpha --dry-run` | nothing (every check, the client's parser, the document, the commands) | -- |
| 2 | `bash ops/config/publish.sh alpha` | uploads `alpha/client.v1.json` (serial 1); https://config.riftjumpers.space/alpha/client.v1.json | "Undo", step 4 |
| 3 | `bash infra/provision_box.sh --env alpha` | nothing on the box (plan: preflight, memory, what --apply would do) | -- |
| 4 | `bash infra/provision_box.sh --env alpha --apply` | the box: `/etc/caddy/sites/alpha.caddy` (+ reload), `/opt/rj/alpha/`, its `.env` (fresh keys), `rift_brain_alpha` (0001 + 0002, empty) and its user, pm2 `rift-brain-alpha`, `pm2 save` | "Undo", step 4 |
| 5 | in Wobble Planet, on a clean `main`: `bash deploy_server.sh --env alpha` | `/opt/rj/alpha/servers/wire-<N>-<fp>/` and `manifest.json` | `deploy_server.sh --env alpha --withdraw <N>`, or "Undo", step 4 |

Step 2 before step 4: the brain reads its document from boot (without one it runs on the compiled defaults, which
are open). Step 4 runs this checkout's HEAD, which must be on GitHub (`--ref <commit>` names another). The preflight
warns, and does not stop, when under 250 MB of memory is available: on a t2.micro beside dev and the legacy brain it
will. Until step 5 every `/v1/match/join` on alpha answers `SERVER_BEHIND`.

## Node 20 (RJ 477)

Dev and alpha run on `/usr/bin/node-20`, from AL2023's `nodejs20` (20.12.2 at the box's pinned release,
2023.5.20240819); the legacy `rift-brain` stays on the system Node 16, which is also what pm2 runs on. Each
environment's ecosystem file names `interpreter: '/usr/bin/node-20'`; its `npm ci` is `npm-20` run by `node-20`, and
its migrations run on `node-20`. The preflight judges only that runtime: a floor of 20, and the end-of-life warning
(Node 20's was 2026-04-30, so it warns). The system node is reported, never judged.

provision.sh's `node` step installs `nodejs20 nodejs20-npm` with dnf **with the packages' scriptlets off**. Their only
job is to register node-20 in the alternatives, and on this box that would repoint `/usr/bin/npm`, `/usr/bin/npx` and
`/etc/npmrc` at Node 20 under the legacy brain (`/usr/bin/node` itself survives only because it is a plain file).
The step refuses if the default node, npm or npx moved anyway. A later `dnf upgrade` of nodejs20 runs the scriptlets
again: upgrade it with `--setopt=tsflags=noscripts` too. The `node` step warns when it finds npm taken.

| # | Command | Changes | Undo |
|---|---|---|---|
| 1 | `bash infra/provision_box.sh --env dev` | nothing (plan: names the install and the one restart) | -- |
| 2 | `bash infra/provision_box.sh --env dev --apply` | installs nodejs20 (once per box); `npm ci` in `/opt/rj/dev/brain` on Node 20; restarts **`rift-brain-dev` alone** (pm2 delete + start, its interpreter changed); `pm2 save` | below |
| 3 | `bash infra/provision_box.sh --env alpha` | nothing (plan) | -- |
| 4 | `bash infra/provision_box.sh --env alpha --apply` | the same for alpha; restarts **`rift-brain-alpha` alone**; no install (already there) | below |

Neither touches `rift-brain` (legacy), Caddy, the `.env` files or the databases beyond what a re-run already does.
`infra/test/provision_node.sh` runs all of it in Docker on the box's release, with a Node 16 laid out as the box's.

**Undo**, per environment: from a checkout of the commit before RJ 477, `bash infra/provision_box.sh --env <env>
--apply --ref <that commit>`. Its ecosystem file has no interpreter, so it restarts that app alone on the system
node, after an `npm ci` by the system npm. When neither environment uses Node 20 any more:
`sudo dnf remove nodejs20 nodejs20-npm` (leaves the default node, npm and npx as they are; the test checks it).

## Monitoring (RJ 487)

Email alerts when the box strains, before players notice. The plan, with its reasoning, is Wobble Planet's
`specs/monitoring-alpha.md`; how to read and answer an alert is its `docs/backend-ops.md`, "Monitoring". Everything
emails the address in `RJ_ALERT_EMAIL` (`deploy.env`; never in git, this repository is public), when an alarm starts
and again when it clears.

| Alarm | Stack, region | Fires when |
|---|---|---|
| `rj-box-status-check` | rj-box, us-west-1 | `StatusCheckFailed` >= 1 for 2 x 5 min |
| `rj-box-cpu-high` | rj-box | `CPUUtilization` > 70% for 3 x 5 min |
| `rj-box-cpu-credits-low` | rj-box | `CPUCreditBalance` < 30 (of 144) for 2 x 5 min |
| `rj-box-memory-low` | rj-box | `RiftJumpers/Box MemAvailableMB` < 200 for 2 x 5 min |
| `rj-box-matches-high` | rj-box | `RiftJumpers/Box ActiveMatches` (dev + alpha) > 2 for 2 x 5 min: resize (RJ 474) |
| `rj-box-reporter-silent` | rj-box | no `MemAvailableMB` sample for 15 min (missing data breaches) |
| `rj-alpha-api-down` | rj-edge, us-east-1 | Route 53's HTTPS check of `https://api.<domain>/` fails for 2 x 1 min |

rj-box's alarms send to the SNS topic `rj-alerts` (us-west-1); `rj-alpha-api-down` to `rj-alerts-edge` (us-east-1),
because Route 53's metrics exist only there. Each topic's email subscription needs one click on "Confirm
subscription" in AWS's email before anything is delivered.

The health check GETs `/` every 30 s from each of Route 53's checkers, so alpha's brain sees one every few seconds.
It logs one only when it did not pass it, as `GET / <status>` or `GET / -` (RJ 510; README.md, "API v1 (RJ 465)").

**The reporter.** `infra/box/report_metrics.sh`, installed by provision.sh's `metrics` step as
`/usr/local/bin/rj-report-metrics`, runs from `rj-metrics.timer` every 5 minutes (at :00:30, :05:30, ...) and sends
`MemAvailableMB`, `SwapUsedMB` and `ActiveMatches` (a total, and per `Env`) to the namespace `RiftJumpers/Box`. A
match is a process whose command line starts with `/opt/rj/<env>/servers/`. It is box-wide: either environment's
provisioning installs it. `journalctl -u rj-metrics` shows each run; `sudo systemctl start rj-metrics` runs one now.
`infra/test/report_metrics.sh` tests it, its units and the provision step in Docker.

**Its credentials** are the instance profile `rj-box-metrics`, made by hand in the console (`rj-deploy` holds no IAM
rights, deliberately): a role trusted by EC2 whose one inline policy is `infra/iam/rj-box-metrics.json`, attached to
the box with EC2 -> the instance -> Actions -> Security -> Modify IAM role. The deployer needs the inline policy
`infra/iam/rj-alerts.json` to make the topics and alarms (infra/iam/README.md).

| # | Command | Changes | Undo |
|---|---|---|---|
| 1 | by hand: the role, `rj-deploy`'s policy, and `RJ_ALERT_EMAIL=<address>` in `deploy.env` | IAM | "Undo", step 5 |
| 2 | `bash infra/deploy_stacks.sh --apply --box-only` | rj-box: topic `rj-alerts` + its subscription, the six `rj-box-*` alarms. `rj-box-reporter-silent` alarms until step 4 | "Undo", step 5 |
| 3 | by hand: attach `rj-box-metrics` to the box; no restart | the instance's IAM role | "Undo", step 5 |
| 4 | `bash infra/provision_box.sh --env dev --apply` | the reporter, its two units, the timer enabled; one run | "Undo", step 5 |
| 5 | `bash infra/deploy_stacks.sh --apply --edge-only` | rj-edge: health check `rj-alpha-api`, topic `rj-alerts-edge` + subscription, `rj-alpha-api-down` | "Undo", step 5 |

Test an alarm's email path without load: `aws --profile rj cloudwatch set-alarm-state --region us-west-1 --alarm-name
rj-box-cpu-high --state-value ALARM --state-reason test`; the next evaluation puts it back and sends the OK.

## Log rotation (RJ 505)

pm2 writes each brain's output to `/opt/rj/<env>/logs/brain.out.log` and `brain.err.log`, and nothing else rotates
them. provision.sh's `logrotate` step does, for every environment at once (box-wide, like the reporter: either
environment's provisioning installs it):

- **The rule** is `/etc/rj-logrotate.conf` (from `infra/box/rj-logrotate.conf.tmpl`), over
  `/opt/rj/*/logs/brain.out.log` and `brain.err.log`. Each log is rotated once a day (the first run after 00:00 UTC),
  or within the hour once it passes 20 MB. 14 copies are kept, and none older than 14 days. The copies are
  `brain.out.log-YYYYMMDD-HHMMSS`, gzipped except the newest. An empty log is not rotated. Copies belong to
  `ec2-user` (the rule's `su`).
- **The run.** `rj-logrotate.timer` starts `rj-logrotate.service` every hour (Persistent: a run missed while the box
  was down happens at boot). It runs `logrotate --state /var/lib/logrotate/rj-logrotate.status /etc/rj-logrotate.conf`.
  The box's own daily `logrotate.timer` and `/etc/logrotate.d/` are left alone, and never read this rule.
- **pm2 keeps writing** with the rule's `copytruncate`: the log is copied, then emptied in place. pm2 opens its logs in
  append mode and keeps them open, so there is no restart and no `pm2 reloadLogs`. pm2's own logrotate template does
  the same. The cost is the lines written between the copy and the truncate. In the test, at ~370 lines/s, rotating a
  21 MB log lost 6-8 lines (~20 ms) and a small one 0-1. At alpha's ~0.3 lines/s (before RJ 510) that is about never.
- **Why these numbers.** On 2026-10-20 alpha's out log grew ~1.1 MB a day, 99.8% of it Route 53's health check
  (`GET / 200`), and dev's ~20 KB a day; the err logs were empty. Since RJ 510 the brain does not log a check it
  passed; the rest of alpha's log was ~3 KB a day. So a normal day rotates by date, and only a flood rotates by size.
  14 days covers two weekends of playtests. The worst case is about 15 x 20 MB per log before gzip: ~1.2 GB for all
  four logs even if none compressed, against the box's 20 GB free.
- **Not pm2-logrotate.** It is a pm2 module: a Node process that stays resident (tens of MB on a 949 MB box), installed
  from npm by `pm2 install`. logrotate is AL2023's own (the step installs it with dnf if missing) and costs nothing
  between runs.
- **Not in the rule.** Game servers' logs (`logs/servers/`), which the brain caps itself (`src/match/host.js`:
  5 MB x 200 files, 7 days), and pm2's own `~/.pm2/pm2.log` (a few KB a day).

On the box:

```
systemctl list-timers rj-logrotate.timer                     # the last and the next run
journalctl -u rj-logrotate -n 20 -o cat                      # each run's start and finish; logrotate prints only failures
ls -la /opt/rj/*/logs/                                       # the live logs and their copies
sudo cat /var/lib/logrotate/rj-logrotate.status              # when each log last rotated
sudo logrotate -d --state /var/lib/logrotate/rj-logrotate.status /etc/rj-logrotate.conf   # what the next run would do; changes nothing
zgrep -h '<text>' /opt/rj/dev/logs/brain.out.log*            # search the live log and every copy
```

`pm2 logs` reads only the live file. `infra/test/provision_logrotate.sh` tests the step, the rule and pm2's file
handles in Docker on the box's release.

| # | Command | Changes | Undo |
|---|---|---|---|
| 1 | `bash infra/provision_box.sh --env dev` | nothing (plan: what the rule covers, the rule and both units to write, the timer to enable) | -- |
| 2 | `bash infra/provision_box.sh --env dev --apply` | logrotate if missing; `/etc/rj-logrotate.conf`, `rj-logrotate.service` + `.timer`, the timer enabled; one run, which records every log and rotates none under 20 MB. As every deploy, it also moves dev's brain to that commit | "Undo", step 6 |

## Push keys (RJ 497)

The keys a brain sends notifications with: the Firebase service account's JSON (Android) and Apple's .p8 (iOS). They are
in no repo, no config document and no chat; keep the Mac's copies in `~/.config/rift-jumpers/`.

| # | Command | Changes | Undo |
|---|---|---|---|
| 1 | `bash infra/push_keys.sh --env dev --fcm <key.json>` | nothing (plan: the file, the `.env` names, the restart) | -- |
| 2 | `bash infra/push_keys.sh --env dev --fcm <key.json> --apply` | `/opt/rj/dev/keys/fcm.json` (600, in a 700 directory, the brain's user's); `FCM_KEY_FILE` in the brain's `.env`; restarts **`rift-brain-dev` alone**, if it runs code with `src/push/`, and shows its `[push]` lines | below |

iOS's is `--apns <AuthKey.p8> --apns-key-id <id> --apns-team-id <id>`, with `--fcm` or alone; a provider not named is left
as it is. The same command with a new key replaces the old one, and with the same key changes nothing. The key is checked
on the Mac first, as the brain will read it, and travels over SSH's stdin. Nothing is sent to anyone until `flags.push`
is on in the config document as well.

A run that is cut off (SSH dropped, or the brain did not come back up) is finished by the same command again, or by either
provider's: `/opt/rj/<env>/keys/.restart-pending` is there from the first change until the brain has answered after its
restart, and while it is there a run restarts the brain even with nothing else to do. A copy of a key that was sent and
never put in place (`keys/.fcm.json.new`, `keys/.apns.p8.new`; 600) is named by the plan and removed by the next `--apply`.

**Undo:** `flags.push` off stops every push. To take a key off the box, delete the file under `/opt/rj/<env>/keys/` and its
lines from `/opt/rj/<env>/brain/.env`, then `pm2 restart rift-brain-<env>`; revoke it at Google or Apple if it leaked.

## Undo

Until cutover (spec 7a) nothing here touches the legacy brain, `rift_brain`, its binary, TCP 3000 or
UDP 8080-8085, and today's builds never read any of it. Newest first:

7. **The invite link site** (RJ 458; "The invite link site"). Remove the `Join*` resources and outputs, and the
   `JoinSubdomain` parameter, from `rj-edge.yaml` and re-run `deploy_stacks.sh --edge-only --apply`: the distribution,
   its function, headers policy, certificate and records go; the bucket stays (Retain), emptied and deleted by hand as
   step 1 says. Links then stop resolving, so App Links and universal links stop verifying: a phone opens a link in
   the browser, which finds nothing.
6. **Log rotation** (RJ 505; "Log rotation (RJ 505)"), on the box. The copies already made stay (`rm
   /opt/rj/*/logs/brain.*.log-*` removes them), and logrotate itself is the system's: leave it.
   ```
   sudo systemctl disable --now rj-logrotate.timer
   sudo rm -f /etc/systemd/system/rj-logrotate.service /etc/systemd/system/rj-logrotate.timer /etc/rj-logrotate.conf /var/lib/logrotate/rj-logrotate.status
   sudo systemctl daemon-reload
   ```
5. **Monitoring** (RJ 487; "Monitoring"). Remove its resources from `rj-box.yaml` and `rj-edge.yaml` and re-run
   `deploy_stacks.sh --apply` (the topics, subscriptions, alarms and the health check go; nothing else changes). On the
   box:
   ```
   sudo systemctl disable --now rj-metrics.timer
   sudo rm -f /etc/systemd/system/rj-metrics.service /etc/systemd/system/rj-metrics.timer /usr/local/bin/rj-report-metrics
   sudo systemctl daemon-reload
   ```
   Then in the console: EC2 -> the instance -> Actions -> Security -> Modify IAM role -> no role; delete the role
   `rj-box-metrics` in IAM, and the inline policy `rj-alerts` on `rj-deploy`. The custom metrics expire by themselves.
4. **Alpha** (its steps 2, 4 and 5), over SSH. Leaves dev and Caddy running:
   ```
   pm2 delete rift-brain-alpha && pm2 save
   sudo rm -f /etc/caddy/sites/alpha.caddy && sudo systemctl reload caddy
   sudo mysql -e "DROP DATABASE rift_brain_alpha; DROP USER 'rift_brain_alpha'@'localhost'; DROP USER 'rift_brain_alpha'@'127.0.0.1';"
   sudo rm -rf /opt/rj/alpha
   ```
   and its document, from the Mac (nothing reads it until a build is pointed at alpha):
   ```
   aws --profile rj s3 rm s3://rj-config-<account>/alpha/client.v1.json
   aws --profile rj cloudfront create-invalidation --distribution-id <id> --paths /alpha/client.v1.json
   ```
3. **The box** (step 6), over SSH (with alpha still up, skip `disable --now caddy`: it serves both):
   ```
   pm2 delete rift-brain-dev && pm2 save
   sudo systemctl disable --now caddy
   sudo mysql -e "DROP DATABASE rift_brain_dev; DROP USER 'rift_brain_dev'@'localhost'; DROP USER 'rift_brain_dev'@'127.0.0.1';"
   sudo rm -rf /opt/rj/dev ~/rj-provision
   # Caddy itself, if wanted:
   sudo rm -rf /etc/caddy /etc/systemd/system/caddy.service /usr/local/bin/caddy /var/lib/caddy && sudo userdel caddy && sudo systemctl daemon-reload
   ```
2. **rj-box** (step 2). Detach the group first (a group still attached cannot be deleted); since RJ 476 the box's other
   group is `rj-legacy`, which replaced launch-wizard-2 (`sg-0c8cb7df1066de873`):
   ```
   aws --profile rj ec2 modify-instance-attribute --region us-west-1 --instance-id <id> --groups <rj-legacy's id>
   aws --profile rj cloudformation delete-stack --region us-west-1 --stack-name rj-box
   ```
1. **rj-edge** (steps 1 and 4): `aws --profile rj cloudformation delete-stack --region us-east-1 --stack-name rj-edge`.
   The bucket is kept (DeletionPolicy Retain); to remove it too, empty every version first
   (`aws s3api list-object-versions` + `delete-objects`, or the console's Empty), then `aws s3api delete-bucket`.
   A later re-deploy of rj-edge needs the bucket gone (its name is fixed).

A change set made by `--changeset` and never executed: `aws cloudformation delete-change-set`, or for a stack that
never existed (REVIEW_IN_PROGRESS) `delete-stack`.

The hosted zone and the domain stay: nothing here created them.

## The cutover, in order (spec 7; RJ 470 wrote it, nobody has run it)

The hard cut from the legacy stack (pm2 `rift-brain` on :3000, database `rift_brain`, the binary
`/home/ec2-user/rift_jumper_multiplayer_server_test.x86_64`, UDP 8080-8085) to dev + alpha. Every step has its undo
beside it. Steps marked **box** run in an SSH session on the box, the rest on the Mac in Rift-Brain; both start with

```
source ~/.config/rift-jumpers/deploy.env
ssh -i "$RJ_DEPLOY_PEM" "$RJ_DEPLOY_HOST"                  # for the box steps
```

**POINT OF NO RETURN: step 4d (`rift_brain` dropped) together with step 5 (a build in external testers' hands).**
Before both have happened every step undoes as written. After them the way back is spec 7a's: restore the archive
(4d's and 4e's undo), re-add the rules (4f's undo), revert the client (`git revert -m 1` of each milestone's merge,
newest first, back to the tag `pre-alpha-infra`, in both repos) and ship a new build.

### 0. Preconditions (read-only)

- Alex's written go-ahead (spec 7a): given 2026-10-09.
- Kyler: the box size (t3.small) and the Elastic IP (4g, 4h). RJ 472: the iOS build path.
- Alpha is ready for testers:
  ```
  curl -s https://config.riftjumpers.space/alpha/client.v1.json      # floors 0, links.store.android/ios filled, maintenance off
  curl -s https://api.riftjumpers.space/v1/stats/columns -H 'X-RJ-Api: 1' -H 'X-RJ-Env: alpha' -H 'X-RJ-Build: 0'   # result ok
  ```
  **box**: `cat /opt/rj/alpha/servers/manifest.json` names the release's wire and fingerprint as `active`
  (else, in Wobble Planet on a clean `main`: `bash deploy_server.sh --env alpha`; undo `--withdraw <N>`).
- **box**: who runs the legacy brain: `pm2 ls` (ec2-user's) or `sudo pm2 ls` (root's). Below says `pm2`; use
  `sudo pm2` throughout step 4 if it is root's.

### 3. The first alpha build

| # | Command | Undo |
|---|---|---|
| 3a | Every drill in Wobble Planet's docs/release-drills.md against dev, recorded in its results table | -- (each drill puts back what it changed) |
| 3b | In Wobble Planet, on a clean `main`: `bash Tools/build_release.sh --platform android --env alpha`, then `--platform ios` | -- (local files) |
| 3c | Upload both to the Play closed testing track and TestFlight, **internal testers (the team) only** | stop the rollout / expire the build |

### 4. Retire the legacy stack

**4a. Record the legacy pm2 entry, then stop it** (**box**). Paths only: the env block holds the database password.
```
mkdir -p ~/legacy-archive && cd ~/legacy-archive
pm2 jlist | node -e 'const a = JSON.parse(require("fs").readFileSync(0)); const p = a.find((x) => x.name === "rift-brain");
  if (!p) { console.error("no rift-brain in this pm2 (try sudo pm2)"); process.exit(1); }
  console.log(JSON.stringify({ name: p.name, script: p.pm2_env.pm_exec_path, cwd: p.pm2_env.pm_cwd, args: p.pm2_env.args || [] }, null, 1));' > pm2-rift-brain.json
cat pm2-rift-brain.json
pm2 stop rift-brain
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/             # 000: nothing answers
```
Undo: `pm2 start rift-brain`.

**4b. Archive it** (**box**): the database after the brain stopped writing, the binary, the checkout (with its `.env`).
```
cd ~/legacy-archive
LEGACY_CWD="$(node -p 'require("./pm2-rift-brain.json").cwd')"
sudo mysqldump --defaults-extra-file=/root/.my.cnf --single-transaction --routines --triggers --events --databases rift_brain | gzip > rift_brain.sql.gz
gunzip -t rift_brain.sql.gz && zcat rift_brain.sql.gz | grep -c 'INSERT INTO `users`'      # > 0
cp /home/ec2-user/rift_jumper_multiplayer_server_test.x86_64 .
tar czf legacy-brain-checkout.tgz -C "$(dirname "$LEGACY_CWD")" "$(basename "$LEGACY_CWD")"
sha256sum pm2-rift-brain.json rift_brain.sql.gz rift_jumper_multiplayer_server_test.x86_64 legacy-brain-checkout.tgz > SHA256SUMS
```
Undo: `rm -rf ~/legacy-archive` (nothing else changed).

**4c. Put the archive in S3 for 90 days** (Mac). A bucket of its own, never the config bucket: CloudFront serves that
one. The archive holds real player data, so the Mac's copy is deleted as soon as S3 has it (README, "Player data
outside production"). If the `rj` profile may not create a bucket, make it in the console with the same settings.
```
ACCOUNT="$(aws --profile rj sts get-caller-identity --query Account --output text)"
BUCKET="rj-archive-$ACCOUNT"
aws --profile rj s3api create-bucket --region us-west-1 --bucket "$BUCKET" --create-bucket-configuration LocationConstraint=us-west-1
aws --profile rj s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws --profile rj s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" \
  --lifecycle-configuration '{"Rules":[{"ID":"legacy-90-days","Status":"Enabled","Filter":{"Prefix":"legacy/"},"Expiration":{"Days":90}}]}'
mkdir -p ~/rj-legacy-archive && scp -i "$RJ_DEPLOY_PEM" "$RJ_DEPLOY_HOST:legacy-archive/*" ~/rj-legacy-archive/
(cd ~/rj-legacy-archive && shasum -a 256 -c SHA256SUMS)
aws --profile rj s3 cp ~/rj-legacy-archive/ "s3://$BUCKET/legacy/$(date -u +%Y-%m-%d)/" --recursive
aws --profile rj s3 ls "s3://$BUCKET/legacy/" --recursive --human-readable            # five files
rm -rf ~/rj-legacy-archive
```
Undo: `aws --profile rj s3 rb "s3://$BUCKET" --force`.

**4d. Drop `rift_brain`** (**box**). Half of the point of no return. After it, `provision_box.sh --env dev
--recopy-db` has nothing to copy.
```
sudo mysql --defaults-extra-file=/root/.my.cnf -e 'SHOW DATABASES'                      # rift_brain, rift_brain_dev, rift_brain_alpha
sudo mysql --defaults-extra-file=/root/.my.cnf -e 'DROP DATABASE rift_brain'
```
Undo (the dump creates the database itself): on the Mac
`aws --profile rj s3 cp "s3://$BUCKET/legacy/<date>/rift_brain.sql.gz" . && scp -i "$RJ_DEPLOY_PEM" rift_brain.sql.gz "$RJ_DEPLOY_HOST:" && rm rift_brain.sql.gz`,
then on the box `zcat ~/rift_brain.sql.gz | sudo mysql --defaults-extra-file=/root/.my.cnf && rm ~/rift_brain.sql.gz`.

**4e. Delete the pm2 app and the binary** (**box**). The legacy checkout stays where it is (it is archived too).
```
pm2 delete rift-brain && pm2 save
rm /home/ec2-user/rift_jumper_multiplayer_server_test.x86_64
rm -rf ~/legacy-archive
```
Undo: copy `rift_jumper_multiplayer_server_test.x86_64` back from the archive to `/home/ec2-user/` (`chmod +x`), and
`pm2 start <script> --name rift-brain --cwd <cwd> && pm2 save` with the two paths from the archive's
`pm2-rift-brain.json` (4d's undo first: it needs its database).

**4f. Close TCP 3000 and UDP 8080-8085** (Mac). They are in the group `rj-legacy` (RJ 476), which also holds SSH:
revoke the two rules, not the group. Check the first command's output: if a rule's CIDR is not `0.0.0.0/0` (or it has
an IPv6 range), write the revoke to match it.
```
SG="$(aws --profile rj ec2 describe-security-groups --region us-west-1 --filters Name=group-name,Values=rj-legacy --query 'SecurityGroups[0].GroupId' --output text)"
aws --profile rj ec2 describe-security-groups --region us-west-1 --group-ids "$SG" --query 'SecurityGroups[0].IpPermissions'
aws --profile rj ec2 revoke-security-group-ingress --region us-west-1 --group-id "$SG" --ip-permissions \
  'IpProtocol=tcp,FromPort=3000,ToPort=3000,IpRanges=[{CidrIp=0.0.0.0/0}]' 'IpProtocol=udp,FromPort=8080,ToPort=8085,IpRanges=[{CidrIp=0.0.0.0/0}]'
```
Undo: the same `--ip-permissions` with `authorize-security-group-ingress`.

**4g. The Elastic IP** (Mac; Kyler's call). Changes the box's address once, now that no build hardcodes it: both
environments' running matches drop, and the hostnames follow within the A records' TTL (300 s). Do it before 4h, so the
resize keeps the address.
```
INSTANCE_ID="${RJ_INSTANCE_ID:-$(aws --profile rj ec2 describe-instances --region us-west-1 --filters "Name=ip-address,Values=${RJ_DEPLOY_HOST#*@}" --query 'Reservations[0].Instances[0].InstanceId' --output text)}"
ALLOC="$(aws --profile rj ec2 allocate-address --region us-west-1 --domain vpc --tag-specifications 'ResourceType=elastic-ip,Tags=[{Key=Name,Value=rj-box}]' --query AllocationId --output text)"
aws --profile rj ec2 associate-address --region us-west-1 --instance-id "$INSTANCE_ID" --allocation-id "$ALLOC"
aws --profile rj ec2 describe-addresses --region us-west-1 --allocation-ids "$ALLOC" --query 'Addresses[0].PublicIp' --output text
```
Then set `RJ_DEPLOY_HOST=ec2-user@<that IP>` and `RJ_INSTANCE_ID=<the id>` in `deploy.env`, and
`bash infra/deploy_stacks.sh --apply --box-only` (the A records). Check: `dig +short api.riftjumpers.space` is the new IP,
and `curl -s https://api-dev.riftjumpers.space/v1/stats/columns -H 'X-RJ-Api: 1' -H 'X-RJ-Env: dev' -H 'X-RJ-Build: 0'` is ok.
Undo: `aws --profile rj ec2 disassociate-address --region us-west-1 --association-id "$(aws --profile rj ec2 describe-addresses --region us-west-1 --allocation-ids "$ALLOC" --query 'Addresses[0].AssociationId' --output text)"` and
`aws --profile rj ec2 release-address --region us-west-1 --allocation-id "$ALLOC"` (the box gets a new automatic
address), then deploy.env and `deploy_stacks.sh --apply --box-only` again.

**4h. Resize to t3.small** (Mac, or the console; Kyler's call). Both environments are down for the stop/start.
```
aws --profile rj ec2 stop-instances --region us-west-1 --instance-ids "$INSTANCE_ID"
aws --profile rj ec2 wait instance-stopped --region us-west-1 --instance-ids "$INSTANCE_ID"
aws --profile rj ec2 modify-instance-attribute --region us-west-1 --instance-id "$INSTANCE_ID" --instance-type Value=t3.small
aws --profile rj ec2 start-instances --region us-west-1 --instance-ids "$INSTANCE_ID"
```
Then **box**: `pm2 ls` shows `rift-brain-dev` and `rift-brain-alpha` online (if not, `pm2 resurrect`, and
`pm2 startup` so a reboot brings them back), `systemctl is-active caddy`, and the two `curl`s of 4g.
Undo: the same with `Value=t2.micro`.

### 5. Release to external testers

Promote the 3c builds to the closed testing track's testers and TestFlight's external group. **With 4d, this is the
point of no return.** Undo before it: don't. After it: spec 7a's way back, at the top of this section.

From the next release on, spec 7's "Every release after that" and the floor policy apply (Wobble Planet's
docs/backend-ops.md, "The floor policy").

## The box's address

The box has an Elastic IP since 2026-10-11: `54.176.158.209` (`eipalloc-0e6cf817267fe5e0c`), attached in the console,
then `bash infra/deploy_stacks.sh --apply --box-only` moved the A records. It survives a stop/start, so a resize needs
no DNS change. The previous address (54.193.62.212) is released, so builds from before the batch, which hardcoded
it, no longer reach the box. The cutover's step 4g ("The cutover, in order") is therefore already done.

## Remote config

`config/<env>.client.v1.json` is the source; `ops/config/publish.sh <env>` publishes it to
`https://config.riftjumpers.space/<env>/client.v1.json`. `serial` and `published_at` in the source are
placeholders: publish sets them (live serial + 1, now).

```
bash ops/config/publish.sh dev --dry-run      every check, the diff, the commands; writes nothing
bash ops/config/publish.sh dev                publish config/dev.client.v1.json
bash ops/config/rollback.sh dev --list        the published versions, newest first
bash ops/config/rollback.sh dev               the previous version, under a new serial
node ops/config/validate.mjs <file> --env dev just the checks
```

- **Strict.** A published document has every field, of its type and inside the client's clamps (spec 4.5), and no
  field the schema does not know, so a typo cannot publish and then be silently ignored by every client.
  `endpoints.api` must be `https://` on a host ending in `.riftjumpers.space`. A string that looks like a key is
  refused: the document is public.
- **The lock guard.** A change that newly locks builds out -- a raised `min_build` or `min_build_multiplayer` (per
  platform: its own key, then `default`), a raised `min_wire`, or maintenance that becomes `app`-scoped -- is
  refused without `--confirm-lock`, and the refusal names the builds. A platform key overrides `default`, so raising
  `default` alone does not raise a platform written out explicitly; the guard's output shows which floors moved.
- **No lost update.** The upload is conditional on the live object being the one read (S3 `If-Match`); a publish
  that raced another refuses and changes nothing.
- An emergency publish from a working tree must be committed straight after; publish.sh warns when the source
  differs from HEAD, and rollback.sh prints how the source in git differs from what is now live.

`--local-root <dir>` stands a directory in for S3 and CloudFront (no AWS call): `npm test` drives both scripts
that way.

## The invite link site (RJ 458)

`https://join.riftjumpers.space/<id>` (alpha) and `/dev/<id>` (dev) are invite links (Wobble Planet
`specs/invite-links.md`, section 5). With the game installed, Android (App Links) and iOS (universal links) open the
game; without it, the link opens one static page, which reads the id from its path, asks the environment's brain
who sent it (`GET /v1/invites/:id`, README "Invite links (RJ 458)"), and shows that platform's way in.

- **The stack.** `rj-edge.yaml` serves `join.<domain>` on config's pattern: its own certificate, private bucket
  (`rj-join-<account>`, versioned, Retain), OAC, distribution and alias records, plus a CloudFront Function that answers
  every path with `index.html` except `/.well-known/*`, `/assets/*` and `/robots.txt`, and a response headers policy
  (HSTS, nosniff, no framing, `Referrer-Policy: no-referrer`, since the invite id is in the path). Deploy it with
  `bash infra/deploy_stacks.sh --edge-only` (plan), `--changeset`, then `--apply`. The certificate's DNS validation
  and the distribution take 5-20 minutes, as config's did.
- **The source.** `web/join/site.json` holds every value the site needs, and `null` for one not known yet (today: the
  iOS Team ID and both bundle ids, the TestFlight public link, and the optional upload key). `web/join/build.mjs` makes
  the page (`index.template.html`, with a CSP of its inline script's and style's hashes), `.well-known/assetlinks.json`
  (each package with every known SHA-256), `.well-known/apple-app-site-association` (each iOS app with its own paths:
  the dev bundle `/dev/*` only, the release bundle every path but `/dev/*`, so with both installed a link has one
  taker; an app is left out while its bundle id or the Team ID is null), `robots.txt` (nothing to index) and `assets/`
  (the fonts). A null is left out and listed; a malformed value
  stops the build. The page is styled after riftjumpers.space (its `src/styles/rift.css`) and serves its own fonts.
- **Publishing.** `bash ops/join/publish.sh --dry-run` builds it and prints every file with its type and the
  commands; `bash ops/join/publish.sh` uploads each file with `put-object` and that type (both `.well-known` files as
  `application/json`: the association file has no extension, so nothing could guess it), the fonts first and
  `index.html` last, invalidates `/*`, and fetches back both `.well-known` files (bytes and type) and an invite path.
  It deletes nothing: a file dropped from `web/join` stays in the bucket until removed by hand.
- **Checking it live,** after a publish:
  ```
  curl -sI https://join.riftjumpers.space/.well-known/assetlinks.json | grep -i content-type   # application/json
  curl -s "https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://join.riftjumpers.space&relation=delegate_permission/common.handle_all_urls"
  ```
  and on a handset with the build installed: `adb shell pm get-app-links com.riftjumpers.game.dev` says `verified`.
- **The keys.** Android verifies a package against the SHA-256 of the certificate that signed the installed APK: Play
  installs are signed with Play's app-signing key (in `site.json`); a dev APK with the debug keystore of the Mac that
  built it (Alex's is in `site.json`; a dev APK built anywhere else needs that machine's added, from
  `keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey -storepass android`).
- **The brain's side.** `JOIN_URL_BASE` builds each invite's url and `JOIN_PAGE_ORIGINS` is the lookup's CORS origin;
  both default to this site (README, "Invite links (RJ 458)").
