'use strict';
// RJ 497: infra/push_keys.sh and its box half, against stand-ins for ssh (the remote command runs here, in a directory
// laid out as the box's), pm2 and curl. No box, no network, throwaway keys. The plan changes nothing; --apply leaves
// each key readable by its owner alone, the .env's other lines as they were, and one restart; again changes nothing; a
// run that was cut off, wherever it was, is finished by the next; a bad key never leaves the Mac; and nothing printed,
// and no argument, carries a byte of a key.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadEnv } = require('../src/config/env');
const { loadFcmKey, loadApnsKey } = require('../src/push/keys');

const SCRIPT = path.join(__dirname, '..', 'infra', 'push_keys.sh');
// STUB_TRUNCATE: the staged file of that name arrives cut. STUB_DROP: the connection for a command with that in it fails.
// STUB_FAIL: that program fails (pm2: its restart; mv: onto the .env).
const STUBS = {
  ssh: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_DIR/ssh.log"
[ -z "\${STUB_TRUNCATE:-}" ] || case "\${!#}" in *"cat > "*"$STUB_TRUNCATE.new") head -c 100 | bash -c "\${!#}"; exit ;; esac
[ -z "\${STUB_DROP:-}" ] || case "\${!#}" in *"$STUB_DROP"*) echo "Connection reset" >&2; exit 255 ;; esac
exec bash -c "\${!#}"
`,
  pm2: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$STUB_DIR/pm2.log"
[ "$1 \${STUB_FAIL:-}" != "restart pm2" ] || exit 1
[ "$1" != logs ] || echo "0|rift-brain | [push] keys for apns and fcm; flags.push is false"
`,
  curl: '#!/usr/bin/env bash\n[ "${STUB_FAIL:-}" != curl ]\n',
  mv: '#!/usr/bin/env bash\n[ "${STUB_FAIL:-} ${3##*/}" != "mv .env" ] && exec /bin/mv "$@"\n',
  sleep: '#!/usr/bin/env bash\nexit 0\n',
};
const DOTENV = 'ENV=dev\n# a comment\nPUBLIC_PORT=3001\nMYSQL_PASSWORD=not-to-be-printed\nLAST=1';
const pkcs8 = (k) => k.privateKey.export({ type: 'pkcs8', format: 'pem' });
const FCM = JSON.stringify({
  type: 'service_account', project_id: 'fake-project', private_key_id: 'k1', client_email: 'brain@example.test',
  private_key: pkcs8(crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })), token_uri: 'https://oauth2.example.test/token',
});
const P8 = pkcs8(crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }));
const IDS = ['--apns-key-id', 'ABCDE12345', '--apns-team-id', 'TEAM123456'];

function setup(t, { pushCode = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rj-push-keys-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...p) => path.join(dir, ...p);
  fs.mkdirSync(at('bin'));
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(at('bin', name), body, { mode: 0o755 });
  fs.mkdirSync(at('box', 'dev', 'brain', 'src', 'push'), { recursive: true });
  if (pushCode) fs.writeFileSync(at('box', 'dev', 'brain', 'src', 'push', 'index.js'), '');
  fs.writeFileSync(at('box', 'dev', 'brain', '.env'), DOTENV, { mode: 0o600 });
  fs.writeFileSync(at('pem'), '');
  fs.writeFileSync(at('deploy.env'), `RJ_DEPLOY_PEM=${at('pem')}\nRJ_DEPLOY_HOST=user@box.example.test\n`);
  fs.writeFileSync(at('my key.json'), FCM);
  fs.writeFileSync(at('my.p8'), P8);
  const log = (name) => (fs.existsSync(at(`${name}.log`)) ? fs.readFileSync(at(`${name}.log`), 'utf8') : '');
  const run = (args, env = {}) => {
    const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: {
      ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, STUB_DIR: dir, RJ_ROOT: at('box'), RJ_DEPLOY_ENV_FILE: at('deploy.env'), ...env,
    } });
    const out = r.stdout + r.stderr;
    for (const secret of [...FCM.match(/[A-Za-z0-9+/]{40,}/g), ...P8.match(/[A-Za-z0-9+/]{40,}/g), 'brain@example.test', 'not-to-be-printed']) {
      assert.ok(!out.includes(secret) && !log('ssh').includes(secret), 'a secret was printed, or passed as an argument');
    }
    return { status: r.status, out };
  };
  const dotenv = () => fs.readFileSync(at('box', 'dev', 'brain', '.env'), 'utf8');
  const mode = (...p) => (fs.statSync(at('box', 'dev', ...p)).mode & 0o777).toString(8);
  return { at, run, dotenv, mode, log, keys: at('box', 'dev', 'keys') };
}

