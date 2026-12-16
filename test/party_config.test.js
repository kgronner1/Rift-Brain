'use strict';
// RJ 604's setting (Wobble Planet specs/friends.md, 2.9, "Remote config"): flags.parties in both remote config readers
// and both sources, default true; parties need flags.friends too.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { validateDocument, FLAG_NAMES } = require('../src/config/remoteSchema');
const { mergeDocument, defaultView } = require('../src/config/remote');
const { partiesOn } = require('../src/routes/v1/party');

const good = (env) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `${env}.client.v1.json`), 'utf8'));
const problems = (fn, env = 'dev') => {
  const d = good(env);
  fn(d);
  return validateDocument(d, { env }).problems;
};

test('flags.parties: true in both sources and the compiled defaults', () => {
  assert.ok(FLAG_NAMES.includes('parties'));
  for (const env of ['dev', 'alpha']) {
    const d = good(env);
    assert.equal(d.flags.parties, true, env);
    assert.deepEqual(validateDocument(d, { env }).problems, [], env);
    assert.equal(defaultView(env).flags.parties, true, env);
  }
});

test('flags.parties: the strict check requires a boolean; the tolerant reader keeps the default, then the last good value', () => {
  assert.deepEqual(problems((d) => { delete d.flags.parties; }), ['flags.parties: is missing']);
  assert.match(problems((d) => { d.flags.parties = 'no'; })[0], /^flags\.parties: must be true or false/);
  assert.deepEqual(problems((d) => { d.flags.parties = false; }), []);

  const old = good('dev');
  delete old.flags.parties;
  const a = mergeDocument(defaultView('dev'), old);
  assert.deepEqual([a.rejected, a.view.flags.parties], [[], true], 'a document from before RJ 604');
  const next = good('dev');
  next.flags.parties = false;
  const b = mergeDocument(a.view, next);
  assert.equal(b.view.flags.parties, false);
  next.flags.parties = 1;
  const c = mergeDocument(b.view, next);
  assert.deepEqual([c.view.flags.parties, c.rejected], [false, ['flags.parties: must be true or false']]);
});

test('parties are on only with flags.parties and flags.friends both true', () => {
  const on = (parties, friends) => partiesOn(() => ({ flags: { parties, friends } }));
  assert.deepEqual([on(true, true), on(false, true), on(true, false), on(undefined, true)], [true, false, false, false]);
});
