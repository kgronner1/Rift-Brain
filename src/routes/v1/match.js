'use strict';
// Matchmaking (spec 4.10, M4):
//   POST   /v1/match/join     🔒🎮 {mode: quickplay|create_private|join_user|join_party, invite?, friend?}
//            ok {host, port, join_token, private_code?} | queued (kind lobby, or follow) | LOBBY_NOT_FOUND | LOBBY_FULL |
//            LOBBY_WRONG_VERSION | NO_CAPACITY | UPDATE_REQUIRED | SERVER_BEHIND | MAINTENANCE (clientHeaders) |
//            INVITE_INVALID (join_user {invite}) | ACCOUNT_REQUIRED, NOT_FRIENDS, LOBBY_INVITE_ONLY (join_user {friend}) |
//            PARTY_AWAY (a party's leader)
// join_private {code}, a private lobby by its code, is retired (RJ 605): no build at alpha's floor sends it. One that
// still does (an old dev build) is told UPDATE_REQUIRED, which every build shows with its Update button.
// join_user (RJ 458; Wobble Planet specs/invite-links.md, 2.3), in order: VALIDATION while flags.invites is off, or
// with no `invite` string; AUTH_INVALID for a gone caller; INVITE_INVALID for an invite unknown, expired or malformed,
// or (RJ 496, gap-fill) whose inviter and the caller have a block between them either way, which then looks like any
// dead link; VALIDATION for the caller's own invite; then the registry (match/registry.js): LOBBY_WRONG_VERSION, a
// seat, the lobby wait, or a follow ticket.
// join_user {friend: <user_id>} (RJ 496; Wobble Planet specs/friends.md, 2.3) is the same join, authorized by
// friendship instead of an invite: VALIDATION while flags.friends is off (messages.FRIENDS_OFF) or for a friend that is
// no user id; AUTH_INVALID; ACCOUNT_REQUIRED for a guest (gap-fill: as every friends route); NOT_FRIENDS unless the
// two are accepted friends with no block either way; then the registry. Any friend may follow any friend, invited or
// not, into a public or private lobby -- but a private lobby its host made INVITE ONLY (RJ 602, specs/friends.md 2.8)
// is LOBBY_INVITE_ONLY unless a player seated there has a live in-app invite out to the caller (the hub's
// invitersOf(), passed to the registry as `invitedBy`). A join that is not refused drops the friend's in-app invite to
// the caller.
// Exactly one of `invite` and `friend`: both or neither is VALIDATION. flags.invites governs only the link half.
// join_party (RJ 604; Wobble Planet specs/friends.md, 2.9): a party member into the party's lobby: AUTH_INVALID; then
// the registry (VALIDATION while parties are off, outside a party, or for its leader without a kept seat;
// LOBBY_NOT_FOUND "<name> isn't in a lobby right now."; LOBBY_WRONG_VERSION; a seat of their own there again (seated or
// reserved: a fresh reservation, never a second), else the seat held or kept for them as a 60 s reservation, else a
// free seat, else LOBBY_FULL; no lobby wait; nothing changes before a refusal). Guests may.
// RJ 604, every other mode: a party member's join takes them out of the party first (join_user {friend} naming their
// own leader is join_party); the leader's is PARTY_AWAY while a member is away, then only into a lobby with a free seat
// for each member (LOBBY_FULL "That lobby doesn't have room for your party."; Quickplay counts every member).
// Lobby-wait tickets are polled at /v1/queue/:ticket (queue.js), which this registry shares with admission (M6).
// The client's protocol is its X-RJ-Wire / X-RJ-Wire-Fp headers. The join token is never logged: it is only ever in
// a response body, and request bodies and responses are not logged.

const { fail } = require('../../contract/envelope');
const { answer } = require('./queue');
const { getDB } = require('../../db');
const { route, body, requireUserId } = require('./util');
const inviteStorage = require('../../storage/invites');
const friendStorage = require('../../storage/friends');
const { INVITES_OFF } = require('./invites');
const { requireFriendsOn } = require('./friends');

const MODES = ['quickplay', 'create_private', 'join_user', 'join_party'];
const CODES_RETIRED = 'Lobby codes are gone. Update Rift Jumpers to join your friends.';