test('the plan says what would change, and changes nothing; --print does not even connect', (t) => {
  const s = setup(t);
  const r = s.run(['--env', 'dev', '--fcm', s.at('my key.json')]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /PLAN: Android \(FCM\): write .*\/dev\/keys\/fcm\.json \(600\)/);
  assert.match(r.out, /PLAN: set FCM_KEY_FILE in .*\/\.env/);
  assert.match(r.out, /PLAN: restart rift-brain-dev alone/);
  assert.match(r.out, /done \(plan only\)/);
  assert.deepEqual([s.dotenv(), fs.existsSync(s.keys), s.log('pm2')], [DOTENV, false, '']);
  const before = s.log('ssh');
  const p = s.run(['--env', 'dev', '--fcm', s.at('my key.json'), '--apns', s.at('my.p8'), ...IDS, '--print']);
  assert.equal(p.status, 0, p.out);
  assert.equal(p.out.match(/ ssh /g).length, 4);
  assert.equal(s.log('ssh'), before);
});

test('--apply: both keys 600 in a 700 directory, the .env\'s other lines kept, one restart; again changes nothing', (t) => {
  const s = setup(t);
  const args = ['--env', 'dev', '--fcm', s.at('my key.json'), '--apns', s.at('my.p8'), ...IDS, '--apply'];
  const r = s.run(args);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual([s.mode('keys'), s.mode('keys', 'fcm.json'), s.mode('keys', 'apns.p8'), s.mode('brain', '.env')], ['700', '600', '600', '600']);
  assert.deepEqual(fs.readdirSync(s.keys).sort(), ['apns.p8', 'fcm.json'], 'nothing staged is left');
  assert.deepEqual(fs.readdirSync(s.at('box', 'dev', 'brain')).sort(), ['.env', 'src']);
  assert.equal(s.dotenv(), `${DOTENV}\nFCM_KEY_FILE=${s.keys}/fcm.json\nAPNS_KEY_FILE=${s.keys}/apns.p8\nAPNS_KEY_ID=ABCDE12345\nAPNS_TEAM_ID=TEAM123456\n`);
  assert.deepEqual(s.log('pm2').trim().split('\n'), ['restart rift-brain-dev --update-env', 'logs rift-brain-dev --lines 100 --nostream']);
  assert.match(r.out, /\[push\] keys for apns and fcm/);

  // What the brain makes of it.
  const env = loadEnv({ ...Object.fromEntries(s.dotenv().split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2))),
    MYSQL_HOST: 'x', MYSQL_USER: 'x', MYSQL_DATABASE: 'x', INTERNAL_PORT: '3101', GAME_PORTS: '8100', GAME_HOST: 'x.test', SERVERS_DIR: '/x',
    SESSION_KEY: 'ab'.repeat(32), JOIN_KEY: 'cd'.repeat(32), LOBBY_MASTER_KEY: 'ef'.repeat(32) });
  assert.deepEqual(env.PUSH_WARNINGS, []);
  assert.equal(loadFcmKey(env.PUSH.fcm.keyFile).projectId, 'fake-project');
  assert.ok(loadApnsKey(env.PUSH.apns.keyFile));

  const again = s.run(args);
  assert.equal(again.status, 0, again.out);
  assert.match(again.out, /are as they should be: rift-brain-dev is not restarted/);
  assert.equal(s.log('pm2').match(/restart/g).length, 1);
  assert.deepEqual(fs.readdirSync(s.keys).sort(), ['apns.p8', 'fcm.json']);
});

