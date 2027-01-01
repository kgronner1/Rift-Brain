'use strict';
// RJ 497's settings (Wobble Planet specs/push.md, 2.6): flags.push in both remote config readers and both sources (on for
// dev only), default false, and it needs flags.friends; messages.PUSH_OFF; the push keys' environment variables, each provider on
// its own, where anything half set or unreadable is one warning and never an EnvError.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startPush } = require('../src/app');
const { loadEnv } = require('../src/config/env');
const { pushUrl, loadFcmKey, loadApnsKey } = require('../src/push/keys');
const { lineLogger } = require('./push_fixture');
const { validateDocument, FLAG_NAMES } = require('../src/config/remoteSchema');
const { mergeDocument, defaultView } = require('../src/config/remote');

const good = (env) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `${env}.client.v1.json`), 'utf8'));
const problems = (fn, env = 'dev') => {
  const d = good(env);
  fn(d);
  return validateDocument(d, { env }).problems;
};

test('flags.push: on in dev\'s source, off in alpha\'s and in the compiled defaults', () => {
  assert.ok(FLAG_NAMES.includes('push'));
  for (const [env, on] of [['dev', true], ['alpha', false]]) {
    const d = good(env);
    assert.equal(d.flags.push, on, env);
    assert.deepEqual(validateDocument(d, { env }).problems, [], env);
    assert.equal(defaultView(env).flags.push, false, env);
  }
});

test('flags.push: the strict check requires a boolean; the tolerant reader keeps the default, then the last good value', () => {
  assert.deepEqual(problems((d) => { delete d.flags.push; }), ['flags.push: is missing']);
  assert.match(problems((d) => { d.flags.push = 'yes'; })[0], /^flags\.push: must be true or false/);
  assert.deepEqual(problems((d) => { d.flags.push = true; }), []);

  const old = good('dev');
  delete old.flags.push;
  const a = mergeDocument(defaultView('dev'), old);
  assert.deepEqual([a.rejected, a.view.flags.push], [[], false], 'a document from before RJ 497');
  const next = good('dev');
  next.flags.push = true;
  const b = mergeDocument(a.view, next);
  assert.equal(b.view.flags.push, true);
  next.flags.push = 1;
  const c = mergeDocument(b.view, next);
  assert.deepEqual([c.view.flags.push, c.rejected], [true, ['flags.push: must be true or false']]);
});

// --- the environment ---------------------------------------------------------------------------------------------------

const RAW = {
  MYSQL_HOST: 'localhost', MYSQL_USER: 'rb', MYSQL_PASSWORD: 'pw', MYSQL_DATABASE: 'rift_brain', ENV: 'dev', PUBLIC_PORT: '3001',
  INTERNAL_PORT: '3101', GAME_PORTS: '8100-8104', SESSION_KEY: 'ab'.repeat(32), JOIN_KEY: 'cd'.repeat(32),
  LOBBY_MASTER_KEY: 'ef'.repeat(32), GAME_HOST: 'play.example.com', SERVERS_DIR: '/opt/rj/dev/servers',
};
const APNS = { APNS_KEY_FILE: '/keys/a.p8', APNS_KEY_ID: 'ABCDE12345', APNS_TEAM_ID: 'TEAM123456' };
const read = (extra) => {
  const env = loadEnv({ ...RAW, ...extra });
  return [env.PUSH, [...env.PUSH_WARNINGS]];
};

test('the environment: unset is off, each provider is on its own', () => {
  assert.deepEqual(read({}), [{ fcm: null, apns: null }, []]);
  assert.deepEqual(read({ FCM_KEY_FILE: ' /keys/f.json ' }), [{ fcm: { keyFile: '/keys/f.json' }, apns: null }, []]);
  assert.deepEqual(read({ ...APNS, APNS_URL: 'https://api.example.test/' }), [{ fcm: null, apns: {
    keyFile: '/keys/a.p8', keyId: 'ABCDE12345', teamId: 'TEAM123456', url: 'https://api.example.test',
  } }, []]);
  assert.deepEqual(read({ FCM_URL: 'ftp://nowhere', APNS_URL: 'nonsense' }), [{ fcm: null, apns: null }, []], 'a URL alone sets nothing');
});

test('the environment: half set or malformed is one warning and off, the other provider untouched, no value quoted', () => {
  const fcm = { FCM_KEY_FILE: '/keys/f.json' };
  for (const [extra, warning] of [
    [{ ...APNS, APNS_KEY_ID: '' }, /^APNS_KEY_FILE, APNS_KEY_ID, APNS_TEAM_ID go together, and APNS_KEY_ID is not set: no iOS phone is notified$/],
    [{ APNS_TEAM_ID: 'TEAM123456' }, /and APNS_KEY_FILE, APNS_KEY_ID is not set/],
    [{ ...APNS, APNS_KEY_ID: 'short-one' }, /^APNS_KEY_ID must be 10 capital letters and digits/],
    [{ ...APNS, APNS_KEY_FILE: 'keys/a.p8' }, /^APNS_KEY_FILE must be an absolute path/],
    [{ ...APNS, APNS_URL: 'http://api.example.test' }, /^APNS_URL must be https/],
  ]) {
    const [push, warnings] = read({ ...fcm, ...extra });
    assert.deepEqual([push.apns, push.fcm.keyFile, warnings.length], [null, '/keys/f.json', 1]);
    assert.match(warnings[0], warning);
    assert.doesNotMatch(warnings[0], /short-one|TEAM123456|a\.p8|example/);
  }
  const [push, warnings] = read({ ...APNS, FCM_KEY_FILE: '/keys/f.json', FCM_URL: 'http://localhost:9099' });
  assert.deepEqual([push.fcm, push.apns.keyId, warnings.length], [null, 'ABCDE12345', 1]);
  assert.match(warnings[0], /^FCM_URL must be https \(or http to 127\.0\.0\.1\): no Android phone is notified$/);
});

