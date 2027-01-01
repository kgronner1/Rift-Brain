'use strict';
// Parties (RJ 604 stage 1; Wobble Planet specs/friends.md, 2.9): who is in which party, what the brain has heard from
// each player's app, and why a player's last party ended for them, in this process's memory (a brain restart ends every
// party, and the client handles a party that goes with no party_exit). Bookkeeping only: the match registry
// (registry.js) owns it, and does everything that touches a lobby (held and kept seats, join_party, the leader's room)
// and every notification. Nothing here reads a clock but `now()`.
//
// - A party: an id, a leader and its members, the leader included, at most MAX_MEMBERS. The first leader takes slot 1,
//   the others the lowest free slot as they join, kept while they stay (the strip's colour); a new leader keeps theirs.
//   A player is in at most one party. Each member remembers how they came: `friend` (an in-app invite from viaUid),
//   `link` (viaUid's invite link), or `leader` (the party was made around them); and `call`, the seat the registry
//   holds for them in the party's lobby ({lobbyId, seat}), if any. RJ 612: and `loadout`, what they wear in the party
//   view (every slot of the shop's SLOTS), and `loadoutKnown`, whether a read or an equip has said so: a new member's is
//   not known, the base look (every slot ""), and the registry reads it at their join, and at the party's next ones
//   until it is.
// - An app, per account: when it last polled GET /v1/me/social, when it last polled with party=1 (capable: an app with
//   parties, for windowMs; an in-app invite it sends since counts too, noteInvite), its away mark (POST /v1/party/away,
//   until its next poll), its latest protocol (X-RJ-Wire / X-RJ-Wire-Fp of a poll or a party call), and the username and
//   guest flag its latest poll read (so a member's entry follows a rename or a guest's upgrade). Only an app that polls
//   with party=1, or a member's, is kept; one in no party goes once it has not been seen for windowMs.
// - Away (spec 2.9, "Away"): a member is away while their app's away mark stands, or when the brain has heard nothing
//   from it for ONLINE_MS (no poll received: holding a seat is not hearing from it). Gap-fill: joining a party counts as
//   hearing from the joiner's app (a guest who opens a link joins before their first poll, and is not away for it), and
//   ends any away mark it had. A member is away since their away mark, else since the last time the brain heard from
//   them (the earlier of the two when the mark came once they were away by silence), and never since before they
//   joined (the away kick's clock).
// - party_exit (spec 2.9, "The view"): why a player's last party ended for them, when it was not their own leave:
//   {reason: inactive | kicked | removed | ended, by?, at}, kept EXIT_MS. Joining a party, or leaving one by their own
//   hand, forgets it. A member who never saw their party (saw()) gets none.

const { emptyLoadout } = require('../contract/shop');

const MAX_MEMBERS = 4;
// The social hub's ONLINE_MS (spec 2.2): an app that polled this recently is online, and a member whose app has not is
// away (spec 2.9). test/party_registry.test.js pins the two together.
const ONLINE_MS = 40 * 1000;
// How long a party_exit is shown (spec 2.9: 10 min).
const EXIT_MS = 10 * 60 * 1000;
const EXIT_REASONS = ['inactive', 'kicked', 'removed', 'ended'];
const FP_MAX = 64;

