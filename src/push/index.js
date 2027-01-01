'use strict';
// Push notifications for lobby invites (RJ 497; Wobble Planet specs/push.md): what this brain can push to now, and the
// sending of one invite to every phone of an account. The invite itself, how long it lives and when a push is due are
// the social hub's (social/hub.js); the addresses, storage/push.js; one phone's request, fcm.js and apns.js.
//
// - A provider is on while the brain has its key (config/env.js), flags.push is true and flags.friends is true.
// - deliver() returns at once, and nothing it does changes the invite: the inviter was answered before it was called,
//   and a push that fails is only logged. Before every send, the first included, and after the sender's sign-in, which
//   may take 10 s, it looks again: the phone is still registered with that address, the friend has not muted (or
//   blocked) the inviter, the provider is still on, and the invite still stands, unseen by the friend's app
//   (invite.live()). Muting is looked at here and nowhere else, so the hub cannot tell a muted push from one that went,
//   and neither can the inviter.
// - What each answer does (an outcome, from the sender):
//     sent     done
//     dead     the address goes (storage dropPushAddress), and the account's friends' views look again (onDropped)
//     busy     (FCM's 500, 503) again after Retry-After, else after 1, 2 and 4 s with jitter: BUSY_TRIES times at most
//     quota    (FCM's 429) once more, after Retry-After and at least QUOTA_WAIT_MS
//     broken   (no answer) once more, at once, on a new connection
//     failed   anything else: an error in the log, and the address stays (the fault is ours)
//   A wait longer than an invite lives is not waited.
// - The log: one [push] line per send, with the invitee's user id, the provider and the outcome. Never the address, the
//   inviter's name or a key.
//
// Every clock is now(), and every wait goes through `timers`, so tests drive both.

const crypto = require('crypto');
const log = require('../log');
const pushStorage = require('../storage/push');

const BODY = 'Invited you to play. Tap to join.';
const BUSY_TRIES = 3;
const BUSY_BASE_MS = 1000;
const QUOTA_WAIT_MS = 60 * 1000;
const LONGEST_WAIT_MS = 10 * 60 * 1000;

const REAL_TIMERS = Object.freeze({
  set(fn, ms) {
    const h = setTimeout(fn, ms);
    h.unref();
    return h;
  },
});

// No push at all: what a hub or a router that is given none runs on.
const NO_PUSH = Object.freeze({
  on: () => false, providers: () => [], reaches: () => false, canPush: async () => false, deliver: async () => {},
  onDropped() {},
});

// What a newer notification replaces an older one by on the phone: one opaque string per (inviter, friend), 43
// characters. The key is the brain's alone (derived from SESSION_KEY, which no client or game server holds), so nobody
// reads the ids out of it, and it is the same after a restart.
function createTagger(keyHex) {
  const key = crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update('rift-brain push tag v1').digest();
  return (from, to) => crypto.createHmac('sha256', key).update(`${from}>${to}`).digest('base64url');
}

