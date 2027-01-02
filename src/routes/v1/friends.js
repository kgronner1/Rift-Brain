'use strict';
// Friends, mutes and blocks, the social long-poll and in-app invites (RJ 496; Wobble Planet specs/friends.md, 2.1-2.3):
//   POST   /v1/friends/requests                 🔒 {username} | {user_id}  -> {status: "pending" | "accepted"}
//   POST   /v1/friends/requests/:user_id/accept 🔒 {}                       -> {status: "accepted"}
//   POST   /v1/friends/requests/:user_id/decline 🔒 {}                      -> {}
//   DELETE /v1/friends/:user_id                 🔒                          -> {}
//   POST   /v1/friends/:user_id/invite          🔒 {}                       -> {invite: {id, expires_in}}
//   GET    /v1/me/social?since=&wait=&party=1   🔒                          -> the view (social/hub.js), held up to 25 s
//   POST   /v1/blocks                           🔒 {user_id, kind: "mute" | "block"} -> {}
//   DELETE /v1/blocks/:user_id                  🔒                          -> {}
//   GET    /v1/me/blocks                        🔒                          -> {blocked: [{user_id, username, kind}]}
// None is a multiplayer route (gates 4 and 5 do not apply).
//
// Every friends route checks, in order: the session; VALIDATION "Friends are off right now." (config
// messages.FRIENDS_OFF overrides the text) while flags.friends is false; the request's own shape (VALIDATION); the
// account: AUTH_INVALID when it is gone, ACCOUNT_REQUIRED for a guest; then its rate limits; then the work. The block
// routes and GET /v1/me/blocks skip the flag and take guests (a player being harassed need not sign up first).
//
// - A request: USER_NOT_FOUND for no such account or a guest; VALIDATION "You can't add that player." for yourself,
//   already friends, already asked, or a block either way (one text for all four, so a block is not given away);
//   FRIEND_LIMIT (either side at 100 friends, or 50 requests out); RATE_LIMITED, 30 an hour (friend-request-uid). When
//   the other had already asked, the two requests meet: accepted.
// - Accept: VALIDATION when there is no such request; FRIEND_LIMIT. Decline and DELETE are idempotent; the requester
//   is not told of a decline (the request just disappears from their view).
// - A block (60 an hour, block-uid): USER_NOT_FOUND, VALIDATION for yourself. A block also ends the friendship and any
//   request both ways, drops the in-app invites both ways (the hub) and every follow ticket between the two (the
//   registry). A mute changes only the muter's own view: the other is never told.
// - An in-app invite: NOT_FRIENDS unless accepted friends with no block either way; RATE_LIMITED 60 an hour
//   (friend-invite-uid) and one a pair per 10 s (friend-invite-pair, the inviter to the invitee: gap-fill).
//   RJ 497 (Wobble Planet specs/push.md, 2.3; the rules are social/hub.js's, the sending src/push/'s): a friend who is
//   offline and can be notified is pushed the invite, once the inviter has been answered. expires_in is how long the
//   inviter's app shows SENT: never less than the pair limit, whose refusal another INVITE would meet (gap-fill).
//   Nothing in the answer, or in what it waits for, depends on the friend having muted the inviter.
// - Accept, decline, DELETE /v1/friends and DELETE /v1/blocks: RATE_LIMITED past WRITES_PER_HOUR together
//   (friend-write-uid; gap-fill: the spec names none; generous, so only a script meets it).
// - The long-poll: RATE_LIMITED past SOCIAL_POLLS_PER_HOUR (social-poll-uid). Gap-fill, against the spec's 120 an
//   hour: a held poll answered at `wait` is followed at once by the next, so a client polling as the contract says
//   makes ~144 an hour when nothing happens, plus one per change; 120 would refuse it within the hour. 360 leaves it
//   room and still stops a client that polls without holding. `since` longer than 64 characters counts as none; `wait`
//   is whole seconds, capped at 25 (anything else is 0). A poll whose client goes away while held is answered with
//   nothing and forgotten (the response's close).
// - Parties (RJ 604; specs/friends.md, 2.9): a poll with party=1 (exactly "1") gets the view with `party`, and a guest
//   sending it gets the view (empty friend lists, their blocks, the party) instead of ACCOUNT_REQUIRED; without it,
//   everything is as before. Every poll tells the registry (notePoll): a party member's app is heard from (its away
//   mark ends), its protocol is its X-RJ-Wire / X-RJ-Wire-Fp, and party=1 marks the app as one with parties for a
//   follow window. A block between two members of one party takes the blocker out of it (the blocked one, when the
//   blocker leads); the end of a friendship takes out a member who joined by the other's in-app invite
//   (registry.partyBlock / partyUnfriend; `removed`).
// Every write tells the hub whose views changed, after the database has the change.

