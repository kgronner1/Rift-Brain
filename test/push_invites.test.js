'use strict';
// RJ 497, the hub's invite rules and `notify` (src/social/hub.js; Wobble Planet specs/push.md, 2.2, 2.3) on a fake
// clock, with the real dispatcher (src/push/index.js) over a sender that only records: each row of the invite's table;
// a closed app that still looks open, both ways; one push a pair every 2 min; the kept id; what wakes a friend's held
// poll; and the mute, as a comparison of whole transcripts: the same sequence of invites, muted and not.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSocialHub } = require('../src/social/hub');
const { createPush } = require('../src/push');
const { fakeFriends } = require('./friends_fixture');
const { fakePushStore, clockTimers, lineLogger } = require('./push_fixture');
const { T0 } = require('./match_fixture');

const USERS = { 1: { username: 'nova' }, 2: { username: 'vega' }, 3: { username: 'rigel' } };
const SEC = 1000;
const MIN = 60 * SEC;

// 1 and 2 are friends, and 2's phone is registered (unless phone: false). sent: every push, {to, invite, at, left}.
function rig({ phone = true, flags = { push: true, friends: true }, muted = false, outcome = () => ({ outcome: 'sent' }) } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const timers = clockTimers(clock);
  const friends = fakeFriends(USERS);
  const store = fakePushStore(friends);
  const logger = lineLogger();
  const view = { flags };
  const sent = [];
  const seats = new Map(); // uid -> 'lobby' | 'match'
  const sender = { async send(m) {
    sent.push({ address: m.address, invite: m.invite, title: m.title, at: clock.t - T0, left: m.expiresAt - clock.t });
    return outcome(m);
  } };
  friends.befriend(1, 2);
  if (phone) store.addPhone(2, 'fcm', 'phone-2');
  if (muted) friends.blocks.set('2>1', { kind: 'mute' });
  const push = createPush({ config: () => view, senders: { fcm: sender }, tagOf: (a, b) => `${a}-${b}`, store, now, timers, logger });
  const hub = createSocialHub({
    store: friends, push, now, timers, logger, epoch: 'ep', presenceOf: (uid) => seats.get(uid) || null,
  });
  push.onDropped(hub.pushChanged);
  // As the route does: the read, the invite, its answer, then the push.
  const invite = async (from = 1, to = 2) => {
    const answer = hub.invite(from, USERS[from].username, to, { canPush: await hub.canPush(to) });
    hub.pushInvite(from, to);
    await timers.settle();
    return answer;
  };
  const invitesOf = async (uid) => (await hub.poll(uid, {})).invites.map((i) => [i.id, i.expires_in]);
  const live = (from = 1, to = 2) => hub.invites.get(`${from}>${to}`);
  return { clock, timers, friends, store, logger, view, sent, seats, push, hub, invite, invitesOf, live };
}

function hold(hub, uid, since) {
  const p = { done: false, value: null };
  p.promise = hub.poll(uid, { since, waitSec: 25 }).then((v) => {
    p.done = true;
    p.value = v;
  });
  return p;
}

test('the table: offline and notify lives 10 min and is pushed at once; the answer says 120', async () => {
  const r = rig();
  const a = await r.invite();
  assert.equal(a.expires_in, 120);
  assert.deepEqual(r.sent, [{ address: 'phone-2', invite: a.id, title: 'nova', at: 0, left: 10 * MIN }]);
  await r.timers.advance(10 * MIN - SEC);
  assert.deepEqual(await r.invitesOf(2), [[a.id, 1]]);
  assert.deepEqual(r.hub.invitersOf(2), [1], 'and it lets them into an INVITE ONLY lobby to the end');
  await r.timers.advance(SEC);
  assert.deepEqual(await r.invitesOf(2), []);
  assert.equal(r.sent.length, 1);
});

