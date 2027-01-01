'use strict';
// Parties (RJ 604 stage 1; Wobble Planet specs/friends.md, 2.9):
//   POST /v1/party/join    🔒 {friend: <user_id>} | {invite: <id>} -> {party} | {party: null}
//   POST /v1/party/leave   🔒 {}                                    -> {}
//   POST /v1/party/kick    🔒 {user_id}                             -> {party}
//   POST /v1/party/return  🔒 {ref?}                                -> {party}
//   POST /v1/party/away    🔒 {}                                    -> {}
// None is a multiplayer route (gates 4 and 5 do not apply). Taking a seat in the party's lobby is
// POST /v1/match/join {mode: "join_party"} (match.js, the registry); the party itself is the registry's
// (match/registry.js, match/parties.js), and each member's view of it the social hub's (social/hub.js). GET
// /v1/party/room (RJ 614) is a WebSocket, not a route: social/partyRoom.js.
//
// POST /v1/party/join accepts an invite into the inviter's party. In order:
// - the session; VALIDATION for the body's shape (exactly one of `friend` and `invite`; a friend that is no user id; an
//   invite that is no string);
// - ok {party: null} while parties are off (flags.parties, or flags.friends, which the party's long-poll needs): the
//   client then follows the inviter as before (join_user);
// - AUTH_INVALID for a gone account; RATE_LIMITED past JOINS_PER_HOUR (party-join-uid, gap-fill: the spec names none;
//   generous, so only a script meets it);
// - {friend}: ACCOUNT_REQUIRED for a guest; NOT_FRIENDS unless accepted friends with no block either way (yourself
//   included); INVITE_INVALID unless that friend has a live in-app invite out to the caller (gap-fill: the friendship
//   first, as join_user {friend} checks it);
// - {invite}: as join_user {invite}: VALIDATION while flags.invites is off; INVITE_INVALID for an unknown, expired or
//   malformed id, or a block either way with its inviter; VALIDATION "That's your own invite.";
// - PARTY_UNAVAILABLE when the caller has a block either way with any member of the party they would join (it names no
//   one), read with the inviter's relation again before the registry's lock (nothing under it touches the database);
// - then the registry (joinParty), under its lock: ok {party: null} when the inviter cannot have a party (their app has
//   not polled with party=1 within a follow window, and they lead none: a build without parties); PARTY_FULL at 4
//   members; PARTY_OTHER_VERSION against the party's protocol (its message, action and details.update say who must
//   update); PARTY_MATCH_FULL ("<LEADER>'s match is full. Try again when a seat opens.") while the party is in a lobby
//   with no free seat for the caller. Joining a party you are already in answers it again. RJ 612: before its lock the
//   registry reads the caller's loadout, and the inviter's and their party's members' where not known (storage/shop.js
//   partyLoadout), so {party} carries what each member wears; a read that fails refuses nothing (logged). AUTH_INVALID
//   when the caller's finds no such account: deleted since the account check above (not while the shop is closed: no
//   read).
// - RJ 632: a party made around an inviter with no app open (social.isOpen()) has them `away` from its first moment.
// - A join that put the caller in a party reads it all again against the members as they are now, as join_user's
//   recheck does (routes/v1/match.js): a block or unfriend that landed between the first read and the join, or a
//   member who joined meanwhile with a block against the caller, takes the caller out again (LEAVE's path) and refuses
//   the join (NOT_FRIENDS, INVITE_INVALID, PARTY_UNAVAILABLE). A block or unfriend landing after that is the block and
//   unfriend routes' (they tell the registry after their write). Two joiners with a block between them who join at once
//   may both be refused.
// - ok {party}: the caller's view of the party, as the long-poll's `party` (its `call` when the party is in a lobby and
//   the caller is not seated there). No refusal uses an invite up: only a join that succeeds (ok {party}) drops the
//   inviter's in-app invites to the caller (gap-fill: by a link too); {party: null} keeps them (the client follows by
//   join_user next, and an INVITE ONLY lobby may need them). An invite link is never used up.
//
// POST /v1/party/leave: ok {} in a party or not, flags or not; RATE_LIMITED past LEAVES_PER_HOUR (party-leave-uid,
//   gap-fill: as generous as party/join's, so only a script meets it -- every leave a client sends is the player's or its
//   outbox's).
// POST /v1/party/kick {user_id}: VALIDATION for a user_id that is no user id, while parties are off, unless the caller
//   leads a party, or unless user_id is another of its members; else that member goes (`kicked`), and the answer is the
//   caller's view of the party (null when it ended: a party of one). Not limited (gap-fill: the leader's alone).
// POST /v1/party/return {ref?} (BRING PARTY): VALIDATION for a ref that is no string (or empty, or over REF_MAX), while
//   parties are off, or unless the caller leads a party; else the party leaves its lobby -- nothing to do when it holds
//   no seat, or, given ref, when its lobby's ref is not that one (a return sent again late never takes the party out of
//   a newer lobby) -- and the answer is the caller's view.
// POST /v1/party/away: ok {} in a party or not, flags or not; RATE_LIMITED past AWAYS_PER_HOUR (party-away-uid, as
//   leave): the caller's app is away until its next poll.

