'use strict';
// RJ 497, src/push/ against a fake FCM and a fake APNs (test/fake_fcm.js, test/fake_apns.js, both as strict as the
// contract about what they are sent; Wobble Planet specs/push.md, 2.4) and a fake clock: what is sent; every row of the
// answers' table; the access token and the provider token; what a delayed send looks at again; the one log line a send
// makes, which never names the address, the inviter or a key.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPush, createTagger, BODY } = require('../src/push');
const { createFcm, retryAfterMs } = require('../src/push/fcm');
const { createApns } = require('../src/push/apns');
const { startFakeFcm } = require('./fake_fcm');
const { startFakeApns } = require('./fake_apns');
const { fakeFriends } = require('./friends_fixture');
const { fakePushStore, clockTimers, lineLogger } = require('./push_fixture');
const { SESSION_KEY } = require('./match_fixture');
const { loadFcmKey, loadApnsKey } = require('../src/push/keys');
const fs = require('fs');
const os = require('os');
const path = require('path');

const T0 = Date.UTC(2026, 11, 31, 12, 0, 0);
const [FROM, TO] = [7, 8];
const FID = 'fid-Secret_1:x';
const DEVICE = 'ab12cd34';

async function rig(t, { flags = { push: true, friends: true }, random = () => 0 } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rj497-'));
  const [fcm, apns] = [await startFakeFcm({ now, keyOut: path.join(dir, 'fcm.json') }), await startFakeApns({ now })];
  fs.writeFileSync(path.join(dir, 'apns.p8'), apns.pem);
  const apnsSender = createApns({ key: { ...apns.key, privateKey: loadApnsKey(path.join(dir, 'apns.p8')) }, url: apns.url, now, timeoutMs: 300 });
  t.after(async () => {
    apnsSender.close();
    await Promise.all([fcm.close(), apns.close()]);
    fs.rmSync(dir, { recursive: true });
  });
  const friends = fakeFriends({ [FROM]: { username: 'nova' }, [TO]: { username: 'vega' } });
  const store = fakePushStore(friends);
  const timers = clockTimers(clock);
  const logger = lineLogger();
  const view = { flags };
  const push = createPush({
    config: () => view, store, now, timers, random, logger, tagOf: createTagger(SESSION_KEY),
    senders: { fcm: createFcm({ key: loadFcmKey(path.join(dir, 'fcm.json')), url: fcm.url, now, timeoutMs: 300 }), apns: apnsSender },
  });
  const dropped = [];
  push.onDropped((uids) => dropped.push(...uids));
  const invite = { id: 'inviteid0001', from: FROM, fromName: 'nova', to: TO, expiresAt: T0 + 600 * 1000, live: null };
  invite.live = () => (invite.expiresAt > clock.t ? { expiresAt: invite.expiresAt } : null);
  t.after(() => {
    for (const l of logger.lines) {
      for (const secret of [FID, DEVICE, 'nova', 'PRIVATE', fcm.key.client_email, apns.key.keyId, invite.id]) assert.ok(!l.includes(secret), l);
    }
  });
  return { clock, fcm, apns, friends, store, timers, logger, view, push, dropped, invite };
}

// Runs deliver to its end, <ms> at a time while it waits.
async function finish(r, promise) {
  let done = false;
  promise.then(() => { done = true; });
  for (let i = 0; i < 400 && !done; i++) {
    const next = [...r.timers.pending].sort((a, b) => a.at - b.at)[0];
    if (next) await r.timers.advance(Math.max(0, next.at - r.clock.t));
    else await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(done, 'the push never settled');
}

test('Android: the message is the contract\'s, to the letter; the tag is opaque and the same after a restart', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'fcm', FID);
  r.clock.t += 1500;
  await finish(r, r.push.deliver(r.invite));
  const { message } = r.fcm.messages[0];
  const tag = createTagger(SESSION_KEY)(FROM, TO);
  assert.deepEqual(message, {
    fid: FID, notification: { title: 'nova', body: 'Invited you to play. Tap to join.' }, data: { invite: r.invite.id },
    android: { priority: 'high', ttl: '598s', notification: { channel_id: 'invites', tag } },
  });
  assert.equal(BODY, 'Invited you to play. Tap to join.');
  assert.match(tag, /^[A-Za-z0-9_-]{43}$/);
  const tagOf = createTagger(SESSION_KEY);
  assert.equal(new Set([tag, tagOf(TO, FROM), tagOf(FROM, 9), createTagger('ab'.repeat(32))(FROM, TO)]).size, 4);
  assert.deepEqual(r.logger.lines, ['info [push] user 8 fcm: sent']);
});