test('the table: offline with no notify (no phone, the flag off, no key for it) lives 60 s and nothing goes', async () => {
  const noKey = rig({ phone: false });
  noKey.store.addPhone(2, 'apns', 'ab12');
  for (const r of [rig({ phone: false }), rig({ flags: { push: false, friends: true } }), noKey]) {
    const a = await r.invite();
    assert.equal(a.expires_in, 60);
    await r.timers.advance(59 * SEC);
    assert.deepEqual(await r.invitesOf(2), [[a.id, 1]]);
    await r.timers.advance(SEC);
    assert.deepEqual([await r.invitesOf(2), r.sent], [[], []]);
  }
});

test('the table: any presence but offline lives 60 s and nothing goes, while the app is open', async () => {
  for (const seat of [null, 'lobby', 'match']) {
    const r = rig();
    if (seat) r.seats.set(2, seat);
    const first = await r.hub.poll(2, {});
    const held = hold(r.hub, 2, first.version);
    await r.timers.settle();
    const a = await r.invite();
    assert.equal(a.expires_in, 60);
    await r.timers.settle();
    assert.deepEqual(held.value.invites.map((i) => [i.id, i.expires_in]), [[a.id, 60]], 'the invite answers the held poll');
    const next = hold(r.hub, 2, held.value.version);
    await r.timers.advance(11 * SEC);
    assert.deepEqual([r.sent, next.done, r.live().expiresAt - T0], [[], false, 60 * SEC]);
  }
});

test('a closed app that still looks open: no poll within 10 s, and the push goes after all, 10 min from the invite', async () => {
  for (const [what, setup] of [
    ['closed a moment ago', async (r) => { await r.hub.poll(2, {}); }],
    ['a held poll whose client has gone', async (r) => { hold(r.hub, 2, (await r.hub.poll(2, {})).version); }],
    ['a seat that outlasts its app', async (r) => { r.seats.set(2, 'match'); }],
  ]) {
    const r = rig();
    await setup(r);
    await r.timers.settle();
    const a = await r.invite();
    assert.equal(a.expires_in, 60, what);
    await r.timers.advance(10 * SEC - 1);
    assert.deepEqual(r.sent, [], what);
    await r.timers.advance(1);
    assert.deepEqual(r.sent, [{ address: 'phone-2', invite: a.id, title: 'nova', at: 10 * SEC, left: 10 * MIN - 10 * SEC }], what);
    await r.timers.advance(5 * MIN);
    assert.equal(r.sent.length, 1);
    assert.deepEqual(await r.invitesOf(2), [[a.id, 290]], what);
  }
});

test('the 10 s look finds nothing to do: polled at the last moment, dropped, or nobody to push to', async () => {
  const cases = {
    'a poll in the last ms': async (r) => { await r.hub.poll(2, {}); },
    'a poll the route refused': async (r) => { r.hub.heard(2); },
    'the invitee joined': async (r) => { r.hub.dropInvite(1, 2); },
    'the friendship ended': async (r) => { r.hub.pairEnded(2, 1); },
    'the inviter was deleted': async (r) => { r.hub.userDeleted(1); },
    'notifications went off': async (r) => { r.store.phones[0].address = null; },
    'the flag went off': async (r) => { r.view.flags = { push: false, friends: true }; },
  };
  for (const [what, act] of Object.entries(cases)) {
    const r = rig();
    await r.hub.poll(2, {});
    await r.invite();
    await r.timers.advance(10 * SEC - 1);
    await act(r);
    await r.timers.advance(MIN);
    assert.deepEqual(r.sent, [], what);
    r.hub.sweep();
    assert.equal(r.hub.invites.size, 0, `${what}: it lived its 60 s at most`);
    assert.equal(r.timers.pending.size, 0, what);
  }
  // Heard while the look itself was reading the database.
  const r = rig();
  await r.hub.poll(2, {});
  await r.invite();
  const read = r.store.pushProviders;
  r.store.pushProviders = async (uid) => {
    r.hub.heard(uid);
    return read(uid);
  };
  await r.timers.advance(MIN);
  assert.deepEqual(r.sent, []);
});

