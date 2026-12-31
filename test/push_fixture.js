'use strict';
// What the RJ 497 tests share: storage/push.js in memory (test/push.db.test.js holds the real one to the same rules),
// timers on a fake clock, and a logger that keeps its lines.
const { fakeFriends } = require('./friends_fixture');

// Over friends_fixture's store (its phones, its blocks). addPhone(uid) is a new device: {userId, token}.
function fakePushStore(friends = fakeFriends()) {
  const { phones } = friends;
  const live = (p) => p.live && p.address !== null;
  const clear = (p) => Object.assign(p, { provider: null, address: null, at: null });
  const store = {
    phones,
    addPhone(userId, provider = null, address = null, at = 0) {
      const p = { credential: phones.length + 1, userId, token: `token-${phones.length + 1}`, provider, address, at, live: true };
      phones.push(p);
      return p;
    },
    // What auth/credentials.js's revokeCredential does.
    revoke({ userId, token }) {
      const p = phones.find((x) => x.userId === userId && x.token === token && x.live);
      if (!p) return false;
      clear(p).live = false;
      return true;
    },
    async setPushAddress({ userId, token, provider, address }, { now = 0 } = {}) {
      const mine = phones.find((p) => p.userId === userId && p.token === token && p.live);
      if (!mine) return null;
      const changed = new Set(mine.provider === provider ? [] : [userId]);
      for (const p of phones) {
        if (p !== mine && p.address === address) {
          clear(p);
          changed.add(p.userId);
        }
      }
      Object.assign(mine, { provider, address, at: now });
      return { changed: [...changed] };
    },
    async clearPushAddress({ userId, token }) {
      const p = phones.find((x) => x.userId === userId && x.token === token && x.address !== null);
      if (p) clear(p);
      return !!p;
    },
    async pushProviders(uid) {
      return [...new Set(phones.filter((p) => p.userId === uid && live(p)).map((p) => p.provider))].sort();
    },
    async pushPhones(uid, fromUid) {
      return {
        muted: friends.blocks.has(`${uid}>${fromUid}`),
        phones: phones.filter((p) => p.userId === uid && live(p)).map(({ credential, provider, address }) => ({ credential, provider, address })),
      };
    },
    async dropPushAddress({ credential, provider, address, deadAt = null }) {
      const p = phones.find((x) => x.credential === credential && x.provider === provider && x.address === address);
      if (!p || (deadAt !== null && p.at > deadAt)) return false;
      clear(p);
      return true;
    },
  };
  return store;
}

// Timers on clock.t: advance(ms) moves it, running what falls due on the way. waits: every wait asked for, in ms.
function clockTimers(clock) {
  const pending = new Set();
  const waits = [];
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return {
    pending, waits, settle,
    set(fn, ms) {
      const h = { fn, at: clock.t + ms };
      waits.push(ms);
      pending.add(h);
      return h;
    },
    clear(h) { pending.delete(h); },
    async advance(ms) {
      const end = clock.t + ms;
      await settle();
      for (;;) {
        const next = [...pending].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        clock.t = Math.max(clock.t, next.at);
        pending.delete(next);
        next.fn();
        await settle();
      }
      clock.t = end;
      await settle();
    },
  };
}

function lineLogger() {
  const lines = [];
  const at = (level) => (...a) => lines.push(`${level} ${a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ')}`);
  return { lines, info: at('info'), warn: at('warn'), error: at('error') };
}

module.exports = { fakePushStore, clockTimers, lineLogger };