test('iOS: the headers and the payload are the contract\'s; one provider token and one connection for many', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'apns', DEVICE);
  await finish(r, r.push.deliver(r.invite));
  const p = r.apns.pushes[0];
  assert.deepEqual(p.payload, {
    aps: { alert: { title: 'nova', body: BODY }, sound: 'default', 'thread-id': 'invites' }, invite: r.invite.id,
  });
  const h = p.headers;
  assert.deepEqual([h[':path'], h['apns-topic'], h['apns-push-type'], h['apns-priority'], h['apns-expiration'], h['apns-collapse-id']],
    [`/3/device/${DEVICE}`, 'com.riftjumpers.game', 'alert', '10', String(T0 / 1000 + 600), createTagger(SESSION_KEY)(FROM, TO)]);
  r.invite.expiresAt += 3600 * 1000;
  r.clock.t += 39 * 60 * 1000;
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.apns.tokens.size, r.apns.connections], [1, 1]);
  r.clock.t += 60 * 1000;
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.apns.tokens.size, r.apns.connections], [2, 1], 'made again after 40 min');
  assert.deepEqual(r.apns.pushes.map((x) => x.status), [200, 200, 200]);
  assert.deepEqual(r.logger.lines, Array(3).fill('info [push] user 8 apns: sent'));
});

test('every phone of the account; not one that is muted, or whose provider is off, or any while a flag is off', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'fcm', FID);
  r.store.addPhone(TO, 'fcm', `${FID}2`);
  r.store.addPhone(TO, 'apns', DEVICE);
  r.store.addPhone(FROM, 'fcm', 'the-inviters-own');
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.fcm.messages.map((m) => m.message.fid).sort(), r.apns.pushes.length], [[FID, `${FID}2`], 1]);
  assert.equal(r.fcm.tokensAsked, 1, 'two sends at once ask for one access token');
  assert.deepEqual(r.push.providers(), ['apns', 'fcm']);
  assert.equal(await r.push.canPush(TO), true);

  for (const flags of [{ push: false, friends: true }, { push: true, friends: false }]) {
    r.view.flags = flags;
    assert.deepEqual([r.push.on(), r.push.providers(), r.push.reaches(['fcm']), await r.push.canPush(TO)], [false, [], false, false]);
    await finish(r, r.push.deliver(r.invite));
  }
  r.view.flags = { push: true, friends: true };
  for (const kind of ['mute', 'block']) {
    r.friends.blocks.set(`${TO}>${FROM}`, { kind });
    assert.equal(await r.push.canPush(TO), true, 'canPush says nothing of it');
    await finish(r, r.push.deliver(r.invite));
  }
  r.friends.blocks.clear();
  r.invite.expiresAt = r.clock.t;
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.fcm.messages.length, r.apns.pushes.length, r.logger.lines.length], [2, 1, 3]);

  const only = createPush({ config: () => r.view, senders: { apns: { send: async () => ({ outcome: 'sent' }) } }, store: r.store, tagOf: () => 't', logger: r.logger });
  assert.deepEqual([only.reaches(['fcm']), only.reaches(['apns', 'fcm']), only.reaches(undefined)], [false, true, false]);
  await only.deliver({ ...r.invite, live: () => ({ expiresAt: T0 }) });
  assert.equal(r.logger.lines.length, 4, 'only the phone it has a key for');
});