test('a new key replaces the old one, and the other provider is left alone; a brain without push is not restarted', (t) => {
  const s = setup(t, { pushCode: false });
  assert.equal(s.run(['--env', 'dev', '--apns', s.at('my.p8'), ...IDS, '--apply']).status, 0);
  fs.writeFileSync(s.at('next.p8'), pkcs8(crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })));
  assert.equal(s.run(['--env', 'dev', '--fcm', s.at('my key.json'), '--apply']).status, 0);
  const r = s.run(['--env', 'dev', '--apns', s.at('next.p8'), '--apns-key-id', 'NEWKEY1234', '--apns-team-id', 'TEAM123456', '--apply']);
  assert.match(r.out, /NOTE: the code rift-brain-dev runs has no push yet/);
  assert.equal(fs.readFileSync(path.join(s.keys, 'apns.p8'), 'utf8'), fs.readFileSync(s.at('next.p8'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(s.keys, 'fcm.json'), 'utf8'), FCM);
  assert.deepEqual(s.dotenv().match(/^APNS_KEY_ID=.*$/gm), ['APNS_KEY_ID=NEWKEY1234']);
  assert.equal(s.log('pm2'), '');
});

test('a run that failed after its first change is finished by the next, whichever key that one names: the restart, once', (t) => {
  const fcm = (s) => ['--env', 'dev', '--fcm', s.at('my key.json')];
  const both = (s) => [...fcm(s), '--apns', s.at('my.p8'), ...IDS];
  const restarts = (s) => (s.log('pm2').match(/^restart rift-brain-dev /gm) || []).length;
  for (const [what, args, env, message, old] of [
    ['the .env was not written', fcm, { STUB_FAIL: 'mv' }, /wrote .*fcm\.json/],
    ['a new key, which the .env names already', fcm, { STUB_FAIL: 'pm2' }, /names it already/, true],
    ['pm2 did not restart it', fcm, { STUB_FAIL: 'pm2' }, /set FCM_KEY_FILE/],
    ['it did not come back up', fcm, { STUB_FAIL: 'curl' }, /FAIL: rift-brain-dev does not answer .* Run this again/],
    ['Android was done and iOS cut', both, { STUB_TRUNCATE: 'apns.p8' }, /FAIL: iOS \(APNs\): what arrived is not what was sent/],
  ]) {
    const s = setup(t);
    if (old) {
      fs.writeFileSync(s.at('my key.json'), FCM.replace('fake-project', 'old-project'));
      assert.equal(s.run([...fcm(s), '--apply']).status, 0);
      fs.writeFileSync(s.at('my key.json'), FCM);
    }
    const cut = s.run([...args(s), '--apply'], env);
    assert.notEqual(cut.status, 0, what);
    assert.match(cut.out, message, what);
    assert.match(cut.out, /NOT finished: run the same command again/, what);
    assert.deepEqual(fs.readdirSync(s.keys).sort(), ['.restart-pending', 'fcm.json'], what);
    assert.deepEqual(fs.readdirSync(s.at('box', 'dev', 'brain')).sort(), ['.env', 'src'], what);
    const before = [s.dotenv(), restarts(s)];

    // Android's key alone is named from here on, and is in place already.
    const plan = s.run(fcm(s));
    assert.equal(plan.status, 0, plan.out);
    assert.match(plan.out, /an earlier run changed a key or .* never saw rift-brain-dev come back/, what);
    assert.match(plan.out, /PLAN: restart rift-brain-dev alone/, what);
    assert.deepEqual([[s.dotenv(), restarts(s)], fs.existsSync(path.join(s.keys, '.restart-pending'))], [before, true], what);

    const again = s.run([...fcm(s), '--apply']);
    assert.equal(again.status, 0, again.out);
    assert.match(again.out, /restarted rift-brain-dev/, what);
    assert.deepEqual([restarts(s), fs.readdirSync(s.keys), s.dotenv()], [before[1] + 1, ['fcm.json'], `${DOTENV}\nFCM_KEY_FILE=${s.keys}/fcm.json\n`], what);
    assert.match(s.run([...fcm(s), '--apply']).out, /rift-brain-dev is not restarted/, what);
    assert.equal(restarts(s), before[1] + 1, what);
  }
});

