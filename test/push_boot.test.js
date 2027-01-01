'use strict';
// RJ 497, the push parts as the brain puts them together (src/app.js createPublicSide(), which main() runs): from the
// environment, its two key files included, to a fake FCM and a fake APNs, over HTTP. What the parts do is the other push
// tests'; here, that each is given to the others: the keys, the ids and the URLs to the senders, the push object to the
// hub and to the routes, a dead address to the hub, and one tag a pair. Only the stores are the tests' own.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http2 = require('http2');
const https = require('https');
const os = require('os');
const path = require('path');
const { createPublicSide } = require('../src/app');
const { loadEnv } = require('../src/config/env');
const { createRemoteConfig } = require('../src/config/remote');
const { signSession } = require('../src/auth/tokens');
const { createTagger } = require('../src/push');
const { SESSION_KEY, FP_A, makeRegistry, quietLogger } = require('./match_fixture');
const { fakeFriends } = require('./friends_fixture');
const { fakePushStore, clockTimers, lineLogger } = require('./push_fixture');
const { startFakeFcm } = require('./fake_fcm');
const { startFakeApns } = require('./fake_apns');

const RAW = {
  MYSQL_HOST: 'localhost', MYSQL_USER: 'rb', MYSQL_PASSWORD: 'pw', MYSQL_DATABASE: 'rift_brain', ENV: 'dev', PUBLIC_PORT: '3001',
  INTERNAL_PORT: '3101', GAME_PORTS: '8100-8104', SESSION_KEY, JOIN_KEY: 'cd'.repeat(32), LOBBY_MASTER_KEY: 'ef'.repeat(32),
  GAME_HOST: 'play.example.com', SERVERS_DIR: '/opt/rj/dev/servers',
};
const FID = 'fid-Secret_1:x';
const DEVICE = 'ab12cd34';

// A URL that is not passed on would be the real service's: no test may reach one, however it fails.
function onlyThisMachine(t) {
  t.mock.method(https, 'request', () => { throw new Error('an https request in a test'); });
  const connect = http2.connect;
  t.mock.method(http2, 'connect', (url, ...a) => {
    if (!String(url).startsWith('http://127.0.0.1:')) throw new Error('a connection off this machine in a test');
    return connect(url, ...a);
  });
}

// 7 and 9 are friends of 8, who has two phones.
async function boot(t) {
  onlyThisMachine(t);
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, () => {});
  const m = makeRegistry({ logger: quietLogger() });
  Object.assign(m.view.flags, { push: true });
  const now = () => m.clock.t;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rj497-boot-'));
  const files = { fcm: path.join(dir, 'fcm.json'), apns: path.join(dir, 'apns.p8') };
  const [fcm, apns] = [await startFakeFcm({ now, keyOut: files.fcm }), await startFakeApns({ now })];
  fs.writeFileSync(files.apns, apns.pem);
  const env = loadEnv({
    ...RAW, FCM_KEY_FILE: files.fcm, FCM_URL: fcm.url, APNS_KEY_FILE: files.apns, APNS_KEY_ID: apns.key.keyId,
    APNS_TEAM_ID: apns.key.teamId, APNS_URL: apns.url,
  });
  const remote = createRemoteConfig({ env: 'dev', url: null });
  remote._set(m.view);
  const friends = fakeFriends({ 7: { username: 'nova' }, 8: { username: 'vega' }, 9: { username: 'rigel' } });
  friends.befriend(7, 8);
  friends.befriend(9, 8);
  const store = fakePushStore(friends);
  const timers = clockTimers(m.clock);
  const logger = lineLogger();
  const { app, social } = createPublicSide({ env, remote, config: () => remote.current(), match: m.reg }, {
    push: { store, now, timers, logger },
    hub: { store: friends, now, timers, logger: quietLogger(), epoch: 'test' },
    v1: { now, friendStore: friends, accountStore: friends, pushStore: store },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await Promise.all([fcm.close(), apns.close()]);
    fs.rmSync(dir, { recursive: true });
  });
  const call = async (uid, method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method, body: body && JSON.stringify(body),
      headers: {
        'X-RJ-Api': '1', 'X-RJ-Build': '29612345', 'X-RJ-Wire': '17', 'X-RJ-Wire-Fp': FP_A, 'X-RJ-Env': 'dev',
        'X-RJ-Platform': 'android', 'X-RJ-Install': `install-${uid}`, 'Content-Type': 'application/json',
        Authorization: `Bearer ${signSession({ uid, env: 'dev', nowSec: Math.floor(m.clock.t / 1000), keyHex: SESSION_KEY }).token}`,
      },
    });
    const b = await r.json();
    assert.equal(b.result, 'ok', `${method} ${url}: ${JSON.stringify(b)}; ${logger.lines.join('; ')}`);
    return b.data;
  };
  const until = async (what, fn) => {
    for (let i = 0; i < 400; i++) {
      if (fn()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`never: ${what}; ${logger.lines.join('; ')}`);
  };
  return { fcm, apns, store, timers, logger, social, call, until };
}

test('the boot, from the environment to both phones: registered, invited, notified; a dead address leaves a friend\'s view', async (t) => {
  const { fcm, apns, store, timers, logger, social, call, until } = await boot(t);
  assert.deepEqual(logger.lines, ['info [push] keys for fcm and apns; flags.push is true']);
  for (const [provider, address] of [['fcm', FID], ['apns', DEVICE]]) {
    const { userId, token } = store.addPhone(8);
    await call(8, 'POST', '/v1/me/push', { credential: { user_id: userId, token }, provider, address });
  }
  for (const [i, [from, name]] of [[7, 'nova'], [9, 'rigel']].entries()) {
    const { invite } = await call(from, 'POST', '/v1/friends/8/invite', {});
    assert.equal(invite.expires_in, 120, 'the hub can push');
    await until(`${name}'s push on both phones`, () => fcm.messages.length === i + 1 && apns.pushes.length === i + 1);
    const { status, message } = fcm.messages[i];
    const p = apns.pushes[i];
    assert.deepEqual([status, message.fid, message.notification.title, message.data.invite], [200, FID, name, invite.id]);
    assert.deepEqual([p.status, p.address, p.payload.aps.alert.title, p.payload.invite], [200, DEVICE, name, invite.id]);
    const tag = createTagger(SESSION_KEY)(from, 8);
    assert.deepEqual([message.android.notification.tag, p.headers['apns-collapse-id']], [tag, tag]);
  }

  // 9 may push again, and both phones have lost the app: nothing but the dead addresses wakes 7's poll.
  await timers.advance(2 * 60 * 1000);
  const { version, friends } = await call(7, 'GET', '/v1/me/social');
  assert.equal(friends[0].notify, true);
  let answered = null;
  call(7, 'GET', `/v1/me/social?since=${encodeURIComponent(version)}&wait=25`).then((d) => { answered = d; }, () => {});
  await until('the poll is held', () => social.held.has(7));
  fcm.answer({ status: 404, code: 'UNREGISTERED' });
  apns.answer({ status: 400, reason: 'BadDeviceToken' });
  await call(9, 'POST', '/v1/friends/8/invite', {});
  await until('the poll is answered', () => answered);
  assert.deepEqual(answered.friends, [{ user_id: 8, username: 'vega', presence: 'offline' }]);
});