test('FCM UNREGISTERED and SENDER_ID_MISMATCH: the address goes, if it is still the one sent to', async (t) => {
  const r = await rig(t);
  const p = r.store.addPhone(TO, 'fcm', FID);
  for (const [status, code] of [[404, 'UNREGISTERED'], [403, 'SENDER_ID_MISMATCH']]) {
    Object.assign(p, { provider: 'fcm', address: FID });
    r.fcm.answer({ status, code });
    await finish(r, r.push.deliver(r.invite));
    assert.equal(p.address, null, code);
    assert.equal(r.logger.lines.at(-1), `info [push] user 8 fcm: ${code} (${status}), its address is dropped`);
  }
  assert.deepEqual(r.dropped, [TO, TO]);
  Object.assign(p, { provider: 'fcm', address: FID });
  r.fcm.answer({ status: 404, code: 'UNREGISTERED' });
  const drop = r.store.dropPushAddress;
  r.store.dropPushAddress = async (d) => {
    p.address = 'registered-meanwhile';
    return drop(d);
  };
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([p.address, r.dropped.length], ['registered-meanwhile', 2]);
  // A bare 404 or 403 says nothing about the phone: a wrong project, or a key without the role.
  r.store.dropPushAddress = drop;
  for (const status of [404, 403]) {
    r.fcm.answer({ status });
    await finish(r, r.push.deliver(r.invite));
  }
  assert.equal(p.address, 'registered-meanwhile');
  assert.deepEqual(r.logger.lines.slice(-2), ['error [push] user 8 fcm: failed, NOT_FOUND (404)', 'error [push] user 8 fcm: failed, PERMISSION_DENIED (403)']);
});

test('APNs BadDeviceToken and DeviceTokenNotForTopic: the address goes; a 410 too, unless it is older than the registration', async (t) => {
  const r = await rig(t);
  const p = r.store.addPhone(TO, 'apns', DEVICE, T0);
  for (const reason of ['BadDeviceToken', 'DeviceTokenNotForTopic']) {
    Object.assign(p, { provider: 'apns', address: DEVICE });
    r.apns.answer({ status: 400, reason });
    await finish(r, r.push.deliver(r.invite));
    assert.equal(p.address, null, reason);
  }
  for (const [reason, timestamp, left] of [
    ['Unregistered', T0 - 1, DEVICE], ['ExpiredToken', T0 - 1, DEVICE], ['Unregistered', T0, null], ['ExpiredToken', T0 + 5, null],
    ['Unregistered', undefined, null],
  ]) {
    Object.assign(p, { provider: 'apns', address: DEVICE, at: T0 });
    r.apns.answer({ status: 410, reason, timestamp });
    await finish(r, r.push.deliver(r.invite));
    assert.equal(p.address, left, `${reason} ${timestamp}`);
  }
  assert.deepEqual(r.dropped, Array(5).fill(TO));
});

test('FCM 500 and 503: again after Retry-After, else after 1, 2 and 4 s with jitter; three times at most', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'fcm', FID);
  r.fcm.answer({ status: 503, code: 'UNAVAILABLE', times: 'always' });
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.timers.waits, r.fcm.messages.length], [[1000, 2000, 4000], 4]);
  assert.equal(r.logger.lines.at(-1), 'warn [push] user 8 fcm: given up, UNAVAILABLE (503)');

  r.fcm.answer({ status: 500, code: 'INTERNAL', times: 2, retry_after: 7 });
  r.timers.waits.length = 0;
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.timers.waits, r.logger.lines.at(-1)], [[7000, 7000], 'info [push] user 8 fcm: sent']);
  assert.equal(r.fcm.messages.at(-1).message.android.ttl, '579s', 'the ttl is what the invite has left by then');

  const j = await rig(t, { random: () => 0.5 });
  j.store.addPhone(TO, 'fcm', FID);
  j.fcm.answer({ status: 503, times: 'always' });
  await finish(j, j.push.deliver(j.invite));
  assert.deepEqual(j.timers.waits, [1250, 2500, 5000]);
  assert.deepEqual([retryAfterMs({ 'retry-after': '12' }, T0), retryAfterMs({ 'retry-after': new Date(T0 + 9000).toUTCString() }, T0),
    retryAfterMs({ 'retry-after': 'soon' }, T0), retryAfterMs({}, T0)], [12000, 9000, null, null]);
});