test('SSH gone between a key\'s copy and the rest: the plan names the copy, the next --apply removes it, the other provider\'s too', (t) => {
  const s = setup(t);
  const fcm = ['--env', 'dev', '--fcm', s.at('my key.json')];
  const apns = ['--env', 'dev', '--apns', s.at('my.p8'), ...IDS];
  const copy = path.join(s.keys, '.fcm.json.new');
  const drop = () => {
    const r = s.run([...fcm, '--apply'], { STUB_DROP: '--apply' });
    assert.equal(r.status, 255, r.out);
    assert.match(r.out, /NOT finished: run the same command again\. A copy of a key may be left on the box/);
    assert.deepEqual([fs.readdirSync(s.keys), s.mode('keys', '.fcm.json.new'), s.log('pm2')], [['.fcm.json.new'], '600', '']);
  };
  drop();
  for (const args of [fcm, apns]) {
    const plan = s.run(args);
    assert.equal(plan.status, 0, plan.out);
    assert.ok(plan.out.includes(`PLAN: remove ${copy}`), plan.out);
    assert.ok(fs.existsSync(copy));
  }
  const other = s.run([...apns, '--apply']);
  assert.equal(other.status, 0, other.out);
  assert.ok(other.out.includes(`removed ${copy}`), other.out);
  assert.deepEqual(fs.readdirSync(s.keys), ['apns.p8']);

  fs.rmSync(path.join(s.keys, 'apns.p8'));
  fs.rmSync(s.at('pm2.log'));
  drop();
  const same = s.run([...fcm, '--apply']);
  assert.equal(same.status, 0, same.out);
  assert.match(same.out, /restarted rift-brain-dev/);
  assert.deepEqual(fs.readdirSync(s.keys), ['fcm.json']);
});

test('refused: a bad key before any SSH; the wrong environment, a readable directory or a cut transfer on the box', (t) => {
  const s = setup(t);
  fs.writeFileSync(s.at('bad.json'), FCM.slice(0, 900));
  fs.writeFileSync(s.at('plain.json'), FCM.replace('https://', 'http://'));
  for (const [args, status, message] of [
    [['--env', 'dev', '--fcm', s.at('bad.json')], 1, "the --fcm file is not a service account's JSON key"],
    [['--env', 'dev', '--fcm', s.at('plain.json')], 1, 'the --fcm file has a token_uri that is not https'],
    [['--env', 'dev', '--fcm', s.at('none.json')], 1, 'the --fcm file cannot be read'],
    [['--env', 'dev', '--apns', s.at('my key.json'), ...IDS], 1, 'the --apns file holds no EC private key'],
    [['--env', 'dev', '--apns', s.at('my.p8')], 2, 'go together'],
    [['--env', 'dev', '--apns', s.at('my.p8'), '--apns-key-id', 'x; id', '--apns-team-id', 'TEAM123456'], 2, '10 capital letters'],
    [['--env', 'dev'], 2, '--fcm <file>, --apns <file> or both'], [['--env', 'prod', '--fcm', s.at('my key.json')], 2, '--env dev|alpha'],
  ]) {
    const r = s.run([...args, '--apply']);
    assert.equal(r.status, status, r.out);
    assert.ok(r.out.includes(message), r.out);
  }
  assert.equal(s.log('ssh'), '');

  const args = ['--fcm', s.at('my key.json'), '--apply'];
  assert.match(s.run(['--env', 'alpha', ...args]).out, /FAIL: no .*\/alpha\/brain\/\.env/);
  const cut = s.run(['--env', 'dev', ...args], { STUB_TRUNCATE: 'fcm.json' });
  assert.equal(cut.status, 1);
  assert.match(cut.out, /FAIL: Android \(FCM\): what arrived is not what was sent/);
  assert.deepEqual([fs.readdirSync(s.keys), s.dotenv(), s.log('pm2')], [[], DOTENV, '']);
  fs.rmdirSync(s.keys);
  fs.mkdirSync(s.keys, { mode: 0o755 });
  assert.match(s.run(['--env', 'dev', ...args]).out, /FAIL: .*\/keys is drwxr-xr-x, not drwx------/);
  assert.deepEqual(fs.readdirSync(s.keys), []);
  fs.writeFileSync(s.at('box', 'dev', 'brain', '.env'), 'ENV=alpha\n');
  assert.match(s.run(['--env', 'dev', ...args]).out, /FAIL: .* does not say ENV=dev/);
});