test('one push a pair every 2 min: an invite sooner sends none, says how long is left, and still gets its 10 min', async () => {
  const r = rig();
  const a = await r.invite();
  await r.timers.advance(45 * SEC);
  const b = await r.invite();
  assert.deepEqual([b, r.sent.length], [{ id: a.id, expires_in: 75 }, 1]);
  assert.equal(r.live().expiresAt, r.clock.t + 10 * MIN);
  await r.timers.advance(74 * SEC + 1);
  assert.equal((await r.invite()).expires_in, 1);
  assert.equal(r.sent.length, 1);
  await r.timers.advance(SEC - 1);
  assert.deepEqual(await r.invite(), { id: a.id, expires_in: 120 });
  assert.deepEqual(r.sent.map((s) => [s.invite, s.at, s.left]), [[a.id, 0, 10 * MIN], [a.id, 2 * MIN, 10 * MIN]]);

  // Another inviter, and the other way round, have clocks of their own.
  r.friends.befriend(3, 2);
  r.store.addPhone(1, 'fcm', 'phone-1');
  assert.equal((await r.invite(3, 2)).expires_in, 120);
  assert.equal((await r.invite(2, 1)).expires_in, 120);
  assert.equal(r.sent.length, 4);
  await r.timers.advance(2 * MIN);
  r.hub.sweep();
  assert.equal(r.hub.pushedAt.size, 0, 'a clock that has run out is forgotten');
});

test('a push after 10 s runs the same clock; an invite made meanwhile, while still "online", says what is left of it', async () => {
  const r = rig();
  await r.hub.poll(2, {});
  const a = await r.invite();
  await r.timers.advance(10 * SEC);
  assert.equal(r.sent.length, 1);
  await r.timers.advance(10 * SEC);
  assert.equal(r.hub.presence(2), 'online');
  const b = await r.invite();
  assert.deepEqual(b, { id: a.id, expires_in: 110 }, 'the push went at 10 s');
  assert.equal(r.live().expiresAt, T0 + 10 * MIN, 'never less than it had left');
  await r.timers.advance(10 * SEC);
  assert.equal(r.live().expiresAt, T0 + 20 * SEC + 10 * MIN, 'its own look finds the app closed too, and the clock running');
  assert.equal(r.sent.length, 1);
});

test('an invite made again while the 10 s look is still reading: one push, whichever of the two sends it', async () => {
  for (const lookFirst of [true, false]) {
    const r = rig();
    await r.hub.poll(2, {});
    await r.timers.advance(35 * SEC);
    // 45 s after that poll the friend is offline; the look runs at the same moment, and its read is held.
    const a = await r.invite();
    assert.equal(a.expires_in, 60);
    const read = r.store.pushProviders;
    let release;
    r.store.pushProviders = async (uid) => {
      await new Promise((resolve) => { release = resolve; });
      return read(uid);
    };
    await r.timers.advance(10 * SEC);
    const b = r.hub.invite(1, 'nova', 2, { canPush: true });
    assert.deepEqual([b, r.live().due], [{ id: a.id, expires_in: 120 }, true]);
    const steps = [async () => { release(); await r.timers.settle(); }, async () => { r.hub.pushInvite(1, 2); await r.timers.settle(); }];
    for (const step of lookFirst ? steps : steps.reverse()) await step();
    assert.deepEqual(r.sent.map((s) => [s.invite, s.at]), [[a.id, 45 * SEC]], `the look first: ${lookFirst}`);
  }
});

test('the kept id: while the older one is live and unheard; a new one once the app has polled, or it has expired', async () => {
  const r = rig();
  const a = await r.invite();
  await r.timers.advance(MIN);
  assert.equal((await r.invite()).id, a.id);
  await r.hub.poll(2, {});
  await r.timers.advance(3 * MIN);
  const c = await r.invite();
  assert.notEqual(c.id, a.id, 'the app has polled since');
  assert.deepEqual([c.expires_in, r.sent.length, r.sent[1].invite], [120, 2, c.id]);
  assert.deepEqual((await r.invitesOf(2)).length, 1, 'it replaced the older');
  const d = await r.invite();
  await r.timers.advance(10 * MIN);
  assert.notEqual((await r.invite()).id, d.id, 'the older had expired');

  // Renewed to one who cannot be notified any more: the row gives 60 s, but not less than it had left.
  const q = rig();
  const e = await q.invite();
  q.store.phones[0].address = null;
  await q.timers.advance(5 * MIN);
  assert.deepEqual(await q.invite(), { id: e.id, expires_in: 60 });
  assert.equal(q.live().expiresAt, T0 + 10 * MIN);
  await q.timers.advance(4.5 * MIN);
  await q.invite();
  assert.equal(q.live().expiresAt, T0 + 10.5 * MIN);
});