test('FCM 429: once more, after Retry-After and at least 1 min; a wait longer than an invite is not waited', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'fcm', FID);
  r.fcm.answer({ status: 429, code: 'QUOTA_EXCEEDED', times: 'always' });
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.timers.waits, r.fcm.messages.length], [[60000], 2]);
  for (const [after, waits] of [[5, [60000]], [90, [90000]], [601, []]]) {
    r.timers.waits.length = 0;
    r.fcm.answer({ status: 429, code: 'QUOTA_EXCEEDED', retry_after: after });
    await finish(r, r.push.deliver(r.invite));
    assert.deepEqual(r.timers.waits, waits, String(after));
  }
});

test('APNs 5xx: no retry', async (t) => {
  const r = await rig(t);
  const p = r.store.addPhone(TO, 'apns', DEVICE);
  for (const [status, reason] of [[500, 'InternalServerError'], [503, 'ServiceUnavailable']]) {
    r.apns.answer({ status, reason, times: 9 });
    await finish(r, r.push.deliver(r.invite));
    assert.equal(r.logger.lines.at(-1), `error [push] user 8 apns: failed, ${reason} (${status})`);
  }
  assert.deepEqual([r.apns.pushes.length, r.timers.waits, p.address], [2, [], DEVICE]);
});

test('a connection that breaks, or never answers: once more, on a new one', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'fcm', FID);
  const phone = r.store.addPhone(TO, 'apns', DEVICE);
  r.fcm.answer({ break: true });
  r.apns.answer({ break: true });
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.fcm.messages.map((m) => m.status), r.apns.pushes.length, r.apns.connections], [[0, 200], 1, 2]);
  assert.deepEqual(r.logger.lines.filter((l) => l.endsWith(': sent')).length, 2);

  r.fcm.answer({ break: true, times: 'always' });
  r.apns.answer({ hang: true, times: 9 });
  await finish(r, r.push.deliver(r.invite));
  assert.equal(r.fcm.messages.length, 4);
  assert.equal(r.apns.connections, 3, 'a connection that gave no answer is not used again');
  assert.deepEqual(r.logger.lines.filter((l) => l.includes('given up')).sort(), ['warn [push] user 8 apns: given up, no answer', 'warn [push] user 8 fcm: given up, no answer']);
  assert.equal(phone.address, DEVICE);
  assert.deepEqual(r.timers.waits, []);
});

test('FCM, or its sign-in, that never answers: given up on after the timeout, and once more', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'fcm', FID);
  r.fcm.answer({ on: 'token', hang: true });
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.fcm.tokensAsked, r.fcm.messages.map((m) => m.status)], [2, [200]]);
  assert.deepEqual(r.logger.lines, ['warn [push] user 8 fcm: no answer, once more now', 'info [push] user 8 fcm: sent']);

  r.fcm.answer({ hang: true, times: 'always' });
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual(r.fcm.messages.map((m) => m.status), [200, 0, 0]);
  assert.equal(r.logger.lines.at(-1), 'warn [push] user 8 fcm: given up, no answer');
});

