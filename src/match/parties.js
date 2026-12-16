'use strict';
// Parties (RJ 604 stage 1; Wobble Planet specs/friends.md, 2.9): who is in which party, and what the brain knows of
// each player's app, in this process's memory (a brain restart ends every party). Bookkeeping only: the match registry
// (registry.js) owns it, and does everything that touches a lobby (calls, held seats, join_party's lobby wait) and
// every notification. Nothing here reads a clock but `now()`.
//
// - A party: an id, a leader (slot 1) and its members, the leader included, at most MAX_MEMBERS. The others take the
//   lowest free slot as they join and keep it while they stay (the strip's colour). A player is in at most one party.
//   Each member remembers how they came: `friend` (an in-app invite from viaUid), `link` (viaUid's invite link), or
//   `leader`; their call (the seat held for them in the leader's lobby, {lobbyId, seat}) and the lobbies they were
//   called for (`called`: once per lobby).
// - An app, per account: when it was last seen (a poll of GET /v1/me/social, a party call; the registry adds holding a
//   seat), when it was last active (a poll or a party call: online while within ONLINE_MS, spec 2.2's 40 s; gap-fill:
//   a party call counts, so a guest who opens a link before their first poll is called at once), when it last polled
//   with party=1 (capable: an app with parties, for windowMs), its latest protocol (X-RJ-Wire / X-RJ-Wire-Fp of a poll
//   or a party call), and the username and guest flag its latest poll read (so a member's entry follows a rename or a
//   guest's upgrade). Only an app that polls with party=1, or a member's, is kept; one in no party goes once it has not
//   been seen for windowMs.

const MAX_MEMBERS = 4;
// The social hub's ONLINE_MS (spec 2.2): an app that polled this recently is online. test/party_registry.test.js pins
// the two together.
const ONLINE_MS = 40 * 1000;
const FP_MAX = 64;

// now: the clock (ms). windowMs: how long a party=1 poll marks an app as one with parties, and how long an unseen
// member stays (FOLLOW_WINDOW_SEC). newId: () => a fresh party id.
function createParties({ now, windowMs, newId }) {
  const parties = new Map(); // id -> {id, leader, members: Map uid -> member, createdAt}
  const memberOf = new Map(); // uid -> party
  const apps = new Map(); // uid -> {seenAt, polledAt, partyAt, wire, fp, uname, guest}

  function of(uid) {
    return memberOf.get(uid) || null;
  }

  function member(uid) {
    const p = of(uid);
    return p ? p.members.get(uid) : null;
  }

  function ledBy(uid) {
    const p = of(uid);
    return p && p.leader === uid ? p : null;
  }

  function bySlot(p) {
    return [...p.members.values()].sort((a, b) => a.slot - b.slot);
  }

  // --- apps --------------------------------------------------------------------------------------------------------

  function app(uid) {
    let a = apps.get(uid);
    if (!a) {
      a = { seenAt: -Infinity, activeAt: -Infinity, partyAt: -Infinity, wire: null, fp: null, uname: null, guest: null };
      apps.set(uid, a);
    }
    return a;
  }

  // A request's X-RJ-Wire / X-RJ-Wire-Fp (clientHeaders' wire and fp), when it names a protocol.
  function noteProtocol(a, wire, fp) {
    if (Number.isInteger(wire) && wire > 0 && typeof fp === 'string' && fp !== '' && fp.length <= FP_MAX) {
      a.wire = wire;
      a.fp = fp.toLowerCase();
    }
  }

  // A poll of GET /v1/me/social by <uid>'s app. party: it sent party=1. uname, guest: the account as the poll read it.
  function notePoll(uid, { wire, fp, party = false, uname, guest } = {}) {
    if (!party && !memberOf.has(uid)) return;
    const a = app(uid);
    const t = now();
    a.seenAt = t;
    a.activeAt = t;
    if (party) a.partyAt = t;
    noteProtocol(a, wire, fp);
    if (typeof uname === 'string' && uname !== '') a.uname = uname;
    if (typeof guest === 'boolean') a.guest = guest;
    const m = member(uid);
    if (m) {
      if (a.uname) m.uname = a.uname;
      if (a.guest !== null) m.guest = a.guest;
    }
  }

  // A party call by <uid>'s app (POST /v1/party/join, join_party): seen, active, and its protocol.
  function noteCall(uid, { wire, fp } = {}) {
    const a = app(uid);
    const t = now();
    a.seenAt = t;
    a.activeAt = t;
    noteProtocol(a, wire, fp);
  }

  // <uid> holds a seat: seen.
  function noteSeen(uid) {
    app(uid).seenAt = now();
  }

  function capable(uid) {
    const a = apps.get(uid);
    return !!a && now() - a.partyAt < windowMs;
  }

  function online(uid) {
    const a = apps.get(uid);
    return !!a && now() - a.activeAt < ONLINE_MS;
  }

  function protocolOf(uid) {
    const a = apps.get(uid);
    return a && a.wire !== null ? { wire: a.wire, fp: a.fp } : null;
  }

  function lastSeen(uid) {
    const a = apps.get(uid);
    return a ? a.seenAt : -Infinity;
  }

  // --- membership --------------------------------------------------------------------------------------------------

  function newMember(fields) {
    return { call: null, called: new Set(), joinedAt: now(), ...fields };
  }

  // A new party led by <uid> (slot 1). Its name and guest flag are its app's latest poll's, else the ones given.
  function create({ uid, uname, guest = false }) {
    const a = apps.get(uid);
    const p = { id: newId(), leader: uid, members: new Map(), createdAt: now() };
    p.members.set(uid, newMember({
      uid, uname: (a && a.uname) || String(uname || ''), guest: a && a.guest !== null ? a.guest : !!guest, slot: 1,
      via: 'leader', viaUid: null,
    }));
    parties.set(p.id, p);
    memberOf.set(uid, p);
    return p;
  }

  // <uid> joins party <p> in the lowest free slot. The caller has checked they are in no party and that it has room.
  function add(p, { uid, uname, guest = false, via, viaUid }) {
    const used = new Set([...p.members.values()].map((m) => m.slot));
    let slot = 1;
    while (used.has(slot)) slot++;
    const m = newMember({ uid, uname: String(uname || ''), guest: !!guest, slot, via, viaUid });
    p.members.set(uid, m);
    memberOf.set(uid, p);
    return m;
  }

  // Takes <uid> out of their party (never the leader: the registry ends the party instead). Returns the member.
  function remove(uid) {
    const p = of(uid);
    if (!p) return null;
    const m = p.members.get(uid);
    p.members.delete(uid);
    memberOf.delete(uid);
    return m;
  }

  // Ends party <p>. Returns its members as they were.
  function end(p) {
    const out = [...p.members.values()];
    for (const m of out) memberOf.delete(m.uid);
    p.members.clear();
    parties.delete(p.id);
    return out;
  }

  // Forgets the apps of players in no party that have not been seen (nor polled with party=1) for windowMs.
  function prune() {
    const t = now();
    for (const [uid, a] of apps) {
      if (!memberOf.has(uid) && t - Math.max(a.seenAt, a.partyAt) >= windowMs) apps.delete(uid);
    }
  }

  return {
    of, member, ledBy, bySlot, notePoll, noteCall, noteSeen, capable, online, protocolOf, lastSeen, create, add, remove, end, prune,
    all() { return parties.values(); },
    get size() { return parties.size; },
    // Tests and diagnostics.
    get apps() { return apps; },
    get parties() { return parties; },
  };
}

module.exports = { createParties, MAX_MEMBERS, ONLINE_MS };