// config: () => the remote config view. senders: {fcm?, apns?}, one per provider this brain has a key for: {send, ready?
// (a sign-in, whose `access` send() is given)}. tagOf: (from, to) -> the tag. store: storage/push.js (pushProviders,
// pushPhones, dropPushAddress). random: 0..1, the jitter.
function createPush({
  config, senders = {}, tagOf = null, store = pushStorage, now = () => Date.now(), timers = REAL_TIMERS,
  random = Math.random, logger = log,
}) {
  const keyed = Object.keys(senders).sort();
  let dropped = () => {};

  function on() {
    const f = config().flags;
    return f.push === true && f.friends === true;
  }

  // The providers this brain can push to now.
  function providers() {
    return on() ? keyed : [];
  }

  // Whether an account whose phones are registered with <registered> (provider names) can be pushed to now.
  function reaches(registered) {
    return Array.isArray(registered) && registered.some((p) => providers().includes(p));
  }

  // The same, reading the account's phones. A read that fails is logged and counts as no.
  async function canPush(uid) {
    if (!providers().length) return false;
    try {
      return reaches(await store.pushProviders(uid));
    } catch (e) {
      logger.error(`[push] reading user ${uid}'s phones failed: ${e.message}`);
      return false;
    }
  }

  const wait = (ms) => new Promise((resolve) => { timers.set(resolve, ms); });

  // Whether a push of <invite> may still go to <phone>.
  async function still(phone, invite) {
    const { muted, phones } = await store.pushPhones(invite.to, invite.from);
    if (muted || !providers().includes(phone.provider)) return false;
    return phones.some((p) => p.credential === phone.credential && p.provider === phone.provider && p.address === phone.address);
  }

  // What a sender's step answers; one that throws has failed.
  async function answerOf(step) {
    try {
      return await step();
    } catch (e) {
      return { outcome: 'failed', code: String((e && e.code) || (e && e.name) || 'error') };
    }
  }

  // One try: the sign-in, if that sender has one, then the look, then the send with nothing to wait for between them.
  // Resolves an outcome, or null when the push may not go any more.
  async function sendOnce(phone, invite) {
    const sender = senders[phone.provider];
    const signedIn = sender.ready ? await answerOf(() => sender.ready()) : {};
    if (signedIn.outcome) return signedIn;
    if (!(await still(phone, invite))) return null;
    const live = invite.live();
    if (!live) return null;
    return answerOf(() => sender.send({
      access: signedIn.access, address: phone.address, title: invite.fromName, body: BODY, invite: invite.id,
      tag: tagOf(invite.from, invite.to), expiresAt: live.expiresAt,
    }));
  }

  async function drop(phone, uid, deadAt) {
    if (await store.dropPushAddress({ ...phone, deadAt: deadAt === undefined ? null : deadAt })) {
      dropped([uid]);
      return 'its address is dropped';
    }
    return 'its address was registered again since, or has gone: nothing dropped';
  }

  async function sendTo(phone, invite) {
    const who = `[push] user ${invite.to} ${phone.provider}:`;
    const tries = { busy: 0, quota: 0, broken: 0 };
    const most = { busy: BUSY_TRIES, quota: 1, broken: 1 };
    for (;;) {
      const r = await sendOnce(phone, invite);
      if (!r) return;
      if (r.outcome === 'sent') {
        logger.info(`${who} sent`);
        return;
      }
      if (r.outcome === 'dead') {
        logger.info(`${who} ${r.code}, ${await drop(phone, invite.to, r.deadAt)}`);
        return;
      }
      const what = r.code || (r.outcome === 'broken' ? 'no answer' : r.outcome);
      if (!(r.outcome in tries)) {
        logger.error(`${who} failed, ${what}`);
        return;
      }
      let ms = 0;
      if (r.outcome === 'busy') ms = Number.isFinite(r.afterMs) ? r.afterMs : BUSY_BASE_MS * 2 ** tries.busy * (1 + random() / 2);
      if (r.outcome === 'quota') ms = Math.max(QUOTA_WAIT_MS, r.afterMs || 0);
      if (tries[r.outcome] >= most[r.outcome] || ms > LONGEST_WAIT_MS) {
        logger.warn(`${who} given up, ${what}`);
        return;
      }
      tries[r.outcome]++;
      logger.warn(`${who} ${what}, once more ${ms > 0 ? `in ${(ms / 1000).toFixed(1)} s` : 'now'}`);
      if (ms > 0) await wait(ms);
    }
  }

  async function run(invite) {
    if (!providers().length) return;
    const { muted, phones } = await store.pushPhones(invite.to, invite.from);
    if (muted) return;
    await Promise.all(phones.filter((p) => providers().includes(p.provider)).map((p) => sendTo(p, invite).catch((e) => {
      logger.error(`[push] user ${invite.to} ${p.provider}: stopped: ${e.message}`);
    })));
  }

  // One invite to every phone of invite.to: {id, from, fromName, to, live: () => {expiresAt} | null}. Resolves when
  // every phone is done with (tests wait on it; the brain does not).
  function deliver(invite) {
    return run(invite).catch((e) => logger.error(`[push] user ${invite.to}: not sent: ${e.message}`));
  }

  return {
    on, providers, reaches, canPush, deliver,
    // fn(uids): these accounts lost a dead address (the hub's pushChanged).
    onDropped(fn) { dropped = fn; },
  };
}

module.exports = {
  createPush, createTagger, NO_PUSH, BODY, BUSY_TRIES, BUSY_BASE_MS, QUOTA_WAIT_MS, LONGEST_WAIT_MS,
};