test('APNs: a connection the server is done with, or an idle one, is replaced without costing a push', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'apns', DEVICE);
  await finish(r, r.push.deliver(r.invite));
  await r.apns.goAway();
  await finish(r, r.push.deliver(r.invite));
  assert.deepEqual([r.apns.connections, r.apns.pushes.length, r.logger.lines], [2, 2, Array(2).fill('info [push] user 8 apns: sent')]);

  const idle = createApns({ key: r.apns.key, url: r.apns.url, now: () => r.clock.t, idleMs: 50 });
  const one = { address: DEVICE, title: 'nova', body: BODY, invite: 'x', tag: 'y', expiresAt: r.invite.expiresAt };
  assert.deepEqual(await idle.send(one), { outcome: 'sent' });
  assert.equal(r.apns.open, 2);
  for (let i = 0; i < 100 && r.apns.open > 1; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(r.apns.open, 1, 'closed once idle');
  assert.deepEqual(await idle.send(one), { outcome: 'sent' });
  idle.close();
});

test('anything else is an error in the log, once, and the address stays', async (t) => {
  const r = await rig(t);
  const a = r.store.addPhone(TO, 'fcm', FID);
  for (const [status, code] of [[400, 'INVALID_ARGUMENT'], [401, 'THIRD_PARTY_AUTH_ERROR'], [403, 'PERMISSION_DENIED'], [413, null], [502, null]]) {
    r.fcm.answer({ status, code });
    await finish(r, r.push.deliver(r.invite));
    assert.match(r.logger.lines.at(-1), /^error \[push\] user 8 fcm: failed, /, String(status));
  }
  assert.deepEqual([a.address, r.fcm.messages.length, r.logger.lines.length], [FID, 5, 5]);
  a.provider = null;
  a.address = null;
  const b = r.store.addPhone(TO, 'apns', DEVICE);
  for (const [status, reason] of [[400, 'BadTopic'], [403, 'InvalidProviderToken'], [413, 'PayloadTooLarge'], [429, 'TooManyRequests']]) {
    r.apns.answer({ status, reason });
    await finish(r, r.push.deliver(r.invite));
    assert.equal(r.logger.lines.at(-1), `error [push] user 8 apns: failed, ${reason} (${status})`);
  }
  assert.deepEqual([b.address, r.apns.pushes.length, r.dropped], [DEVICE, 4, []]);
});

test('the access token: kept until 5 min before it expires, asked for again after a 401; its endpoint\'s errors', async (t) => {
  const r = await rig(t);
  const p = r.store.addPhone(TO, 'fcm', FID);
  r.invite.expiresAt += 7200 * 1000;
  const send = () => finish(r, r.push.deliver(r.invite));
  await send();
  r.clock.t += (3599 - 301) * 1000;
  await send();
  assert.equal(r.fcm.tokensAsked, 1);
  r.clock.t += 1000;
  await send();
  assert.equal(r.fcm.tokensAsked, 2);
  r.fcm.expireTokens();
  await send();
  assert.match(r.logger.lines.at(-1), /^error .* failed, THIRD_PARTY_AUTH_ERROR \(401\)$/);
  await send();
  assert.deepEqual([r.fcm.tokensAsked, r.logger.lines.at(-1)], [3, 'info [push] user 8 fcm: sent']);

  const before = r.fcm.messages.length;
  r.fcm.expireTokens();
  await send();
  for (const [how, waits, last] of [
    [{ status: 503, times: 1 }, [1000], 'info [push] user 8 fcm: sent'],
    [{ status: 400, code: 'invalid_grant' }, [], 'error [push] user 8 fcm: failed, sign-in invalid_grant (400)'],
    [{ break: true }, [], 'info [push] user 8 fcm: sent'],
  ]) {
    r.timers.waits.length = 0;
    r.clock.t += 3600 * 1000;
    r.invite.expiresAt = r.clock.t + 600 * 1000;
    r.fcm.answer({ on: 'token', ...how });
    await send();
    assert.deepEqual([r.timers.waits, r.logger.lines.at(-1)], [waits, last], JSON.stringify(how));
  }
  assert.deepEqual([p.address, r.fcm.messages.length], [FID, before + 3]);
});

