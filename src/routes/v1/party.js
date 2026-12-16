'use strict';
// Parties (RJ 604 stage 1; Wobble Planet specs/friends.md, 2.9):
//   POST /v1/party/join   🔒 {friend: <user_id>} | {invite: <id>} -> {party} | {party: null}
//   POST /v1/party/leave  🔒 {}                                    -> {}
// Neither is a multiplayer route (gates 4 and 5 do not apply). Taking a seat in the leader's lobby is
// POST /v1/match/join {mode: "join_party"} (match.js, the registry); the party itself is the registry's
// (match/registry.js, match/parties.js), and each member's view of it the social hub's (social/hub.js).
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
//   members. Joining a party you are already in answers it again.
// - A join that put the caller in a party reads it all again against the members as they are now, as join_user's
//   recheck does (routes/v1/match.js): a block or unfriend that landed between the first read and the join, or a
//   member who joined meanwhile with a block against the caller, takes the caller out again (LEAVE's path) and refuses
//   the join (NOT_FRIENDS, INVITE_INVALID, PARTY_UNAVAILABLE). A block or unfriend landing after that is the block and
//   unfriend routes' (they tell the registry after their write). Two joiners with a block between them who join at once
//   may both be refused.
// - ok {party}: the caller's view of the party, as the long-poll's `party` (its `call` when the leader holds a seat).
//   Joining by {friend} drops that friend's in-app invites to the caller; {party: null} keeps them (the client follows
//   by join_user next, and an INVITE ONLY lobby may need them).
//
// POST /v1/party/leave: ok {} in a party or not, flags or not, and never limited (gap-fill: leaving must always work).

const { fail, sendOk } = require('../../contract/envelope');
const friendStore = require('../../storage/friends');
const userStore = require('../../storage/users');
const inviteStore = require('../../storage/invites');
const { route, body, requireUserId } = require('./util');
const { INVITES_OFF } = require('./invites');

const HOUR_MS = 60 * 60 * 1000;
const JOINS_PER_HOUR = 300;

function partiesOn(config) {
  const f = config().flags;
  return f.parties === true && f.friends === true;
}

// match: the registry. social: the hub (invitersOf, dropInvite, partyView). friends: storage/friends.js; accounts:
// {findAccount} (storage/users.js); invites: {findInvite} (storage/invites.js); tests pass their own.
function registerPartyRoutes(router, {
  requireSession, config, limiter, rateLimited, now = () => Date.now(), match, social, friends = friendStore,
  accounts = userStore, invites = inviteStore,
}) {
  router.post('/party/join', requireSession, route(async (req, res) => {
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
    if (r.joined) {
      const raced = (await inviterAgain()) || (await blockWith(match.partyMates(me.user_id) || []));
      if (raced) {
        await match.leaveParty(me.user_id, `its join raced a block or unfriend: ${raced}`);
        fail(raced);
      }
    }
    if (byFriend) social.dropInvite(friendId, me.user_id);
    sendOk(res, { party: social.partyView(me.user_id) });
  }));

  router.post('/party/leave', requireSession, route(async (req, res) => {
    await match.leaveParty(req.session.uid);
    sendOk(res, {});
  }));
}

module.exports = { registerPartyRoutes, partiesOn, JOINS_PER_HOUR };
