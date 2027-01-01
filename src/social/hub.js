'use strict';
// The social hub (RJ 496; Wobble Planet specs/friends.md, 2.2, 2.3): the long-poll behind GET /v1/me/social, presence,
// and in-app invites. All in this process's memory, like the lobby registry: a brain restart drops every invite and
// held poll, and changes every version.
//
// - The view (spec 2.2) is the account's friendships and blocks from the database (storage/friends.js socialRows),
//   each friend's presence, and the invites to the account. Its version is this process's epoch and a hash of the view
//   (every field but invites' expires_in, which counts down), so it is opaque, equal for equal views, and never equal
//   across a restart. A change the hub was not told of (an account the guest cull deleted) still shows: the next poll
//   reads the database afresh, and its hash differs from the client's `since`.
// - A poll without `since`, or with one that is not the current version, answers at once (poll_after_ms 0). With the
//   current version and `wait` > 0 it is held: answered when the view changes, or after `wait` seconds (capped at
//   WAIT_CAP_SEC), the same shape either way. One held poll per account: a newer one answers the older at once,
//   unchanged, with poll_after_ms SUPERSEDED_POLL_AFTER_MS (gap-fill: two devices signed in to one account then take
//   turns instead of answering each other as fast as the network allows). A poll with the current version and wait 0
//   answers at once with poll_after_ms UNHELD_POLL_AFTER_MS (gap-fill: a client that never holds polls no faster than
//   one that does). A held poll whose client goes away (the request closes) is released and forgotten.
// - What wakes a held poll: changed(uids) for a database change touching those accounts (the routes call it after
//   each write; the database half is read again), presenceChanged(uids) for a presence change (the match registry's
//   hook, and the hub's own online/offline), an invite to the account, and an invite expiring (memory only). A woken
//   poll answers only if its version moved: a change that changes nothing the client sees does not answer it.
// - Presence (seen by accepted friends only): the registry's `match` or `lobby` while seated, else `online` while the
//   account holds a poll or has polled in the last ONLINE_MS, else `offline`. A poll counts from its arrival, its answer
//   and its close (gap-fill: a client held the poll until it closed it). The sweep (SWEEP_MS) notices accounts going
//   offline and invites expiring, so a friend's poll learns of it within a few seconds.
// - In-app invites: one per (inviter, invitee), INVITE_TTL_MS (60 s, gap-fill); a newer one replaces the older. A
//   block, the end of a friendship (gap-fill: an invite from someone no longer a friend could not be followed anyway),
//   an account's delete, and the invitee joining the inviter (join_user {friend}) drop them.
// - Notifications (RJ 497; Wobble Planet specs/push.md, 2.2, 2.3), through `push` (src/push/index.js):
//   * An offline friend this brain can push to carries `notify: true`. pushChanged(uids) says those accounts' phones
//     changed; the sweep notices what this brain can push to changing (flags.push).
//   * An invite to a friend who is offline and can be pushed to lives PUSHED_INVITE_TTL_MS, and its push goes when the
//     route says the inviter has been answered (pushInvite). To one who is not offline, it is as before, but when their
//     app has not polled within CLOSED_APP_MS of it (it had closed and still looked open) and they can be pushed to,
//     the push goes then and the invite lives PUSHED_INVITE_TTL_MS from when it was made.
//   * One push a pair (inviter to invitee) every PUSH_EVERY_MS. An invite inside it lives as long, and sends none.
//   * An invite made while an older one still stands, unheard (no poll of the invitee's since it was made), is the older
//     one renewed: its id, and never less life than it had left. A poll arriving is what hears an invite (heard()).
//   * expires_in, the answer's, is how long the inviter's app shows SENT: 60, or for an invite with more than 60 s left
//     the seconds until another would push again.
//   * Nothing here knows of a mute. The pusher looks for one just before it sends, so an invite to a friend who muted
//     the inviter runs every rule above, clock and answer included, as if its push had gone.
// - An app that closes (RJ 632, spec 2.11): closed(uid, install) ends the account's 40 s of `online` at once and withdraws
//   the invites it has out, unless another app of the account is open (another install polled within ONLINE_MS). A poll
//   of the closing app's still held is answered; one still reading counts as overtaken. isOpen(uid): an app of theirs
//   holds a poll, or had one within OPEN_GRACE_MS (between one poll and the next).
//   A request of the closing app's that was still at the database must not put the player back: its route takes
//   closeMark() before its first await, and asks closedSince(uid, mark) after the last (given the install: whether that
//   app closed, the account's last or not).
// - Friends' lobbies (RJ 602, spec 2.8): a friend in a lobby or a match carries `lobby`, the match registry's
//   lobbyOf() without its members, and `invited`: whether a player seated there has a live invite out to the viewer
//   (what lets them into an INVITE ONLY lobby). The registry's hook hears a lobby's change as a presence change.
// - Parties (RJ 604, spec 2.9): a poll with party=1 (`party: true` here) gets the view with `party`, the match registry's
//   partyOf() with each member's presence (as a friend's, but seen by every member, friends or not) and the call's
//   expiresAt as `expires_in`; null outside one. While it is null, `party_exit` (the registry's partyExitOf(): why the
//   viewer's last party ended for them, for 10 min) when there is one. The hash covers both but not the call's
//   expires_in, which counts down. A poll without party=1 is exactly as before: no `party`, no `party_exit`, the same
//   version. What wakes a held party poll, beside the above: partyChanged(uids) (the registry's onParty: a member
//   joining or leaving, the lead, away, with_leader, the party's lobby and its free seats, a call made or ended, a name,
//   a party_exit set or lapsing), and a party mate's presence (presenceChanged, through partyMates()).
// - Loadouts (RJ 612, spec 2.9's `loadout`): each member's entry carries their whole loadout, every slot of the shop's
//   SLOTS (an item id or ""), as the registry keeps it (registry.js, "Loadouts"): read when they entered the party,
//   replaced by each equip, which wakes every member's held party poll (onParty). In the hash, as the rest of the entry.
//   A member the registry gives none (a test double) reads every slot "", the base look.
// Every clock is `now()`, and every timer goes through `timers`, so tests drive both.