test('every send looks again first, once signed in: the invite gone or heard, a mute, a logout, the address off or replaced, the flag off', async (t) => {
  const changes = {
    'the invite is no longer live': (r) => { r.invite.live = () => null; },
    'the friend muted the inviter': (r) => { r.friends.blocks.set(`${TO}>${FROM}`, { kind: 'mute' }); },
    'the friend blocked the inviter': (r) => { r.friends.blocks.set(`${TO}>${FROM}`, { kind: 'block' }); },
    'notifications went off': (r) => { Object.assign(r.store.phones[0], { provider: null, address: null }); },
    'another address': (r) => { r.store.phones[0].address = 'another'; },
    'the credential was revoked': (r) => { r.store.revoke({ userId: TO, token: r.store.phones[0].token }); },
    'the flag went off': (r) => { r.view.flags = { push: false, friends: true }; },
  };
  const until = async (fn) => { while (!fn()) await new Promise((resolve) => setTimeout(resolve, 5)); };
  // Each starts a push and stops while it waits: {p, go (ends the wait), before (the messages by then)}.
  const waits = {
    'the first send, for its sign-in': async (r) => {
      let go;
      r.fcm.answer({ on: 'token', until: new Promise((resolve) => { go = resolve; }) });
      const p = r.push.deliver(r.invite);
      await until(() => r.fcm.tokensAsked === 1);
      return { p, go, before: 0 };
    },
    'a retry, for its time': async (r) => {
      r.fcm.answer({ status: 503, code: 'UNAVAILABLE' });
      const p = r.push.deliver(r.invite);
      await until(() => r.timers.pending.size);
      return { p, go() {}, before: 1 };
    },
    'a retry, for its sign-in': async (r) => {
      r.invite.expiresAt += 3600 * 1000;
      await finish(r, r.push.deliver(r.invite));
      r.clock.t += (3599 - 301) * 1000;
      r.fcm.answer({ status: 503, code: 'UNAVAILABLE', retry_after: 10 });
      const p = r.push.deliver(r.invite);
      await until(() => r.timers.pending.size);
      let go;
      r.fcm.answer({ on: 'token', until: new Promise((resolve) => { go = resolve; }) });
      await r.timers.advance(10 * 1000);
      await until(() => r.fcm.tokensAsked === 2);
      return { p, go, before: 2 };
    },
  };
  for (const [when, wait] of Object.entries(waits)) {
    for (const [what, change] of Object.entries({ nothing: () => {}, ...changes })) {
      const r = await rig(t);
      r.store.addPhone(TO, 'fcm', FID);
      const { p, go, before } = await wait(r);
      assert.equal(r.fcm.messages.length, before, when);
      change(r);
      go();
      await finish(r, p);
      assert.equal(r.fcm.messages.length, before + (what === 'nothing' ? 1 : 0), `${when}: ${what}`);
    }
  }
});

test('a store that fails, or a sender that throws, is a log line and nothing more', async (t) => {
  const r = await rig(t);
  r.store.addPhone(TO, 'fcm', FID);
  const read = r.store.pushPhones;
  r.store.pushPhones = async () => { throw new Error('the database is away'); };
  await r.push.deliver(r.invite);
  r.store.pushPhones = read;
  r.store.pushProviders = async () => { throw new Error('the database is away'); };
  assert.equal(await r.push.canPush(TO), false);
  const throwing = createPush({
    config: () => r.view, store: r.store, logger: r.logger, tagOf: () => 't',
    senders: { fcm: { send: async () => { throw Object.assign(new Error(`bad ${FID}`), { code: 'ERR_X' }); } } },
  });
  await throwing.deliver({ ...r.invite, live: () => ({ expiresAt: T0 }) });
  assert.deepEqual(r.logger.lines, [
    'error [push] user 8: not sent: the database is away', "error [push] reading user 8's phones failed: the database is away",
    'error [push] user 8 fcm: failed, ERR_X',
  ]);
});
