'use strict';
// RJ 497's settings (Wobble Planet specs/push.md, 2.6): flags.push in both remote config readers and both sources,
// default false, and it needs flags.friends; messages.PUSH_OFF; the push keys' environment variables, each provider on
// its own, where anything half set or unreadable is one warning and never an EnvError.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { validateDocument, FLAG_NAMES } = require('../src/config/remoteSchema');
const { mergeDocument, defaultView } = require('../src/config/remote');

const good = (env) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `${env}.client.v1.json`), 'utf8'));
const problems = (fn, env = 'dev') => {
  const d = good(env);
  fn(d);
  return validateDocument(d, { env }).problems;
};

test('flags.push: false in both sources and the compiled defaults', () => {
  assert.ok(FLAG_NAMES.includes('push'));
  for (const env of ['dev', 'alpha']) {
    const d = good(env);
    assert.equal(d.flags.push, false, env);
    assert.deepEqual(validateDocument(d, { env }).problems, [], env);
    assert.equal(defaultView(env).flags.push, false, env);
  }
});

test('flags.push: the strict check requires a boolean; the tolerant reader keeps the default, then the last good value', () => {
  assert.deepEqual(problems((d) => { delete d.flags.push; }), ['flags.push: is missing']);
  assert.match(problems((d) => { d.flags.push = 'yes'; })[0], /^flags\.push: must be true or false/);
  assert.deepEqual(problems((d) => { d.flags.push = true; }), []);

  const old = good('dev');
  delete old.flags.push;
  const a = mergeDocument(defaultView('dev'), old);
  assert.deepEqual([a.rejected, a.view.flags.push], [[], false], 'a document from before RJ 497');
  const next = good('dev');
  next.flags.push = true;
  const b = mergeDocument(a.view, next);
  assert.equal(b.view.flags.push, true);
  next.flags.push = 1;
  const c = mergeDocument(b.view, next);
  assert.deepEqual([c.view.flags.push, c.rejected], [true, ['flags.push: must be true or false']]);
});