test('the push waits for the route: none before pushInvite, none for an invite taken back, and then no clock either', async () => {
  const r = rig();
  r.hub.invite(1, 'nova', 2, { canPush: await r.hub.canPush(2) });
  await r.timers.settle();
  assert.deepEqual([r.sent.length, r.hub.pushedAt.size], [0, 0]);
  r.hub.dropInvite(1, 2);
  r.hub.pushInvite(1, 2);
  await r.timers.settle();
  assert.deepEqual([r.sent.length, r.hub.pushedAt.size], [0, 0]);
  assert.equal((await r.invite()).expires_in, 120);
  r.hub.pushInvite(1, 2);
  await r.timers.settle();
  assert.equal(r.sent.length, 1, 'once');
});

test('notify: only on an offline friend who can be pushed to, true or absent; the phones themselves are never shown', async () => {
  const r = rig();
  r.friends.befriend(1, 3);
  const entries = async () => (await r.hub.poll(1, {})).friends;
  assert.deepEqual(await entries(), [
    { user_id: 3, username: 'rigel', presence: 'offline' }, { user_id: 2, username: 'vega', presence: 'offline', notify: true },
  ]);
  r.friends.blocks.set('2>1', { kind: 'mute' });
  assert.equal((await entries())[1].notify, true, 'a mute shows nowhere');
  r.seats.set(2, 'match');
  assert.deepEqual((await entries())[1], { user_id: 2, username: 'vega', presence: 'match' });
  r.seats.clear();
  await r.hub.poll(2, {});
  assert.deepEqual((await entries())[1], { user_id: 2, username: 'vega', presence: 'online' });
  r.view.flags = { push: false, friends: true };
  await r.timers.advance(MIN);
  assert.deepEqual((await entries())[1], { user_id: 2, username: 'vega', presence: 'offline' });
});

test('notify is in the version: registering, an off, a dead address and the flag each wake a friend\'s held poll', async () => {
  const r = rig({ outcome: () => ({ outcome: 'dead', code: 'UNREGISTERED' }) });
  const [phone] = r.store.phones;
  const wakes = async (what, act, want) => {
    const { version, friends } = await r.hub.poll(1, {});
    assert.equal(friends[0].notify, want ? undefined : true, `before: ${what}`);
    const held = hold(r.hub, 1, version);
    await r.timers.settle();
    assert.equal(held.done, false);
    await act();
    await r.timers.settle();
    assert.equal(held.done, true, what);
    assert.equal(held.value.friends[0].notify, want || undefined, what);
    assert.notEqual(held.value.version, version);
  };
  await wakes('off', async () => {
    await r.store.clearPushAddress(phone);
    await r.hub.pushChanged([2]);
  }, false);
  await wakes('a registration', async () => {
    const { changed } = await r.store.setPushAddress({ ...phone, provider: 'fcm', address: 'phone-2' });
    await r.hub.pushChanged(changed);
  }, true);
  await wakes('a push that finds the address dead', async () => { await r.invite(); }, false);
  r.store.phones[0].provider = 'fcm';
  r.store.phones[0].address = 'phone-2';
  await wakes('the flag off, at the sweep', async () => {
    r.view.flags = { push: false, friends: true };
    r.hub.sweep();
  }, false);
  // A change made while the flag was off is read when it comes back.
  await r.store.clearPushAddress(phone);
  await r.hub.pushChanged([2]);
  await r.store.setPushAddress({ ...phone, provider: 'fcm', address: 'phone-2b' });
  await r.hub.pushChanged([2]);
  await wakes('the flag on again', async () => {
    r.view.flags = { push: true, friends: true };
    r.hub.sweep();
  }, true);
  r.friends.friendIds = async () => { throw new Error('the database is away'); };
  await r.hub.pushChanged([2]);
  assert.match(r.logger.lines.at(-1), /^error \[social\] .*the database is away$/);
});