const { fail, sendOk } = require('../../contract/envelope');
const friendStore = require('../../storage/friends');
const userStore = require('../../storage/users');
const { route, body, isObject, parseUserId, requireUserId } = require('./util');

const HOUR_MS = 60 * 60 * 1000;
const REQUESTS_PER_HOUR = 30;
const BLOCKS_PER_HOUR = 60;
const INVITES_PER_HOUR = 60;
const PAIR_INVITE_MS = 10 * 1000;
const SOCIAL_POLLS_PER_HOUR = 360;
const WRITES_PER_HOUR = 300;
const SINCE_MAX = 64;
const USERNAME_MAX = 255;

const FRIENDS_OFF = 'Friends are off right now.';
const CANT_ADD = "You can't add that player.";
const NO_REQUEST = "That friend request isn't there any more.";
const NOT_YOURSELF = "You can't mute or block yourself.";

function friendsOff(config) {
  const m = config().messages.FRIENDS_OFF;
  fail('VALIDATION', { message: (isObject(m) && typeof m.message === 'string' && m.message.trim()) || FRIENDS_OFF });
}

// Throws VALIDATION (FRIENDS_OFF) while flags.friends is false.
function requireFriendsOn(config) {
  if (config().flags.friends !== true) friendsOff(config);
}

