'use strict';
// RJ 496: storage/friends.js in memory, for the tests that run with no database (the HTTP tests, the hub's). It keeps
// the real module's rules (one row per pair, the two requests meeting, the caps, a block ending the friendship), which
// friends.db.test.js holds the real one to. users: uid -> {username, guest?}; deleting an entry is an account's delete.
// phones (RJ 497): the credentials test/push_fixture.js keeps addresses on.
const { FRIEND_LIMIT, OUTGOING_LIMIT, BLOCK_KINDS } = require('../src/storage/friends');

function fakeFriends(users = {}) {
  const accounts = new Map(Object.entries(users).map(([k, v]) => [Number(k), { guest: false, ...v }]));
  const rows = new Map(); // 'lo:hi' -> {requester, status, at}
  const blocks = new Map(); // 'a>b' -> {kind, at}
  const phones = []; // {credential, userId, token, provider, address, at, live}
  const calls = [];
  const key = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const other = (k, uid) => k.split(':').map(Number).find((x) => x !== uid);
  const friendCount = (uid) => [...rows].filter(([k, r]) => r.status === 'accepted' && k.split(':').map(Number).includes(uid)).length;
  const outgoing = (uid) => [...rows.values()].filter((r) => r.status === 'pending' && r.requester === uid).length;
  const blocked = (a, b) => (blocks.get(`${a}>${b}`) || {}).kind === 'block' || (blocks.get(`${b}>${a}`) || {}).kind === 'block';
  const name = (uid) => accounts.get(uid).username;
  const byName = (x, y) => (x.username.toLowerCase() < y.username.toLowerCase() ? -1 : x.username.toLowerCase() > y.username.toLowerCase() ? 1 : x.user_id - y.user_id);
  const live = () => {
    for (const k of [...rows.keys()]) if (k.split(':').map(Number).some((u) => !accounts.has(u))) rows.delete(k);
    for (const k of [...blocks.keys()]) if (k.split('>').map(Number).some((u) => !accounts.has(u))) blocks.delete(k);
  };

  const store = {
    accounts, rows, blocks, phones, calls, BLOCK_KINDS,
    deleteAccount(uid) { accounts.delete(uid); live(); },
    async findAccount(uid) {
      const a = accounts.get(uid);
      return a ? { user_id: uid, username: a.username, guest: !!a.guest } : null;
    },
    async findUserByName(username) {
      for (const [uid, a] of accounts) if (a.username.toLowerCase() === String(username).trim().toLowerCase()) return { user_id: uid, username: a.username, guest: !!a.guest };
      return null;
    },
    async sendFriendRequest(from, to, { now = 0 } = {}) {
      calls.push(['request', from, to]);
      if (from === to) return { error: 'self' };
      const me = accounts.get(from);
      const them = accounts.get(to);
      if (!me) return { error: 'gone' };
      if (me.guest) return { error: 'guest' };
      if (!them || them.guest) return { error: 'not_found' };
      if (blocked(from, to)) return { error: 'blocked' };
      const r = rows.get(key(from, to));
      if (r && r.status === 'accepted') return { error: 'already_friends' };
      if (r && r.requester === from) return { error: 'already_asked' };
      const capped = friendCount(from) >= FRIEND_LIMIT || friendCount(to) >= FRIEND_LIMIT;
      if (r) {
        if (capped) return { error: 'limit' };
        r.status = 'accepted';
        return { status: 'accepted' };
      }
      if (capped || outgoing(from) >= OUTGOING_LIMIT) return { error: 'limit' };
      rows.set(key(from, to), { requester: from, status: 'pending', at: Math.floor(now / 1000) });
      return { status: 'pending' };
    },
    async acceptFriendRequest(uid, from) {
      calls.push(['accept', uid, from]);
      const me = accounts.get(uid);
      if (!me) return { error: 'gone' };
      if (me.guest) return { error: 'guest' };
      const r = rows.get(key(uid, from));
      if (uid === from || !r || r.status !== 'pending' || r.requester !== from) return { error: 'no_request' };
      if (friendCount(uid) >= FRIEND_LIMIT || friendCount(from) >= FRIEND_LIMIT) return { error: 'limit' };
      r.status = 'accepted';
      return { status: 'accepted' };
    },
    async declineFriendRequest(uid, from) {
      const r = rows.get(key(uid, from));
      if (uid === from || !r || r.status !== 'pending' || r.requester !== from) return false;
      return rows.delete(key(uid, from));
    },
    async removeFriend(uid, otherId) {
      const r = rows.get(key(uid, otherId));
      if (uid === otherId || !r || (r.status !== 'accepted' && r.requester !== uid)) return false;
      return rows.delete(key(uid, otherId));
    },
    async setBlock(uid, otherId, kind, { now = 0 } = {}) {
      calls.push(['block', uid, otherId, kind]);
      if (uid === otherId) return { error: 'self' };
      if (!accounts.has(uid)) return { error: 'gone' };
      if (!accounts.has(otherId)) return { error: 'not_found' };
      blocks.set(`${uid}>${otherId}`, { kind, at: now });
      const endedFriendship = kind === 'block' && rows.delete(key(uid, otherId));
      return { ok: true, endedFriendship };
    },
    async removeBlock(uid, otherId) { return blocks.delete(`${uid}>${otherId}`); },
    async friendRelation(a, b) {
      const username = accounts.has(b) ? name(b) : null;
      if (!username || a === b) return { friends: false, blocked: false, username };
      const r = rows.get(key(a, b));
      return { friends: !!r && r.status === 'accepted', blocked: blocked(a, b), username };
    },
    async blockedEitherWay(a, b) { return blocked(a, b); },
    async mutedUserIds(uid) {
      const ids = new Set();
      for (const k of blocks.keys()) {
        const [a, b] = k.split('>').map(Number);
        if (a === uid) ids.add(b);
        if (b === uid) ids.add(a);
      }
      return [...ids].sort((x, y) => x - y);
    },
    async blockedRows(uid) {
      const out = [];
      for (const [k, v] of blocks) {
        const [a, b] = k.split('>').map(Number);
        if (a === uid && accounts.has(b)) out.push({ user_id: b, username: name(b), kind: v.kind });
      }
      return out.sort(byName);
    },
    async socialRows(uid) {
      calls.push(['rows', uid]);
      const friends = [];
      const incoming = [];
      const outgoingRows = [];
      for (const [k, r] of rows) {
        if (!k.split(':').map(Number).includes(uid)) continue;
        const o = other(k, uid);
        const entry = { user_id: o, username: name(o) };
        const push = [...new Set(phones.filter((p) => p.userId === o && p.live && p.address).map((p) => p.provider))].sort();
        if (r.status === 'accepted') friends.push(push.length ? { ...entry, push } : entry);
        else if (r.requester === uid) outgoingRows.push({ ...entry, at: r.at });
        else incoming.push({ ...entry, at: r.at });
      }
      const byAt = (x, y) => x.at - y.at || x.user_id - y.user_id;
      return { friends: friends.sort(byName), incoming: incoming.sort(byAt), outgoing: outgoingRows.sort(byAt), blocked: await store.blockedRows(uid) };
    },
    async friendIds(uid) {
      return [...rows].filter(([k, r]) => r.status === 'accepted' && k.split(':').map(Number).includes(uid)).map(([k]) => other(k, uid));
    },
    // Makes a and b accepted friends directly (a test's setup).
    befriend(a, b) { rows.set(key(a, b), { requester: a, status: 'accepted', at: 0 }); },
  };
  return store;
}

module.exports = { fakeFriends };
