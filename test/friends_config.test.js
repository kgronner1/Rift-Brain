'use strict';
// RJ 496's settings (Wobble Planet specs/friends.md, 2.6): flags.friends in both remote config readers and both
// sources, tunables.social_wait_sec and its clamp (the hub's cap), and messages.FRIENDS_OFF.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { validateDocument, FLAG_NAMES, CLAMPS } = require('../src/config/remoteSchema');
const { mergeDocument, defaultView } = require('../src/config/remote');
const { WAIT_CAP_SEC } = require('../src/social/hub');
const { requireFriendsOn, FRIENDS_OFF } = require('../src/routes/v1/friends');

const good = (env) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `${env}.client.v1.json`), 'utf8'));
const problems = (fn, env = 'dev') => {
  const d = good(env);
  fn(d);
  return validateDocument(d, { env }).problems;
};

test('flags.friends and tunables.social_wait_sec: in both sources (true, 25) and the compiled defaults', () => {
  assert.ok(FLAG_NAMES.includes('friends'));
  for (const env of ['dev', 'alpha']) {
    const d = good(env);
    assert.equal(d.flags.friends, true, env);
    assert.equal(d.tunables.social_wait_sec, 25, env);
    assert.deepEqual(validateDocument(d, { env }).problems, [], env);
  }
  assert.equal(defaultView('dev').flags.friends, true);
  assert.equal(defaultView('alpha').flags.friends, true);
});

test('flags.friends: the strict check requires a boolean; the tolerant reader keeps the default, then the last good value', () => {
  assert.deepEqual(problems((d) => { delete d.flags.friends; }), ['flags.friends: is missing']);
  assert.match(problems((d) => { d.flags.friends = 'no'; })[0], /^flags\.friends: must be true or false/);
  assert.deepEqual(problems((d) => { d.flags.friends = false; }), []);

  const old = good('dev');
  delete old.flags.friends;
  delete old.tunables.social_wait_sec;
  const a = mergeDocument(defaultView('dev'), old);
  assert.deepEqual([a.rejected, a.view.flags.friends], [[], true], 'a document from before RJ 496');
  const next = good('dev');
  next.flags.friends = false;
  const b = mergeDocument(a.view, next);
  assert.equal(b.view.flags.friends, false);
  next.flags.friends = 1;
  const c = mergeDocument(b.view, next);
  assert.deepEqual([c.view.flags.friends, c.rejected], [false, ['flags.friends: must be true or false']]);
});

test('tunables.social_wait_sec: clamped [5, 25] as the client\'s RemoteConfigSchema.gd is (the top is the brain\'s cap); required by the strict check, as every tunable is', () => {
  assert.deepEqual(CLAMPS['tunables.social_wait_sec'], [5, WAIT_CAP_SEC]);
  assert.equal(WAIT_CAP_SEC, 25);
  assert.deepEqual(problems((d) => { d.tunables.social_wait_sec = 26; }), ['tunables.social_wait_sec: must be at most 25, got 26']);
  assert.deepEqual(problems((d) => { d.tunables.social_wait_sec = 4; }), ['tunables.social_wait_sec: must be at least 5, got 4']);
  assert.deepEqual(problems((d) => { delete d.tunables.social_wait_sec; }), ['tunables.social_wait_sec: is missing']);
});

test('messages.FRIENDS_OFF: a valid message key, and the flag-off text it replaces', () => {
  assert.deepEqual(problems((d) => { d.messages = { FRIENDS_OFF: { message: 'Friends are resting.' } }; }), []);
  const view = defaultView('dev');
  view.flags.friends = false;
  const thrown = (v) => {
    try {
      requireFriendsOn(() => v);
    } catch (e) {
      return [e.code, e.opts.message];
    }
    return null;
  };
  assert.deepEqual(thrown(view), ['VALIDATION', FRIENDS_OFF]);
  assert.equal(FRIENDS_OFF, 'Friends are off right now.');
  const merged = mergeDocument(view, { ...good('dev'), flags: { ...good('dev').flags, friends: false }, messages: { FRIENDS_OFF: { message: 'Friends are resting.' } } }).view;
  assert.deepEqual(thrown(merged), ['VALIDATION', 'Friends are resting.']);
  merged.flags.friends = true;
  assert.equal(thrown(merged), null);
});