async function findUserInDb(uid) {
  const [rows] = await getDB().execute('SELECT user_id, username, is_guest FROM users WHERE user_id = ? LIMIT 1', [uid]);
  return rows[0] ? { user_id: Number(rows[0].user_id), username: String(rows[0].username), guest: Number(rows[0].is_guest) === 1 } : null;
}

// match: match/registry.js's createMatchRegistry(). findUser: uid -> {user_id, username, guest?} | null (tests inject
// it). invites: {findInvite(id, {now})} (storage/invites.js); friends: {friendRelation, blockedEitherWay}
// (storage/friends.js); tests inject both. social: social/hub.js's hub (dropInvite), or null.
function registerMatchRoutes(router, {
  requireSession, match, config, now = () => Date.now(), findUser = findUserInDb, invites = inviteStorage,
  friends = friendStorage, social = null,
}) {
  // RJ 496: a block (or, for {friend}, the friendship's end) that landed between the checks above and the join. Its
  // route dropped the follows between the two before this one's ticket or seat existed, so this join undoes its own
  // (the caller's only reservation and tickets: a join gives up the rest) and is refused, as it would have been a
  // moment later. The block's write commits before its route drops anything, so one of the two always sees the other.
  async function recheckJoin(uid, inviterUid, asFriend) {
    let ok = false;
    try {
      if (asFriend) {
        const rel = await friends.friendRelation(uid, inviterUid);
        ok = rel.friends && !rel.blocked;
      } else {
        ok = !(await friends.blockedEitherWay(uid, inviterUid));
      }
    } finally {
      if (!ok) await match.releasePlayer(uid);
    }
    if (!ok) fail(asFriend ? 'NOT_FRIENDS' : 'INVITE_INVALID');
  }

  router.post('/match/join', requireSession, route(async (req, res) => {
    const b = body(req);
    if (b.mode === 'join_private') fail('UPDATE_REQUIRED', { message: CODES_RETIRED });
    if (!MODES.includes(b.mode)) fail('VALIDATION', { message: 'Choose quickplay, create_private, join_user or join_party.' });
    let friendId = null;
    if (b.mode === 'join_user') {
      if ((b.invite === undefined) === (b.friend === undefined)) fail('VALIDATION', { message: 'Send the invite to join, or the friend.' });
      if (b.friend !== undefined) {
        requireFriendsOn(config);
        friendId = requireUserId(b.friend);
      } else {
        if (config().flags.invites !== true) fail('VALIDATION', { message: INVITES_OFF });
        if (typeof b.invite !== 'string') fail('VALIDATION', { message: 'Send the invite to join.' });
      }
    }
    const user = await findUser(req.session.uid);
    if (!user) fail('AUTH_INVALID');
    let inviter = null;
    if (friendId !== null) {
      if (user.guest) fail('ACCOUNT_REQUIRED');
      const rel = friendId === user.user_id ? { friends: false } : await friends.friendRelation(user.user_id, friendId);
      if (!rel.friends || rel.blocked) fail('NOT_FRIENDS');
      inviter = { uid: friendId, uname: rel.username, friend: true };
    } else if (b.mode === 'join_user') {
      const id = inviteStorage.normalizeInviteId(b.invite);
      const invite = id ? await invites.findInvite(id, { now: now() }) : null;
      if (!invite) fail('INVITE_INVALID');
      if (invite.user_id === user.user_id) fail('VALIDATION', { message: "That's your own invite." });
      if (await friends.blockedEitherWay(user.user_id, invite.user_id)) fail('INVITE_INVALID');
      inviter = { uid: invite.user_id, uname: invite.username };
    }
    const c = req.rjClient;
    const invitedBy = friendId !== null && social ? social.invitersOf(user.user_id) : [];
    const r = await match.join({
      mode: b.mode, inviter, uid: user.user_id, uname: user.username, install: c.install,
      wire: c.wire, fp: c.fp.toLowerCase(), invitedBy,
    });
    if (inviter && r.result !== 'error') await recheckJoin(user.user_id, inviter.uid, friendId !== null);
    if (friendId !== null && r.result !== 'error' && social) social.dropInvite(friendId, user.user_id);
    answer(res, r);
  }));
}

module.exports = { registerMatchRoutes, MODES, CODES_RETIRED };