// social: social/hub.js's hub. match: the registry (dropFollowsBetween), or null. friends: storage/friends.js;
// accounts: {findAccount} (storage/users.js); tests pass their own.
function registerFriendRoutes(router, {
  requireSession, config, limiter, rateLimited, now = () => Date.now(), social, match = null, friends = friendStore,
  accounts = userStore,
}) {
  async function account(req) {
    const me = await accounts.findAccount(req.session.uid);
    if (!me) fail('AUTH_INVALID');
    return me;
  }

  async function friendAccount(req) {
    const me = await account(req);
    if (me.guest) fail('ACCOUNT_REQUIRED');
    return me;
  }

  const writeLimit = (me) => rateLimited(limiter.hit('friend-write-uid', String(me.user_id), WRITES_PER_HOUR, HOUR_MS));

  const flagOn = (req, res, next) => {
    requireFriendsOn(config);
    next();
  };

  router.post('/friends/requests', requireSession, flagOn, route(async (req, res) => {
    const b = body(req);
    const byName = b.username !== undefined;
    if (byName === (b.user_id !== undefined)) fail('VALIDATION', { message: 'Send a username or a user_id.' });
    if (byName && (typeof b.username !== 'string' || b.username.trim() === '' || b.username.length > USERNAME_MAX)) {
      fail('VALIDATION', { message: 'Enter a username.' });
    }
    const targetId = byName ? null : requireUserId(b.user_id);
    const me = await friendAccount(req);
    rateLimited(limiter.hit('friend-request-uid', String(me.user_id), REQUESTS_PER_HOUR, HOUR_MS));
    let to = targetId;
    if (byName) {
      const user = await friends.findUserByName(b.username);
      if (!user || user.guest) fail('USER_NOT_FOUND');
      to = user.user_id;
    }
    if (to === me.user_id) fail('VALIDATION', { message: CANT_ADD });
    const r = await friends.sendFriendRequest(me.user_id, to, { now: now() });
    switch (r.error) {
      case undefined: break;
      case 'gone': fail('AUTH_INVALID'); break;
      case 'guest': fail('ACCOUNT_REQUIRED'); break;
      case 'not_found': fail('USER_NOT_FOUND'); break;
      case 'limit': fail('FRIEND_LIMIT'); break;
      default: fail('VALIDATION', { message: CANT_ADD });
    }
    social.changed([me.user_id, to]);
    sendOk(res, { status: r.status });
  }));

  router.post('/friends/requests/:user_id/accept', requireSession, flagOn, route(async (req, res) => {
    const from = requireUserId(req.params.user_id);
    const me = await friendAccount(req);
    writeLimit(me);
    const r = await friends.acceptFriendRequest(me.user_id, from, { now: now() });
    if (r.error === 'gone') fail('AUTH_INVALID');
    if (r.error === 'guest') fail('ACCOUNT_REQUIRED');
    if (r.error === 'limit') fail('FRIEND_LIMIT');
    if (r.error) fail('VALIDATION', { message: NO_REQUEST });
    social.changed([me.user_id, from]);
    sendOk(res, { status: 'accepted' });
  }));

  router.post('/friends/requests/:user_id/decline', requireSession, flagOn, route(async (req, res) => {
    const from = requireUserId(req.params.user_id);
    const me = await friendAccount(req);
    writeLimit(me);
    if (await friends.declineFriendRequest(me.user_id, from)) social.changed([me.user_id, from]);
    sendOk(res, {});
  }));

  router.delete('/friends/:user_id', requireSession, flagOn, route(async (req, res) => {
    const other = requireUserId(req.params.user_id);
    const me = await friendAccount(req);
    writeLimit(me);
    if (await friends.removeFriend(me.user_id, other)) {
      // Gap-fill: the pair's in-app invites go with the friendship, and the follows join_user {friend} made between
      // them (neither could be followed any more); a follow from an invite link stands, as the link does.
      social.pairEnded(me.user_id, other);
      if (match) {
        await match.dropFollowsBetween(me.user_id, other, { friendOnly: true });
        await match.partyUnfriend(me.user_id, other);
      }
    }
    sendOk(res, {});
  }));

  router.post('/friends/:user_id/invite', requireSession, flagOn, route(async (req, res) => {
    const mark = social.closeMark();
    const to = requireUserId(req.params.user_id);
    const me = await friendAccount(req);
    rateLimited(limiter.hit('friend-invite-uid', String(me.user_id), INVITES_PER_HOUR, HOUR_MS));
    rateLimited(limiter.hit('friend-invite-pair', `${me.user_id}>${to}`, 1, PAIR_INVITE_MS));
    const rel = to === me.user_id ? { friends: false } : await friends.friendRelation(me.user_id, to);
    if (!rel.friends || rel.blocked) fail('NOT_FRIENDS');
    const invite = social.invite(me.user_id, me.username, to, { canPush: await social.canPush(to) });
    // A block or unfriend that landed between the check and the invite dropped the pair's invites before this one
    // existed: look again now it does, and take it back (its write commits before its route drops anything, so one of
    // the two always sees the other). The same for the inviter's own app closing meanwhile (RJ 632).
    let still = false;
    try {
      const again = await friends.friendRelation(me.user_id, to);
      still = again.friends && !again.blocked && !social.closedSince(me.user_id, mark);
    } finally {
      if (!still) social.dropInvite(me.user_id, to);
    }
    if (!still) fail('NOT_FRIENDS');
    if (match) match.noteInvite(me.user_id);
    sendOk(res, { invite: { ...invite, expires_in: Math.max(invite.expires_in, PAIR_INVITE_MS / 1000) } });
    social.pushInvite(me.user_id, to);
  }));

  router.get('/me/social', requireSession, flagOn, route(async (req, res) => {
    // A poll whose client goes away: res 'close' before the response ended (Node 16+: req's own 'close' is not the
    // connection's). Listened for before the first await, so a client gone during the account's lookup is never held
    // (it would take the account's one held poll from a live device).
    const gone = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) gone.abort();
    };
    res.on('close', onClose);
    if (req.socket && req.socket.destroyed) gone.abort();
    const mark = social.closeMark();
    const { install } = req.rjClient;
    try {
      const party = req.query.party === '1';
      const me = await (party ? account(req) : friendAccount(req));
      // RJ 604: a poll is word from the app, refused RATE_LIMITED or not (a member over the limit is not away). Not one
      // whose app has closed since (RJ 632).
      const closed = social.closedSince(me.user_id, mark, install);
      if (match && !closed) {
        const c = req.rjClient;
        match.notePoll(me.user_id, { wire: c.wire, fp: c.fp, party, uname: me.username, guest: me.guest });
      }
      if (!gone.signal.aborted && !closed) social.heard(me.user_id);
      rateLimited(limiter.hit('social-poll-uid', String(me.user_id), SOCIAL_POLLS_PER_HOUR, HOUR_MS));
      const since = typeof req.query.since === 'string' && req.query.since.length <= SINCE_MAX ? req.query.since : null;
      if (gone.signal.aborted) return;
      const data = await social.poll(me.user_id, {
        since, waitSec: req.query.wait, signal: gone.signal, party, install, mark,
      });
      if (data === null || gone.signal.aborted) return;
      sendOk(res, data);
    } finally {
      res.off('close', onClose);
    }
  }));

  // --- mutes and blocks: no flag, guests too -------------------------------------------------------------------------

  router.post('/blocks', requireSession, route(async (req, res) => {
    const b = body(req);
    const other = parseUserId(b.user_id);
    if (other === null || !friends.BLOCK_KINDS.includes(b.kind)) {
      fail('VALIDATION', { message: 'Send {user_id, kind: "mute" or "block"}.' });
    }
    const me = await account(req);
    if (other === me.user_id) fail('VALIDATION', { message: NOT_YOURSELF });
    rateLimited(limiter.hit('block-uid', String(me.user_id), BLOCKS_PER_HOUR, HOUR_MS));
    const r = await friends.setBlock(me.user_id, other, b.kind, { now: now() });
    if (r.error === 'gone') fail('AUTH_INVALID');
    if (r.error === 'not_found') fail('USER_NOT_FOUND');
    if (r.error) fail('VALIDATION', { message: NOT_YOURSELF });
    if (b.kind === 'block') {
      social.pairEnded(me.user_id, other);
      if (match) {
        await match.dropFollowsBetween(me.user_id, other);
        await match.partyBlock(me.user_id, other);
      }
    } else {
      social.changed([me.user_id]);
    }
    sendOk(res, {});
  }));

  router.delete('/blocks/:user_id', requireSession, route(async (req, res) => {
    const other = requireUserId(req.params.user_id);
    const me = await account(req);
    writeLimit(me);
    if (await friends.removeBlock(me.user_id, other)) social.changed([me.user_id]);
    sendOk(res, {});
  }));

  router.get('/me/blocks', requireSession, route(async (req, res) => {
    const me = await account(req);
    sendOk(res, { blocked: await friends.blockedRows(me.user_id) });
  }));
}

module.exports = {
  registerFriendRoutes, requireFriendsOn, friendsOff, FRIENDS_OFF, CANT_ADD, REQUESTS_PER_HOUR, BLOCKS_PER_HOUR,
  INVITES_PER_HOUR, PAIR_INVITE_MS, SOCIAL_POLLS_PER_HOUR, WRITES_PER_HOUR,
};