// --- the mute ----------------------------------------------------------------------------------------------------------

// Everything inviter 1 can observe of friend 2 over a run of steps: each answer (its id as "the nth id I have seen") and,
// after each step, their own whole view, version and all, and whether their held poll was answered.
async function transcript(steps, { muted }) {
  const r = rig({ muted });
  const ids = [];
  const seen = [];
  let since = null;
  let held = null;
  for (const [what, arg] of steps) {
    if (what === 'invite') {
      const { id, ...rest } = await r.invite();
      if (!ids.includes(id)) ids.push(id);
      seen.push(['answer', ids.indexOf(id), rest]);
    } else if (what === 'wait') await r.timers.advance(arg);
    else if (what === 'friend polls') await r.hub.poll(2, {});
    else if (what === 'friend sits') r.seats.set(2, 'match');
    else if (what === 'friend stands') r.seats.delete(2);
    else if (what === 'friend registers') {
      await r.store.setPushAddress({ ...r.store.phones[0], provider: 'fcm', address: 'phone-2' });
      await r.hub.pushChanged([2]);
    } else if (what === 'friend turns off') {
      await r.store.clearPushAddress(r.store.phones[0]);
      await r.hub.pushChanged([2]);
    }
    r.hub.sweep();
    await r.timers.settle();
    if (!held || held.done) {
      const v = held ? held.value : await r.hub.poll(1, {});
      seen.push(['view', v]);
      since = v.version;
      held = hold(r.hub, 1, since);
      await r.timers.settle();
    }
    seen.push(['after', what, held.done, r.clock.t - T0, r.live() ? r.live().expiresAt - T0 : null, r.hub.invitersOf(2)]);
  }
  return { seen, pushes: r.sent.length, ids: ids.length, lines: r.logger.lines };
}

test('a friend who muted the inviter: the same sequence of invites is answered the same throughout, and nothing is sent', async () => {
  const steps = [
    ['invite'], ['wait', 15 * SEC], ['invite'], ['wait', 90 * SEC], ['invite'], ['wait', 15 * SEC], ['invite'], ['wait', 30 * SEC],
    ['friend polls'], ['invite'], ['wait', 10 * SEC], ['wait', 5 * SEC], ['invite'], ['wait', 60 * SEC], ['invite'], ['wait', 11 * MIN],
    ['friend sits'], ['invite'], ['wait', 12 * SEC], ['invite'], ['friend stands'], ['wait', 2 * MIN], ['invite'],
    ['friend turns off'], ['wait', 12 * SEC], ['invite'], ['friend registers'], ['invite'], ['wait', 12 * MIN], ['invite'],
  ];
  const open = await transcript(steps, { muted: false });
  const muted = await transcript(steps, { muted: true });
  assert.deepEqual(muted.seen, open.seen);
  assert.ok(open.pushes >= 5 && open.ids >= 4, `the run means something: ${open.pushes} pushes, ${open.ids} ids`);
  assert.deepEqual([muted.pushes, muted.lines], [0, []]);
});

test('the same, over 40 random sequences', async () => {
  let seed = 497;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const kinds = ['invite', 'invite', 'invite', 'wait', 'wait', 'wait', 'friend polls', 'friend sits', 'friend stands', 'friend registers', 'friend turns off'];
  const waits = [SEC, 9999, 10 * SEC, 30 * SEC, 45 * SEC, 2 * MIN, 6 * MIN];
  let pushes = 0;
  for (let i = 0; i < 40; i++) {
    const steps = Array.from({ length: 24 }, () => {
      const kind = kinds[Math.floor(random() * kinds.length)];
      return kind === 'wait' ? [kind, waits[Math.floor(random() * waits.length)]] : [kind];
    });
    const [open, muted] = [await transcript(steps, { muted: false }), await transcript(steps, { muted: true })];
    assert.deepEqual(muted.seen, open.seen, JSON.stringify(steps));
    assert.equal(muted.pushes, 0);
    pushes += open.pushes;
  }
  assert.ok(pushes > 40, `${pushes} pushes`);
});