test('pushUrl: https, or http to 127.0.0.1 alone', () => {
  assert.equal(pushUrl('http://127.0.0.1:9099/'), 'http://127.0.0.1:9099');
  assert.equal(pushUrl('https://oauth2.example.test/token'), 'https://oauth2.example.test/token');
  for (const bad of ['http://localhost:9099', 'http://127.0.0.1.example.test', 'http://10.0.0.1', 'http://[::1]:9099', 'ftp://127.0.0.1',
    'https://user:pw@example.test', 'http://127.0.0.1@example.test', 'https://example.test/?a=1', '', 'x', null]) assert.equal(pushUrl(bad), null, String(bad));
});

// --- the key files -------------------------------------------------------------------------------------------------------

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const ec = (namedCurve) => crypto.generateKeyPairSync('ec', { namedCurve }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const ACCOUNT = {
  type: 'service_account', project_id: 'fake-project', private_key_id: 'k1', private_key: rsa, client_email: 'brain@example.test',
  token_uri: 'http://127.0.0.1:9099/token',
};

function keyFiles(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rj497-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  let n = 0;
  return (content) => {
    const file = path.join(dir, `k${++n}`);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
}

test('the key files: read whole and checked; what is wrong is said without quoting a byte of them', (t) => {
  const file = keyFiles(t);
  const k = loadFcmKey(file(ACCOUNT));
  assert.deepEqual([k.projectId, k.clientEmail, k.keyId, k.tokenUri], ['fake-project', 'brain@example.test', 'k1', 'http://127.0.0.1:9099/token']);
  for (const [bad, message] of [
    ['{"private_key": "TOPSECRET', "is not a service account's JSON key"], ['null', "is not a service account's JSON key"],
    [{ ...ACCOUNT, type: 'authorized_user' }, "is not a service account's JSON key"], [{ ...ACCOUNT, project_id: '' }, "is not a service account's JSON key"],
    [{ ...ACCOUNT, private_key: 'TOPSECRET' }, 'holds no RSA private key'], [{ ...ACCOUNT, private_key: ec('P-256') }, 'holds no RSA private key'],
    [{ ...ACCOUNT, token_uri: 'http://TOPSECRET.example.test/token' }, 'has a token_uri that is not https'],
  ]) assert.throws(() => loadFcmKey(file(bad)), { message });
  assert.equal(loadApnsKey(file(ec('P-256'))).asymmetricKeyType, 'ec');
  for (const [bad, message] of [['TOPSECRET', 'holds no EC private key'], [rsa, 'holds no EC private key'], [ec('P-384'), 'holds no P-256 private key']]) {
    assert.throws(() => loadApnsKey(file(bad)), { message });
  }
  for (const load of [loadFcmKey, loadApnsKey]) assert.throws(() => load('/nowhere/TOPSECRET'), { message: 'cannot be read (ENOENT)' });
});

test('the boot: no key, half a key and an unreadable one leave that provider off with one warning; the brain runs', (t) => {
  const file = keyFiles(t);
  const config = () => ({ flags: { push: true, friends: true } });
  const boot = (extra) => {
    const logger = lineLogger();
    const push = startPush(loadEnv({ ...RAW, ...extra }), config, { logger });
    return [push.providers(), logger.lines.filter((l) => l.startsWith('warn')), logger.lines.at(-1)];
  };
  assert.deepEqual(boot({}), [[], [], 'info [push] no keys: nobody is notified; flags.push is true']);
  const good1 = { FCM_KEY_FILE: file(ACCOUNT) };
  assert.deepEqual(boot(good1), [['fcm'], [], 'info [push] keys for fcm; flags.push is true']);
  assert.deepEqual(boot({ ...good1, ...APNS, APNS_KEY_FILE: file(ec('P-256')) }).slice(0, 2), [['apns', 'fcm'], []]);
  assert.deepEqual(boot({ ...good1, ...APNS }).slice(0, 2), [['fcm'], ['warn [push] APNS_KEY_FILE cannot be read (ENOENT): no iOS phone is notified']]);
  assert.deepEqual(boot({ ...good1, APNS_KEY_ID: 'ABCDE12345' })[1].length, 1);
  assert.deepEqual(boot({ FCM_KEY_FILE: file('{TOPSECRET') }).slice(0, 2), [[], ["warn [push] FCM_KEY_FILE is not a service account's JSON key: no Android phone is notified"]]);
});
