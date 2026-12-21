'use strict';
// RJ 604's settings (Wobble Planet specs/friends.md, 2.9, "Remote config"): flags.parties in both remote config readers
// and both sources, default true; parties need flags.friends too; server.party_away_kick_sec (the away kick), 120 by
// default, 30..1800. RJ 614: flags.party_room (the party room) beside them, default true.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { validateDocument, FLAG_NAMES, PARTY_AWAY_KICK_SEC } = require('../src/config/remoteSchema');
const { mergeDocument, defaultView } = require('../src/config/remote');
const { partiesOn } = require('../src/routes/v1/party');

const good = (env) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', `${env}.client.v1.json`), 'utf8'));
const problems = (fn, env = 'dev') => {
  const d = good(env);
  fn(d);
  return validateDocument(d, { env }).problems;
};

for (const flag of ['parties', 'party_room']) {
  test(`flags.${flag}: true in both sources and the compiled defaults`, () => {
    assert.ok(FLAG_NAMES.includes(flag));
    for (const env of ['dev', 'alpha']) {
      const d = good(env);
      assert.equal(d.flags[flag], true, env);
      assert.deepEqual(validateDocument(d, { env }).problems, [], env);
      assert.equal(defaultView(env).flags[flag], true, env);
    }
  });

  test(`flags.${flag}: the strict check requires a boolean; the tolerant reader keeps the default, then the last good value`, () => {
    assert.deepEqual(problems((d) => { delete d.flags[flag]; }), [`flags.${flag}: is missing`]);
    assert.equal(problems((d) => { d.flags[flag] = 'no'; })[0].indexOf(`flags.${flag}: must be true or false`), 0);
    assert.deepEqual(problems((d) => { d.flags[flag] = false; }), []);

    const old = good('dev');
    delete old.flags[flag];
    const a = mergeDocument(defaultView('dev'), old);
    assert.deepEqual([a.rejected, a.view.flags[flag]], [[], true], 'a document from before the flag');
    const next = good('dev');
    next.flags[flag] = false;
    const b = mergeDocument(a.view, next);
    assert.equal(b.view.flags[flag], false);
    next.flags[flag] = 1;
    const c = mergeDocument(b.view, next);
    assert.deepEqual([c.view.flags[flag], c.rejected], [false, [`flags.${flag}: must be true or false`]]);
  });
}

test('parties are on only with flags.parties and flags.friends both true', () => {
  const on = (parties, friends) => partiesOn(() => ({ flags: { parties, friends } }));
  assert.deepEqual([on(true, true), on(false, true), on(true, false), on(undefined, true)], [true, false, false, false]);
});

test('server.party_away_kick_sec: 120 in both sources and the defaults; the strict check requires an integer in 30..1800; the tolerant reader keeps the default, then the last good value', () => {
  assert.deepEqual(PARTY_AWAY_KICK_SEC, [30, 1800]);
  for (const env of ['dev', 'alpha']) {
    assert.equal(good(env).server.party_away_kick_sec, 120, env);
    assert.equal(defaultView(env).server.party_away_kick_sec, 120, env);
  }
  assert.deepEqual(problems((d) => { delete d.server.party_away_kick_sec; }), ['server.party_away_kick_sec: is missing']);
  for (const v of [30, 1800]) assert.deepEqual(problems((d) => { d.server.party_away_kick_sec = v; }), [], String(v));
  for (const v of [29, 1801, 60.5, '60']) {
    assert.match(problems((d) => { d.server.party_away_kick_sec = v; })[0] || '', /^server\.party_away_kick_sec: /, String(v));
  }

  const old = good('dev');
  delete old.server.party_away_kick_sec;
  const a = mergeDocument(defaultView('dev'), old);
  assert.deepEqual([a.rejected, a.view.server.party_away_kick_sec], [[], 120], 'a document from before the key');
  const next = good('dev');
  next.server.party_away_kick_sec = 30;
  const b = mergeDocument(a.view, next);
  assert.equal(b.view.server.party_away_kick_sec, 30, 'a local stack\'s short kick');
  next.server.party_away_kick_sec = 10;
  const c = mergeDocument(b.view, next);
  assert.deepEqual([c.view.server.party_away_kick_sec, c.rejected], [30, ['server.party_away_kick_sec: must be an integer in 30..1800']]);
});
