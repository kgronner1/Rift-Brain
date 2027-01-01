'use strict';
// A phone's address for push notifications (RJ 497; Wobble Planet specs/push.md, 2.1):
//   POST /v1/me/push      🔒 {credential: {user_id, token}, provider: "fcm" | "apns", address} -> {}
//   POST /v1/me/push/off     {credential: {user_id, token}}                                   -> {}
// Neither is a multiplayer route. The address belongs to the credential (one user_credentials row per phone;
// storage/push.js), which the session does not name, so both calls carry it.
//
// POST /v1/me/push, in order: the session; VALIDATION "Notifications are off right now." (config messages.PUSH_OFF
// overrides the text) while flags.push or flags.friends is false; VALIDATION for a credential, provider or address that
// does not read; PUSH_OFF's VALIDATION while this brain has no key for that provider; AUTH_INVALID when the account is
// gone, ACCOUNT_REQUIRED for a guest; RATE_LIMITED past REGISTERS_PER_HOUR (push-uid); AUTH_INVALID unless the
// credential is a live one of the session's account. ok {}: the address is on that credential, in place of any it had,
// and on no other. An apns address is kept in lowercase, however it was sent.
//
// POST /v1/me/push/off is authenticated by the credential alone, as POST /v1/session/revoke is (it works once the
// session has lapsed; a bearer is ignored): VALIDATION for one that cannot be read, RATE_LIMITED per credential
// (restore_per_min_credential, in a bucket of its own), else ok {}, whatever the flag says and whether or not the
// credential had an address, or exists.
//
// Both tell the hub whose phones changed, so their friends' views (`notify`) move. No address is ever logged.

const { fail, sendOk } = require('../../contract/envelope');
const { hashCredentialToken } = require('../../auth/credentials');
const pushStorage = require('../../storage/push');
const userStore = require('../../storage/users');
const { readCredential } = require('./session');
const { route, body, isObject } = require('./util');

const HOUR_MS = 60 * 60 * 1000;
const REGISTERS_PER_HOUR = 60;
const PUSH_OFF = 'Notifications are off right now.';
const ADDRESS_RES = Object.freeze({ fcm: /^[A-Za-z0-9_:-]{1,512}$/, apns: /^(?:[0-9A-Fa-f]{2}){1,256}$/ });

// {provider, address} as POST /v1/me/push reads them, or VALIDATION.
function readAddress(b) {
  const re = typeof b.provider === 'string' && Object.hasOwn(ADDRESS_RES, b.provider) ? ADDRESS_RES[b.provider] : null;
  if (!re || typeof b.address !== 'string' || !re.test(b.address)) {
    fail('VALIDATION', { message: "This phone's notifications couldn't be set up." });
  }
  return { provider: b.provider, address: b.provider === 'apns' ? b.address.toLowerCase() : b.address };
}

// push: {providers()}, the providers this brain can push to now (src/push/index.js). store: storage/push.js. social:
// the hub (pushChanged). accounts: {findAccount} (storage/users.js). Tests pass their own.
function registerPushRoutes(router, {
  requireSession, config, limiter, rateLimited, now = () => Date.now(), push, social, store = pushStorage,
  accounts = userStore,
}) {
  function pushOff() {
    const m = config().messages.PUSH_OFF;
    fail('VALIDATION', { message: (isObject(m) && typeof m.message === 'string' && m.message.trim()) || PUSH_OFF });
  }

  router.post('/me/push', requireSession, route(async (req, res) => {
    if (!push.on()) pushOff();
    const b = body(req);
    const { userId, token } = readCredential(b.credential);
    const { provider, address } = readAddress(b);
    if (!push.providers().includes(provider)) pushOff();
    const me = await accounts.findAccount(req.session.uid);
    if (!me) fail('AUTH_INVALID');
    if (me.guest) fail('ACCOUNT_REQUIRED');
    rateLimited(limiter.hit('push-uid', String(me.user_id), REGISTERS_PER_HOUR, HOUR_MS));
    if (userId !== me.user_id) fail('AUTH_INVALID');
    const r = await store.setPushAddress({ userId, token, provider, address }, { now: now() });
    if (!r) fail('AUTH_INVALID');
    social.pushChanged(r.changed);
    sendOk(res, {});
  }));

  router.post('/me/push/off', route(async (req, res) => {
    const { userId, token } = readCredential(body(req).credential);
    rateLimited(limiter.hit('push-off-credential', hashCredentialToken(token), config().server.rate_limits.restore_per_min_credential));
    if (await store.clearPushAddress({ userId, token })) social.pushChanged([userId]);
    sendOk(res, {});
  }));
}

module.exports = { registerPushRoutes, PUSH_OFF, REGISTERS_PER_HOUR };