const crypto = require('crypto');
const log = require('../log');
const friendStore = require('../storage/friends');
const { emptyLoadout } = require('../contract/shop');
const { NO_PUSH } = require('../push');

const WAIT_CAP_SEC = 25;
const ONLINE_MS = 40 * 1000;
const OPEN_GRACE_MS = 5 * 1000;
const CLOSE_KEPT_MS = 60 * 1000;
const INVITE_TTL_MS = 60 * 1000;
const PUSHED_INVITE_TTL_MS = 10 * 60 * 1000;
const PUSH_EVERY_MS = 2 * 60 * 1000;
const CLOSED_APP_MS = 10 * 1000;
const SWEEP_MS = 5 * 1000;
const SUPERSEDED_POLL_AFTER_MS = WAIT_CAP_SEC * 1000;
const UNHELD_POLL_AFTER_MS = WAIT_CAP_SEC * 1000;
const READ_TRIES = 3;

const REAL_TIMERS = Object.freeze({
  set(fn, ms) {
    const h = setTimeout(fn, ms);
    if (h.unref) h.unref();
    return h;
  },
  clear(h) { clearTimeout(h); },
});

function newEpoch() {
  return crypto.randomBytes(6).toString('base64url');
}

function newInviteId() {
  return crypto.randomBytes(9).toString('base64url');
}

// The `wait` a client asked for, in whole seconds 0..WAIT_CAP_SEC; anything else is 0.
function clampWait(v) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*\d{1,6}\s*$/.test(v) ? Number(v) : 0);
  return Number.isInteger(n) && n > 0 ? Math.min(n, WAIT_CAP_SEC) : 0;
}

function idsOf(rows) {
  const ids = new Set();
  for (const list of [rows.friends, rows.incoming, rows.outgoing, rows.blocked]) for (const x of list) ids.add(x.user_id);
  return ids;
}