const { fail, sendOk } = require('../../contract/envelope');
const friendStore = require('../../storage/friends');
const userStore = require('../../storage/users');
const inviteStore = require('../../storage/invites');
const { route, body, requireUserId } = require('./util');
const { INVITES_OFF } = require('./invites');

const HOUR_MS = 60 * 60 * 1000;
const JOINS_PER_HOUR = 300;
const LEAVES_PER_HOUR = 300;
// The longest `ref` party/return reads (a lobby's ref is 12 characters).
const REF_MAX = 64;
const AWAYS_PER_HOUR = 300;

function partiesOn(config) {
  const f = config().flags;
  return f.parties === true && f.friends === true;
}

// match: the registry. social: the hub (invitersOf, dropInvite, partyView, isOpen). friends: storage/friends.js; accounts:
// {findAccount} (storage/users.js); invites: {findInvite} (storage/invites.js); tests pass their own.
function registerPartyRoutes(router, {
  requireSession, config, limiter, rateLimited, now = () => Date.now(), match, social, friends = friendStore,
  accounts = userStore, invites = inviteStore,
}) {
  router.post('/party/join', requireSession, route(async (req, res) => {
    const mark = social.closeMark();
    const b = body(req);
    const byFriend = b.friend !== undefined;
    if (byFriend === (b.invite !== undefined)) fail('VALIDATION', { message: 'Send the invite to join, or the friend.' });
    const friendId = byFriend ? requireUserId(b.friend) : null;
    if (!byFriend && typeof b.invite !== 'string') fail('VALIDATION', { message: 'Send the invite to join.' });
    if (!partiesOn(config)) {
      sendOk(res, { party: null });
      return;
    }
    const me = await accounts.findAccount(req.session.uid);
    if (!me) fail('AUTH_INVALID');
    rateLimited(limiter.hit('party-join-uid', String(me.user_id), JOINS_PER_HOUR, HOUR_MS));

    let inviter;
    if (byFriend) {
      if (me.guest) fail('ACCOUNT_REQUIRED');
      const rel = friendId === me.user_id ? { friends: false } : await friends.friendRelation(me.user_id, friendId);
      if (!rel.friends || rel.blocked) fail('NOT_FRIENDS');
      if (!social.invitersOf(me.user_id).includes(friendId)) fail('INVITE_INVALID');
      inviter = { uid: friendId, uname: rel.username, guest: false };
    } else {
      if (config().flags.invites !== true) fail('VALIDATION', { message: INVITES_OFF });
      const id = inviteStore.normalizeInviteId(b.invite);
      const invite = id ? await invites.findInvite(id, { now: now() }) : null;
      if (!invite) fail('INVITE_INVALID');
      if (invite.user_id === me.user_id) fail('VALIDATION', { message: "That's your own invite." });
      if (await friends.blockedEitherWay(me.user_id, invite.user_id)) fail('INVITE_INVALID');
      inviter = { uid: invite.user_id, uname: invite.username };
    }
    inviter.open = social.isOpen(inviter.uid);

    // Outside the registry's lock: a block between the caller and any member of <uids> but the inviter (the inviter's
    // relation is read just above, and again after the join).
    const blockWith = async (uids) => {
      for (const u of uids) {
        if (u === me.user_id || u === inviter.uid) continue;
        if (await friends.blockedEitherWay(me.user_id, u)) return 'PARTY_UNAVAILABLE';
      }
      return null;
    };
    const inviterAgain = async () => {
      if (byFriend) {
        const again = await friends.friendRelation(me.user_id, friendId);
        return !again.friends || again.blocked ? 'NOT_FRIENDS' : null;
      }
      return (await friends.blockedEitherWay(me.user_id, inviter.uid)) ? 'INVITE_INVALID' : null;
    };
    const refused = await blockWith(match.partyMates(inviter.uid) || []);
    if (refused) fail(refused);
    // RJ 632: the caller's app may close while this is on its way, with no party to leave yet: looked at before the join
    // and after it.
    const closed = () => social.closedSince(me.user_id, mark);
    if (closed()) fail('INVITE_INVALID');
    const c = req.rjClient;
    const r = await match.joinParty({
      uid: me.user_id, uname: me.username, guest: me.guest, inviter, via: byFriend ? 'friend' : 'link',
      wire: c.wire, fp: c.fp,
    });
    if (r.result === 'error') fail(r.code, r.opts || {});
    if (r.party === null) {
      sendOk(res, { party: null });
      return;
    }
    if (r.joined && closed()) {
      await match.leaveParty(me.user_id, 'their app closed as they joined');
      fail('INVITE_INVALID');
    }
    if (r.joined) {
      const raced = (await inviterAgain()) || (await blockWith(match.partyMates(me.user_id) || []));
      if (raced) {
        await match.leaveParty(me.user_id, `its join raced a block or unfriend: ${raced}`);
        fail(raced);
      }
    }
    social.dropInvite(inviter.uid, me.user_id);
    sendOk(res, { party: social.partyView(me.user_id) });
  }));

  router.post('/party/leave', requireSession, route(async (req, res) => {
    rateLimited(limiter.hit('party-leave-uid', String(req.session.uid), LEAVES_PER_HOUR, HOUR_MS));
    await match.leaveParty(req.session.uid);
    sendOk(res, {});
  }));

  router.post('/party/kick', requireSession, route(async (req, res) => {
    const target = requireUserId(body(req).user_id);
    const r = await match.kickParty(req.session.uid, target);
    if (r.result === 'error') fail(r.code, r.opts || {});
    sendOk(res, { party: social.partyView(req.session.uid) });
  }));

  router.post('/party/return', requireSession, route(async (req, res) => {
    const ref = body(req).ref;
    if (ref !== undefined && ref !== null && (typeof ref !== 'string' || ref === '' || ref.length > REF_MAX)) {
      fail('VALIDATION', { message: "Send the lobby's ref, or none." });
    }
    const r = await match.returnParty(req.session.uid, typeof ref === 'string' ? ref : null);
    if (r.result === 'error') fail(r.code, r.opts || {});
    sendOk(res, { party: social.partyView(req.session.uid) });
  }));

  router.post('/party/away', requireSession, route(async (req, res) => {
    rateLimited(limiter.hit('party-away-uid', String(req.session.uid), AWAYS_PER_HOUR, HOUR_MS));
    match.markAway(req.session.uid);
    sendOk(res, {});
  }));
}

module.exports = { registerPartyRoutes, partiesOn, JOINS_PER_HOUR, LEAVES_PER_HOUR, AWAYS_PER_HOUR };