// now: the clock (ms). windowMs: how long a party=1 poll marks an app as one with parties (FOLLOW_WINDOW_SEC). newId:
// () => a fresh party id.
function createParties({ now, windowMs, newId }) {
  const parties = new Map(); // id -> {id, leader, members: Map uid -> member, createdAt}
  const memberOf = new Map(); // uid -> party
  const apps = new Map(); // uid -> {seenAt, polledAt, partyAt, awayAt, wire, fp, uname, guest}
  const exits = new Map(); // uid -> {reason, by?, at}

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
      a = {
        seenAt: -Infinity, polledAt: -Infinity, partyAt: -Infinity, awayAt: null, wire: null, fp: null, uname: null,
        guest: null,
      };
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

  // A poll of GET /v1/me/social by <uid>'s app: heard from, its away mark ends. party: it sent party=1. uname, guest:
  // the account as the poll read it.
  function notePoll(uid, { wire, fp, party = false, uname, guest } = {}) {
    if (!party && !memberOf.has(uid)) return;
    const a = app(uid);
    const t = now();
    a.seenAt = t;
    a.polledAt = t;
    a.awayAt = null;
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

  // A party call by <uid>'s app (POST /v1/party/join, join_party): seen, and its protocol. Not hearing from it (spec
  // 2.9: only a poll is).
  function noteCall(uid, { wire, fp } = {}) {
    const a = app(uid);
    a.seenAt = now();
    noteProtocol(a, wire, fp);
  }

  // <uid>'s app sent an in-app invite (RJ 497): an app with parties is still one for windowMs from here, as long as the
  // invite can live, so an inviter who then closes the game still makes the party when it is accepted.
  function noteInvite(uid) {
    if (capable(uid)) apps.get(uid).partyAt = now();
  }

  // <uid>'s app has closed (RJ 632): not one to make a party around until it polls again.
  function appClosed(uid) {
    const a = apps.get(uid);
    if (a) a.partyAt = -Infinity;
  }

  // POST /v1/party/away by <uid>'s app: away until its next poll. A mark already standing keeps its time (the kick is
  // measured from the first). Only a member's app or one with parties is marked. Returns whether the mark is new.
  function markAway(uid) {
    if (!memberOf.has(uid) && !apps.has(uid)) return false;
    const a = app(uid);
    a.seenAt = now();
    if (a.awayAt !== null) return false;
    a.awayAt = now();
    return true;
  }

  function capable(uid) {
    const a = apps.get(uid);
    return !!a && now() - a.partyAt < windowMs;
  }

  function protocolOf(uid) {
    const a = apps.get(uid);
    return a && a.wire !== null ? { wire: a.wire, fp: a.fp } : null;
  }

  // When the brain last heard from member <uid>'s app: its last poll, or their joining (gap-fill, above).
  function heardAt(uid) {
    const a = apps.get(uid);
    const m = member(uid);
    return Math.max(a ? a.polledAt : -Infinity, m ? m.heardAt : -Infinity);
  }

  // Whether member <uid> is away: their app's away mark, or nothing heard for ONLINE_MS. False outside a party.
  function away(uid) {
    if (!memberOf.has(uid)) return false;
    const a = apps.get(uid);
    return (!!a && a.awayAt !== null) || now() - heardAt(uid) >= ONLINE_MS;
  }

  // Since when away member <uid> is away: their away mark, else the last time the brain heard from them -- never before
  // they joined the party (gap-fill, the review of 2026-12-17): the leader a party is made around may have been in the
  // background for minutes (a link shared from another app), and has the whole away kick from the party's making.
  // A mark that comes when they are already away by silence (ONLINE_MS without a word) does not restart the clock: the
  // earlier of the two counts (gap-fill, the same review).
  function awaySince(uid) {
    const a = apps.get(uid);
    const heard = heardAt(uid);
    const since = a && a.awayAt !== null && a.awayAt - heard < ONLINE_MS ? a.awayAt : heard;
    const m = member(uid);
    return m ? Math.max(since, m.joinedAt) : since;
  }

  // Whether member <m> has seen their party: they joined it by their own call (party/join answered it), or their app
  // has polled since they joined (the leader a party was made around may never have). One who never saw it is told
  // nothing when it ends for them: no party_exit (gap-fill, the review of 2026-12-17).
  function saw(m) {
    if (!m) return false;
    if (m.via !== 'leader') return true;
    const a = apps.get(m.uid);
    return !!a && a.polledAt >= m.joinedAt;
  }

  // --- membership --------------------------------------------------------------------------------------------------

  function newMember(fields) {
    return { call: null, joinedAt: now(), heardAt: -Infinity, loadout: emptyLoadout(), loadoutKnown: false, ...fields };
  }

  // A new party led by <uid> (slot 1). Its name and guest flag are its app's latest poll's, else the ones given. The
  // leader's app is heard from as its polls say (they made no call).
  function create({ uid, uname, guest = false }) {
    const a = apps.get(uid);
    const p = { id: newId(), leader: uid, members: new Map(), createdAt: now() };
    p.members.set(uid, newMember({
      uid, uname: (a && a.uname) || String(uname || ''), guest: a && a.guest !== null ? a.guest : !!guest, slot: 1,
      via: 'leader', viaUid: null,
    }));
    parties.set(p.id, p);
    memberOf.set(uid, p);
    exits.delete(uid);
    return p;
  }

  // <uid> joins party <p> in the lowest free slot, heard from now (their party/join), any away mark of theirs ended.
  // The caller has checked they are in no party and that it has room.
  function add(p, { uid, uname, guest = false, via, viaUid }) {
    const used = new Set([...p.members.values()].map((m) => m.slot));
    let slot = 1;
    while (used.has(slot)) slot++;
    const m = newMember({ uid, uname: String(uname || ''), guest: !!guest, slot, via, viaUid, heardAt: now() });
    p.members.set(uid, m);
    memberOf.set(uid, p);
    const a = apps.get(uid);
    if (a) a.awayAt = null;
    exits.delete(uid);
    return m;
  }

  // Takes <uid> out of their party (the leader too: the registry then passes the lead or ends it). Returns the member.
  function remove(uid) {
    const p = of(uid);
    if (!p) return null;
    const m = p.members.get(uid);
    p.members.delete(uid);
    memberOf.delete(uid);
    return m;
  }

  // The lead of <p> passes to the member in the lowest slot who is not away, else the lowest slot. Returns the new
  // leader's uid, or null in an empty party.
  function passLead(p) {
    const order = bySlot(p);
    if (!order.length) return null;
    const next = order.find((m) => !away(m.uid)) || order[0];
    p.leader = next.uid;
    return next.uid;
  }

  // Ends party <p>. Returns its members as they were.
  function end(p) {
    const out = [...p.members.values()];
    for (const m of out) memberOf.delete(m.uid);
    p.members.clear();
    parties.delete(p.id);
    return out;
  }

  // --- party_exit --------------------------------------------------------------------------------------------------

  // Why <uid>'s last party ended for them (reason one of EXIT_REASONS; by: the kicking leader's username).
  function setExit(uid, reason, by = null) {
    const e = { reason, at: now() };
    if (typeof by === 'string' && by !== '') e.by = by;
    exits.set(uid, e);
  }

  function clearExit(uid) {
    exits.delete(uid);
  }

  // <uid>'s party_exit, while they are in no party and it is younger than EXIT_MS, else null.
  function exitOf(uid) {
    if (memberOf.has(uid)) return null;
    const e = exits.get(uid);
    return e && now() - e.at < EXIT_MS ? e : null;
  }

  // uid -> `at` of every party_exit exitOf() would show now: what changes a view (the registry compares it).
  function shownExits() {
    const out = new Map();
    for (const uid of exits.keys()) {
      const e = exitOf(uid);
      if (e) out.set(uid, e.at);
    }
    return out;
  }

  // Forgets the apps of players in no party that have not been seen (nor polled with party=1) for windowMs, and every
  // party_exit older than EXIT_MS.
  function prune() {
    const t = now();
    for (const [uid, a] of apps) {
      if (!memberOf.has(uid) && t - Math.max(a.seenAt, a.partyAt) >= windowMs) apps.delete(uid);
    }
    for (const [uid, e] of exits) if (t - e.at >= EXIT_MS) exits.delete(uid);
  }

  return {
    of, member, ledBy, bySlot, notePoll, noteCall, noteInvite, appClosed, markAway, capable, protocolOf, heardAt, away, awaySince, saw,
    create, add, remove, passLead, end, setExit, clearExit, exitOf, shownExits, prune,
    all() { return parties.values(); },
    get size() { return parties.size; },
    // Tests and diagnostics.
    get apps() { return apps; },
    get parties() { return parties; },
    get exits() { return exits; },
  };
}

module.exports = { createParties, MAX_MEMBERS, ONLINE_MS, EXIT_MS, EXIT_REASONS };