// store: {socialRows(uid), friendIds(uid)} (storage/friends.js). presenceOf: uid -> 'match' | 'lobby' | null, and
// lobbyOf: uid -> the seat's lobby with its `members` | null (RJ 602); partyOf: uid -> the party as the registry reads it
// | null, partyExitOf: uid -> their party_exit | null, and partyMates: uid -> the uids in their party | null (RJ 604);
// all the match registry's. push (RJ 497): src/push/index.js's providers, reaches, canPush and deliver.
function createSocialHub({
  store = friendStore, presenceOf = () => null, lobbyOf = () => null, partyOf = () => null, partyExitOf = () => null,
  partyMates = () => null, push = NO_PUSH, now = () => Date.now(), logger = log, epoch = newEpoch(), timers = REAL_TIMERS,
} = {}) {
  const held = new Map(); // uid -> {uid, install, since, rows, ids, readGen, party, resolve, timer, signal, onAbort}
  const seen = new Map(); // uid -> ms of the account's last poll activity
  const installs = new Map(); // uid -> Map(install -> ms of that app's last poll activity) (RJ 632)
  const online = new Set(); // uids last reported online, so going offline is noticed
  // `${from}>${to}` -> {id, from, fromName, to, createdAt, expiresAt, heard: the invitee's app has polled since, due: its
  // push goes once the inviter is answered, timer: the CLOSED_APP_MS look}
  const invites = new Map();
  const pushedAt = new Map(); // `${from}>${to}` -> when that pair's last push went, or would have but for a mute
  const gen = new Map(); // uid -> how many database changes the hub has heard of (a read that raced one reads again)
  const seq = new Map(); // uid -> the number of the account's newest poll
  const closes = new Map(); // uid (its last app), `${uid}/${install}` -> {n, at} of the latest close (RJ 632)
  let closeCount = 0;
  let sweepTimer = null;
  let pushable = push.providers().join();

  // --- presence ----------------------------------------------------------------------------------------------------

  function isOnline(uid) {
    return held.has(uid) || (seen.has(uid) && now() - seen.get(uid) < ONLINE_MS);
  }

  function presence(uid) {
    return presenceOf(uid) || (isOnline(uid) ? 'online' : 'offline');
  }

  // A poll of <uid> arrived, was answered or closed.
  function touch(uid, install) {
    seen.set(uid, now());
    if (!installs.has(uid)) installs.set(uid, new Map());
    installs.get(uid).set(install, now());
    if (!online.has(uid)) {
      online.add(uid);
      presenceChanged([uid]);
    }
  }

  function isOpen(uid) {
    return held.has(uid) || (seen.has(uid) && now() - seen.get(uid) < OPEN_GRACE_MS);
  }

  const closeMark = () => closeCount;

  function closedSince(uid, mark, install = null) {
    const c = closes.get(install === null ? `${uid}` : `${uid}/${install}`);
    return !!c && c.n > mark;
  }

  function noteClose(key) {
    closes.set(key, { n: ++closeCount, at: now() });
  }

  // RJ 632: <uid>'s app <install> says it is closing. Returns whether it was the account's last one open.
  function closed(uid, install = '') {
    noteClose(`${uid}/${install}`);
    const e = held.get(uid);
    if (e && e.install === install) answer(e, SUPERSEDED_POLL_AFTER_MS);
    const apps = installs.get(uid) || new Map();
    apps.delete(install);
    for (const at of apps.values()) if (now() - at < ONLINE_MS) return false;
    noteClose(`${uid}`);
    seen.delete(uid);
    installs.delete(uid);
    for (const [k, inv] of invites) {
      if (inv.from !== uid) continue;
      forget(k);
      wakeInvitee(inv.to);
    }
    if (online.delete(uid)) presenceChanged([uid]);
    return true;
  }

  // --- the view ----------------------------------------------------------------------------------------------------

  function invitesTo(uid) {
    const t = now();
    const out = [];
    for (const inv of invites.values()) if (inv.to === uid && inv.expiresAt > t) out.push(inv);
    return out.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }

  // RJ 602: friend <f>'s entry in a view of user <uid>'s; `inviters` the uids with a live invite out to <uid>. f.push
  // (RJ 497), what their phones are registered with, is never shown: only `notify` is.
  function friendEntry(f, inviters) {
    const p = presence(f.user_id);
    const entry = { user_id: f.user_id, username: f.username, presence: p };
    if (p === 'offline' && push.reaches(f.push)) entry.notify = true;
    const l = p === 'lobby' || p === 'match' ? lobbyOf(f.user_id) : null;
    if (l) {
      const { members, ...shown } = l;
      entry.lobby = { ...shown, invited: (members || []).some((m) => inviters.has(m)) };
    }
    return entry;
  }

  // RJ 604: user <uid>'s party as their view shows it ({shown}, or null outside one; exit, their party_exit while it is
  // null, or null), and what of it the version hashes ({hashed}: all but the call's expires_in).
  function partyEntry(uid) {
    const p = partyOf(uid);
    if (!p) {
      const exit = partyExitOf(uid);
      return { shown: null, hashed: exit ? { exit } : null, exit: exit || null };
    }
    const members = p.members.map((m) => ({
      user_id: m.user_id, username: m.username, slot: m.slot, presence: presence(m.user_id), guest: m.guest,
      with_leader: m.with_leader, away: m.away, loadout: m.loadout || emptyLoadout(),
    }));
    const shown = { id: p.id, leader: p.leader, members };
    if (p.lobby) shown.lobby = p.lobby;
    const hashed = { ...shown };
    if (p.call) {
      shown.call = { ref: p.call.ref, expires_in: Math.max(1, Math.ceil((p.call.expiresAt - now()) / 1000)) };
      hashed.call = { ref: p.call.ref };
    }
    return { shown, hashed, exit: null };
  }

  // party (RJ 604): the poll sent party=1; only then does the view carry `party` (and its hash cover it).
  function buildView(uid, rows, party = false) {
    const t = now();
    const inv = invitesTo(uid);
    const inviters = new Set(inv.map((i) => i.from));
    const friends = rows.friends.map((f) => friendEntry(f, inviters));
    const parts = [friends, rows.incoming, rows.outgoing, rows.blocked, inv.map((i) => [i.id, i.from, i.fromName])];
    const pe = party ? partyEntry(uid) : null;
    if (pe) parts.push(pe.hashed);
    const hashed = JSON.stringify(parts);
    const view = {
      version: `${epoch}.${crypto.createHash('sha256').update(hashed).digest('base64url').slice(0, 22)}`,
      friends,
      incoming: rows.incoming,
      outgoing: rows.outgoing,
      blocked: rows.blocked,
      invites: inv.map((i) => ({
        id: i.id, from: { user_id: i.from, username: i.fromName }, expires_in: Math.max(1, Math.ceil((i.expiresAt - t) / 1000)),
      })),
    };
    if (pe) {
      view.party = pe.shown;
      if (pe.exit) view.party_exit = pe.exit;
    }
    return view;
  }

  function answerBody(view, pollAfterMs) {
    const { version, ...rest } = view;
    return { version, poll_after_ms: pollAfterMs, ...rest };
  }

  // socialRows(uid), read again while a change the hub heard of raced the read. g: the changes the rows include (gen).
  async function readRows(uid) {
    for (let i = 1; ; i++) {
      const g = gen.get(uid) || 0;
      const rows = await store.socialRows(uid);
      if ((gen.get(uid) || 0) === g || i >= READ_TRIES) return { rows, g };
    }
  }

  // A database change came after this held poll's rows were read: a read is under way, and it answers.
  function stale(entry) {
    return (gen.get(entry.uid) || 0) !== entry.readGen;
  }

  // --- held polls --------------------------------------------------------------------------------------------------

  function unhold(entry) {
    if (held.get(entry.uid) !== entry) return false;
    held.delete(entry.uid);
    timers.clear(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    return true;
  }

  function answer(entry, pollAfterMs = 0) {
    if (!unhold(entry)) return;
    touch(entry.uid, entry.install);
    entry.resolve(answerBody(buildView(entry.uid, entry.rows, entry.party), pollAfterMs));
  }

  // The client went away: nothing is sent.
  function release(entry) {
    if (!unhold(entry)) return;
    touch(entry.uid, entry.install);
    entry.resolve(null);
  }

  // Answers a held poll if its view moved. Not from rows a database change has overtaken: the read under way answers
  // (a deleted friend's seat going would otherwise answer with the friend still listed, offline).
  function answerIfMoved(entry) {
    if (held.get(entry.uid) !== entry || stale(entry)) return;
    if (buildView(entry.uid, entry.rows, entry.party).version !== entry.since) answer(entry);
  }

  async function rereadHeld(entry) {
    let read;
    try {
      read = await readRows(entry.uid);
    } catch (e) {
      logger.error(`[social] reading user ${entry.uid}'s view failed: ${e.message}`);
      return;
    }
    // Gone, or a read of a later change finished first.
    if (held.get(entry.uid) !== entry || read.g < entry.readGen) return;
    entry.rows = read.rows;
    entry.ids = idsOf(read.rows);
    entry.readGen = read.g;
    answerIfMoved(entry);
  }

  // GET /v1/me/social for account <uid>. Resolves the answer's data ({version, poll_after_ms, friends, incoming,
  // outgoing, blocked, invites}, and with party (RJ 604: the poll's party=1) `party`, and `party_exit` when there is
  // one), or null when `signal` aborted while it was held (the client went away). waitSec: the client's `wait` (clamped
  // here). install: which of the account's apps it is (X-RJ-Install). Rejects when the database read fails.
  async function poll(uid, { since = null, waitSec = 0, signal = null, party = false, install = '', mark = closeMark() } = {}) {
    // Gone before it began: it neither counts as activity nor takes the account's held poll from another device.
    if (signal && signal.aborted) return null;
    const late = () => closedSince(uid, mark, install);
    if (late()) return answerBody(buildView(uid, (await readRows(uid)).rows, party), SUPERSEDED_POLL_AFTER_MS);
    const mine = (seq.get(uid) || 0) + 1;
    seq.set(uid, mine);
    heard(uid);
    touch(uid, install);
    const older = held.get(uid);
    if (older) answer(older, SUPERSEDED_POLL_AFTER_MS);

    const { rows, g } = await readRows(uid);
    // A newer poll came while this one read: this is the older one now. Or its app closed.
    if (seq.get(uid) !== mine || late()) return answerBody(buildView(uid, rows, party), SUPERSEDED_POLL_AFTER_MS);
    if (signal && signal.aborted) {
      touch(uid, install);
      return null;
    }
    const view = buildView(uid, rows, party);
    const wait = clampWait(waitSec);
    if (since !== view.version || wait === 0) {
      touch(uid, install);
      return answerBody(view, since === view.version ? UNHELD_POLL_AFTER_MS : 0);
    }
    return new Promise((resolve) => {
      const entry = { uid, install, since, rows, ids: idsOf(rows), readGen: g, party, resolve, timer: null, signal, onAbort: null };
      held.set(uid, entry);
      entry.timer = timers.set(() => answer(entry), wait * 1000);
      if (signal) {
        entry.onAbort = () => release(entry);
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      // Changes kept racing the read (READ_TRIES) before there was a held poll to read again: read again now.
      if (stale(entry)) rereadHeld(entry);
    });
  }

  // --- what changes a view -----------------------------------------------------------------------------------------

  // The database half of these accounts' views changed (a request, accept, decline, removal, mute or block).
  function changed(uids) {
    for (const uid of new Set(uids)) {
      gen.set(uid, (gen.get(uid) || 0) + 1);
      const e = held.get(uid);
      if (e) rereadHeld(e);
    }
  }

  // These players' presence may have changed: every held poll with one of them as a friend, or (RJ 604) a party poll
  // with one of them in its party, looks again.
  function presenceChanged(uids) {
    const set = new Set(uids);
    for (const e of [...held.values()]) {
      if (e.rows.friends.some((f) => set.has(f.user_id)) || (e.party && inPartyWith(e.uid, set))) answerIfMoved(e);
    }
  }

  function inPartyWith(uid, set) {
    const mates = partyMates(uid);
    return !!mates && mates.some((m) => set.has(m));
  }

  // RJ 604: these players' party views may have changed (the registry's onParty): their held party polls look again, a
  // microtask later, so that a poll the registry heard first (the route's notePoll, just before poll() here) is seen by
  // the hub too, and its mates' views wake once with its presence and its away together.
  function partyChanged(uids) {
    const set = new Set(uids);
    queueMicrotask(() => {
      for (const uid of set) {
        const e = held.get(uid);
        if (e && e.party) answerIfMoved(e);
      }
    });
  }

  // RJ 604: user <uid>'s party as their view shows it (POST /v1/party/join's answer), or null.
  function partyView(uid) {
    return partyEntry(uid).shown;
  }

  function wakeInvitee(uid) {
    const e = held.get(uid);
    if (e) answerIfMoved(e);
  }

  // An invite goes, and its look for a closed app with it.
  function forget(key) {
    const inv = invites.get(key);
    if (!inv) return false;
    quiet(inv);
    return invites.delete(key);
  }

  function quiet(inv) {
    if (inv.timer) timers.clear(inv.timer);
    inv.timer = null;
  }

  // Whether <inv> still stands, and its invitee's app has not polled since it was made.
  function unheard(inv) {
    return invites.get(`${inv.from}>${inv.to}`) === inv && inv.expiresAt > now() && !inv.heard;
  }

  // When another push may go for that pair; not after now when one may go now.
  function nextPushAt(key) {
    return pushedAt.has(key) ? pushedAt.get(key) + PUSH_EVERY_MS : -Infinity;
  }

  // An in-app invite from <from> (named fromName) to <to>, replacing or renewing any earlier one between them that way.
  // The route has checked the friendship. canPush (RJ 497): push.canPush(to), read just before. Returns {id,
  // expires_in}; the push, when one is due, waits for pushInvite().
  function invite(from, fromName, to, { canPush = false } = {}) {
    const t = now();
    const key = `${from}>${to}`;
    const closed = presence(to) === 'offline';
    const pushed = closed && canPush;
    let inv = invites.get(key);
    if (!inv || !unheard(inv)) {
      forget(key);
      inv = { id: newInviteId(), from, fromName: '', to, createdAt: t, expiresAt: 0, heard: false, due: false, timer: null };
      invites.set(key, inv);
    }
    inv.fromName = String(fromName);
    inv.createdAt = t;
    inv.expiresAt = Math.max(inv.expiresAt, t + (pushed ? PUSHED_INVITE_TTL_MS : INVITE_TTL_MS));
    const next = nextPushAt(key);
    inv.due = pushed && next <= t;
    if (pushed) quiet(inv);
    if (!closed && !inv.timer && push.providers().length) inv.timer = timers.set(() => lookAgain(inv), CLOSED_APP_MS);
    wakeInvitee(to);
    const until = inv.due ? t + PUSH_EVERY_MS : next;
    const lasts = inv.expiresAt - t > INVITE_TTL_MS && until > t;
    return { id: inv.id, expires_in: lasts ? Math.ceil((until - t) / 1000) : INVITE_TTL_MS / 1000 };
  }

  function sendPush(inv, at) {
    inv.due = false;
    pushedAt.set(`${inv.from}>${inv.to}`, at);
    push.deliver({
      id: inv.id, from: inv.from, fromName: inv.fromName, to: inv.to,
      live: () => (unheard(inv) ? { expiresAt: inv.expiresAt } : null),
    });
  }

  // RJ 497: the inviter has <from>'s answer: their invite to <to>'s push goes now, if it is due one.
  function pushInvite(from, to) {
    const inv = invites.get(`${from}>${to}`);
    if (!inv || !inv.due) return;
    sendPush(inv, inv.createdAt);
  }

  // RJ 497: CLOSED_APP_MS after an invite to a friend who was not offline. No poll since: their app is closed after all.
  async function lookAgain(inv) {
    inv.timer = null;
    if (!unheard(inv) || !(await push.canPush(inv.to)) || !unheard(inv)) return;
    inv.expiresAt = Math.max(inv.expiresAt, inv.createdAt + PUSHED_INVITE_TTL_MS);
    if (nextPushAt(`${inv.from}>${inv.to}`) <= now()) sendPush(inv, now());
  }

  // RJ 497: a poll of <uid>'s arrived (the route says so of one it refuses, too): their app is open, and has, or is
  // about to have, every invite out to them.
  function heard(uid) {
    for (const inv of invites.values()) {
      if (inv.to !== uid) continue;
      inv.heard = true;
      quiet(inv);
    }
  }

  // RJ 497: these accounts' phones changed (an address kept, moved or gone): their friends' views (`notify`) are read
  // again. While this brain can push to nobody no view shows it, and the sweep reads them all when that changes.
  async function pushChanged(uids) {
    if (!uids.length || !push.providers().length) return;
    try {
      for (const uid of new Set(uids)) changed(await store.friendIds(uid));
    } catch (e) {
      logger.error(`[social] reading whose friends' phones changed failed: ${e.message}`);
    }
  }

  // RJ 602: who has a live invite out to <uid>, the uids (what lets them into an INVITE ONLY lobby).
  function invitersOf(uid) {
    return invitesTo(uid).map((i) => i.from);
  }

  // Drops <from>'s invite to <to>, if any (the invitee joined the inviter).
  function dropInvite(from, to) {
    if (forget(`${from}>${to}`)) wakeInvitee(to);
  }

  // A friendship ended, or a block came between a and b: their invites both ways go, and both views are read again.
  function pairEnded(a, b) {
    forget(`${a}>${b}`);
    forget(`${b}>${a}`);
    changed([a, b]);
  }

  // Account <uid> was deleted (DELETE /v1/me, the guest cull): its invites both ways go, and every held poll whose
  // view names it reads the database again (the rows went with the account).
  function userDeleted(uid) {
    const touched = [uid];
    for (const [k, inv] of invites) {
      if (inv.from === uid || inv.to === uid) {
        forget(k);
        touched.push(inv.to);
      }
    }
    for (const e of held.values()) if (e.ids.has(uid)) touched.push(e.uid);
    seen.delete(uid);
    installs.delete(uid);
    seq.delete(uid);
    changed(touched);
  }

  // --- the sweep ---------------------------------------------------------------------------------------------------

  // Expired invites go (their invitees' polls look again); accounts that stopped polling go offline (their friends'
  // polls look again); bookkeeping for accounts long gone is forgotten.
  function sweep() {
    const t = now();
    const invitees = new Set();
    for (const [k, inv] of invites) {
      if (inv.expiresAt <= t) {
        forget(k);
        invitees.add(inv.to);
      }
    }
    for (const uid of invitees) wakeInvitee(uid);
    const lapsed = [];
    for (const uid of online) {
      if (!isOnline(uid)) {
        online.delete(uid);
        lapsed.push(uid);
      }
    }
    for (const [uid, at] of seen) {
      if (!held.has(uid) && t - at >= ONLINE_MS) seen.delete(uid);
    }
    for (const [uid, apps] of installs) {
      for (const [i, at] of apps) if (t - at >= ONLINE_MS) apps.delete(i);
      if (!apps.size) installs.delete(uid);
    }
    // A change counter or poll number matters only while the account polls (a read under way, a held poll): the rest
    // go, so a write naming any account (a block, a request) leaves nothing behind for long.
    for (const m of [gen, seq]) for (const uid of m.keys()) if (!held.has(uid) && !seen.has(uid)) m.delete(uid);
    if (lapsed.length) presenceChanged(lapsed);
    for (const [k, at] of pushedAt) if (t - at >= PUSH_EVERY_MS) pushedAt.delete(k);
    for (const [k, c] of closes) if (t - c.at >= CLOSE_KEPT_MS) closes.delete(k); // no request runs that long
    const can = push.providers().join();
    if (can !== pushable) {
      pushable = can;
      changed([...held.keys()]);
    }
  }

  return {
    poll, changed, presenceChanged, invite, invitersOf, dropInvite, pairEnded, userDeleted, sweep, presence, clampWait, closed, closeMark, closedSince, isOpen,
    epoch, partyChanged, partyView, canPush: push.canPush, pushInvite, heard, pushChanged,
    start() {
      if (!sweepTimer) {
        sweepTimer = setInterval(() => {
          try {
            sweep();
          } catch (e) {
            logger.error('[social] sweep failed:', e);
          }
        }, SWEEP_MS);
        sweepTimer.unref();
      }
    },
    stop() {
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
      for (const inv of invites.values()) quiet(inv);
    },
    // Tests and diagnostics.
    get held() { return held; },
    get invites() { return invites; },
    get online() { return online; },
    get counts() { return { gen: gen.size, seq: seq.size, seen: seen.size }; },
    get closes() { return closes; },
    get pushedAt() { return pushedAt; },
  };
}

module.exports = {
  createSocialHub, clampWait, WAIT_CAP_SEC, ONLINE_MS, OPEN_GRACE_MS, INVITE_TTL_MS, PUSHED_INVITE_TTL_MS, PUSH_EVERY_MS,
  CLOSED_APP_MS, SWEEP_MS, SUPERSEDED_POLL_AFTER_MS, UNHELD_POLL_AFTER_MS,
};
