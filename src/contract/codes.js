'use strict';
// The error code registry (spec 4.3): code -> default message, title, retry, scope, action and HTTP status.
// Routes raise fail('LOBBY_FULL') or fail('VALIDATION', { message }); envelope.js fills the rest from here, and
// config `messages.<CODE>` overrides the text (spec 4.5).
//
// Section 4 is a contract: a code is added, never renamed or removed, and its retry/scope/action never change.
// The realtime codes the game server sends live in Wobble Planet's Scripts/Net/HandshakeCodes.gd; the codes both
// registries share must agree (a test there and here: test/contract.test.js pins this table to the spec).
//
// `channels` says where a code is sent: 'http' (a /v1 response), 'handshake' (the game server's reply, M4), or
// both. Handshake-only codes are here so the two registries can be compared in one place; they have no status.

const RETRY_KINDS = Object.freeze(['never', 'backoff', 'after']);
const SCOPES = Object.freeze(['request', 'multiplayer', 'account', 'app']);
const ACTION_KINDS = Object.freeze(['dismiss', 'retry', 'open_url', 'open_store', 'login']);
const MESSAGE_MAX = 280;

const FIVE_MIN_MS = 5 * 60 * 1000;

const CODES = Object.freeze({
  UPDATE_REQUIRED: {
    status: 426,
    channels: ['http'],
    title: 'Update required',
    message: 'This version of Rift Jumpers is too old to play online. Update to keep playing.',
    retry: { kind: 'never' },
    // 'app' when the build is below min_build; clientHeaders passes it.
    scope: 'multiplayer',
    action: { kind: 'open_store', label: 'Update' },
  },
  SERVER_BEHIND: {
    status: 503,
    channels: ['http'],
    title: 'Servers updating',
    message: "The servers haven't caught up with this version of Rift Jumpers yet. Please try again in a few minutes.",
    retry: { kind: 'after', after_ms: FIVE_MIN_MS },
    scope: 'multiplayer',
    action: { kind: 'dismiss' },
  },
  MAINTENANCE: {
    status: 503,
    channels: ['http'],
    title: 'Maintenance',
    message: 'Rift Jumpers is down for maintenance. Please try again soon.',
    // after_ms runs until gates.maintenance.ends_at; clientHeaders passes it, and the scope, from config.
    retry: { kind: 'after', after_ms: FIVE_MIN_MS },
    scope: 'multiplayer',
    action: { kind: 'dismiss' },
  },
  ENV_MISMATCH: {
    status: 421,
    channels: ['http', 'handshake'],
    title: 'Wrong servers',
    message: "This build of Rift Jumpers is talking to the wrong servers. Please reinstall it from the store.",
    retry: { kind: 'never' },
    scope: 'app',
    handshakeScope: 'multiplayer',
    action: { kind: 'dismiss' },
  },
  API_UNSUPPORTED: {
    status: 400,
    channels: ['http'],
    title: 'Update required',
    message: "This version of Rift Jumpers can't talk to the servers any more. Update to keep playing.",
    retry: { kind: 'never' },
    scope: 'app',
    action: { kind: 'open_store', label: 'Update' },
  },
  AUTH_REQUIRED: {
    status: 401,
    channels: ['http'],
    title: 'Signed out',
    message: 'Please sign in to continue.',
    retry: { kind: 'never' },
    scope: 'account',
    action: { kind: 'login', label: 'Sign in' },
  },
  AUTH_EXPIRED: {
    status: 401,
    channels: ['http'],
    title: 'Signed out',
    message: 'Your session has ended. Please sign in again.',
    retry: { kind: 'never' },
    scope: 'account',
    action: { kind: 'login', label: 'Sign in' },
  },
  AUTH_INVALID: {
    status: 401,
    channels: ['http'],
    title: "Couldn't sign in",
    message: "That username, email or password isn't right.",
    retry: { kind: 'never' },
    scope: 'account',
    action: { kind: 'login', label: 'Sign in' },
  },
  VALIDATION: {
    status: 400,
    channels: ['http'],
    message: "Something in that request wasn't right. Please check it and try again.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  RATE_LIMITED: {
    status: 429,
    channels: ['http'],
    title: 'Slow down',
    message: 'Too many attempts. Please wait a minute and try again.',
    retry: { kind: 'after', after_ms: 60 * 1000 },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  LOBBY_NOT_FOUND: {
    status: 404,
    channels: ['http'],
    message: "There's no lobby with that code.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  LOBBY_FULL: {
    status: 409,
    channels: ['http', 'handshake'],
    message: 'That lobby is full.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  LOBBY_WRONG_VERSION: {
    status: 409,
    channels: ['http'],
    message: 'That lobby is running a different version of Rift Jumpers.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'open_store', label: 'Update' },
  },
  NO_CAPACITY: {
    status: 503,
    channels: ['http'],
    message: 'All the servers are busy right now. Please try again in a moment.',
    retry: { kind: 'backoff' },
    scope: 'request',
    action: { kind: 'retry', label: 'Try again' },
  },
  QUEUE_TICKET_INVALID: {
    status: 404,
    channels: ['http'],
    message: 'Your place in line has expired.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // RJ 458 (invite links; Wobble Planet specs/invite-links.md, 2.6). Their statuses are gap-fills: the client keys on
  // the body. INVITE_INVALID: POST /v1/match/join {mode: "join_user"} with an unknown or expired invite.
  INVITE_INVALID: {
    status: 404,
    channels: ['http'],
    message: 'This invite has expired; ask for a new one.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // A follow ticket's poll once its window ends with the inviter in no lobby.
  FOLLOW_TIMEOUT: {
    status: 410,
    channels: ['http'],
    message: "Your friend didn't start a match in time. Tap the invite again to keep waiting.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // RJ 496 (friends; Wobble Planet specs/friends.md, 2.7). ACCOUNT_REQUIRED: a guest at a friends route (the client
  // offers the guest upgrade, never the text alone).
  ACCOUNT_REQUIRED: {
    status: 403,
    channels: ['http'],
    message: 'Create an account to add friends.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // No such account by that name or id, or a guest (guests cannot be friended).
  USER_NOT_FOUND: {
    status: 404,
    channels: ['http'],
    message: "There's no pilot by that name.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // Either side at 100 friends, or the caller at 50 requests out.
  FRIEND_LIMIT: {
    status: 409,
    channels: ['http'],
    message: 'That friends list is full (100 friends).',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // An in-app invite or join_user {friend} to someone who is not an accepted friend, or across a block.
  NOT_FRIENDS: {
    status: 403,
    channels: ['http'],
    message: 'You can only do that with a friend.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // RJ 602: join_user {friend} into a private lobby its host made INVITE ONLY, with no live invite from a player there.
  LOBBY_INVITE_ONLY: {
    status: 403,
    channels: ['http'],
    message: 'That lobby is invite only. Ask a friend in it to invite you.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // RJ 604 (parties; Wobble Planet specs/friends.md, 2.9). PARTY_FULL: POST /v1/party/join into a party of 4.
  PARTY_FULL: {
    status: 409,
    channels: ['http'],
    message: 'That party is full (4 pilots).',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // POST /v1/party/join into a party where someone has a block either way with the caller (it names no one).
  PARTY_UNAVAILABLE: {
    status: 403,
    channels: ['http'],
    message: "You can't join that party.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // POST /v1/party/join while the party is in a lobby with no free seat for the joiner. The brain's text names the
  // leader ("<LEADER>'s match is full. Try again when a seat opens.").
  PARTY_MATCH_FULL: {
    status: 409,
    channels: ['http'],
    message: "That party's match is full. Try again when a seat opens.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // POST /v1/party/join on another protocol than the party's. The brain's text says who must update, and so does
  // details.update ("you", "them", "both"); the action is open_store (label Update) when the joiner must, else dismiss.
  // Gap-fill: the registry's default is dismiss (two of the three cases, and the neutral default text names nobody).
  PARTY_OTHER_VERSION: {
    status: 409,
    channels: ['http'],
    message: "You're on a different version of Rift Jumpers.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // A party's leader starting or joining a match (POST /v1/match/join, any mode but join_party) while a member is away.
  PARTY_AWAY: {
    status: 409,
    channels: ['http'],
    message: "Can't start or join a match with party members away.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // RJ 601 (the shop; Wobble Planet specs/shop.md, 2.7). Their statuses are gap-fills: the client keys on the body.
  // Each carries its own details and no details.reason. ITEM_LOCKED: POST /v1/shop/purchase of an accolade item whose
  // accolade the account has not earned; details.accolade_key.
  ITEM_LOCKED: {
    status: 403,
    channels: ['http'],
    message: "Earn this item's accolade to unlock it.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // A purchase the brain's balance does not cover; details.balance, details.price.
  INSUFFICIENT_PAYLOAD: {
    status: 409,
    channels: ['http'],
    message: "You don't have enough payload for that yet.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  // A purchase whose price is not the catalog's; details.price (the catalog's now).
  PRICE_CHANGED: {
    status: 409,
    channels: ['http'],
    message: "That item's price has changed. Check the new price and try again.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'dismiss' },
  },
  INTERNAL: {
    status: 500,
    channels: ['http'],
    message: 'Something went wrong on our side. Please try again.',
    retry: { kind: 'backoff' },
    scope: 'request',
    action: { kind: 'retry', label: 'Try again' },
  },
  HANDSHAKE_UNSUPPORTED: {
    status: null,
    channels: ['handshake'],
    message: "This version of Rift Jumpers can't join this match. Update to keep playing.",
    retry: { kind: 'never' },
    scope: 'multiplayer',
    action: { kind: 'open_store', label: 'Update' },
  },
  WIRE_MISMATCH: {
    status: null,
    channels: ['handshake'],
    message: "This version of Rift Jumpers can't join this match. Update to keep playing.",
    retry: { kind: 'never' },
    scope: 'multiplayer',
    // open_store when the client is older, dismiss when it is newer: the game server picks.
    action: { kind: 'open_store', label: 'Update' },
  },
  JOIN_TOKEN_INVALID: {
    status: null,
    channels: ['handshake'],
    message: "Couldn't join the match. Please try again.",
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'retry', label: 'Try again' },
  },
  JOIN_TOKEN_EXPIRED: {
    status: null,
    channels: ['handshake'],
    message: 'Joining took too long. Please try again.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'retry', label: 'Try again' },
  },
  MATCH_IN_PROGRESS: {
    status: null,
    channels: ['handshake'],
    message: 'That match has already started.',
    retry: { kind: 'never' },
    scope: 'request',
    action: { kind: 'retry', label: 'Try again' },
  },
});

function entry(code) {
  return Object.prototype.hasOwnProperty.call(CODES, code) ? CODES[code] : null;
}

function isHttpCode(code) {
  const e = entry(code);
  return !!e && e.channels.includes('http');
}

module.exports = { CODES, RETRY_KINDS, SCOPES, ACTION_KINDS, MESSAGE_MAX, entry, isHttpCode };
