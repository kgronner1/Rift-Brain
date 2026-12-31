'use strict';
// A fake Apple push service (RJ 497; Wobble Planet specs/push.md, 2.4): HTTP/2 without TLS on 127.0.0.1, as strict as
// the contract about the provider token, the headers and the payload. Tests only, in this process.

const crypto = require('crypto');
const http2 = require('http2');

const keysOf = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).sort().join() : null);

// now: the clock the provider token is checked against. Resolves {url, key ({privateKey, keyId, teamId}), pem, pushes,
// connections, tokens (the distinct ones seen), answer({status, reason, timestamp, times, break, hang}), goAway(), close()}.
async function startFakeApns({ now = () => Date.now() } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const keyId = 'FAKEKEY123';
  const teamId = 'FAKETEAM12';
  const pushes = [];
  const tokens = new Set();
  const sessions = new Set();
  let connections = 0;
  let planned = null;

  function tokenProblem(header) {
    const parts = String(header || '').replace(/^bearer /, '').split('.');
    if (parts.length !== 3) return 'MissingProviderToken';
    const good = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'));
    const [head, claims] = parts.slice(0, 2).map((p) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8')));
    if (!good || head.alg !== 'ES256' || head.kid !== keyId || keysOf(claims) !== 'iat,iss' || claims.iss !== teamId) return 'InvalidProviderToken';
    tokens.add(parts.join('.'));
    return now() / 1000 - claims.iat > 3600 ? 'ExpiredProviderToken' : null;
  }

  function requestProblem(h, body) {
    const b = JSON.parse(body);
    if (h[':method'] !== 'POST' || !/^\/3\/device\/[0-9a-f]+$/.test(h[':path'])) return 'BadPath';
    if (h['apns-topic'] !== 'com.riftjumpers.game') return 'BadTopic';
    if (h['apns-push-type'] !== 'alert' || h['apns-priority'] !== '10') return 'BadPriority';
    if (!/^\d{10}$/.test(h['apns-expiration'])) return 'BadExpirationDate';
    if (!h['apns-collapse-id'] || Buffer.byteLength(h['apns-collapse-id']) > 64) return 'BadCollapseId';
    if (keysOf(b) !== 'aps,invite' || keysOf(b.aps) !== 'alert,sound,thread-id' || keysOf(b.aps.alert) !== 'body,title'
      || b.aps.sound !== 'default' || b.aps['thread-id'] !== 'invites') return 'PayloadEmpty';
    return null;
  }

  const server = http2.createServer();
  server.on('session', (s) => {
    connections++;
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
    s.on('error', () => {});
  });
  server.on('stream', (stream, h) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('error', () => {});
    stream.on('data', (c) => { body += c; });
    stream.on('end', () => {
      const reply = (status, o) => {
        pushes.push({ address: h[':path'].split('/').pop(), headers: { ...h }, payload: JSON.parse(body), status });
        stream.respond({ ':status': status });
        stream.end(o ? JSON.stringify(o) : '');
      };
      const wrong = tokenProblem(h.authorization);
      if (wrong) return reply(403, { reason: wrong });
      const bad = requestProblem(h, body);
      if (bad) return reply(400, { reason: bad });
      const p = planned;
      if (p && --p.left <= 0) planned = null;
      if (p && p.hang) return undefined;
      if (p && p.break) return stream.session.destroy();
      if (p) return reply(p.status, { reason: p.reason, ...(p.timestamp === undefined ? {} : { timestamp: p.timestamp }) });
      return reply(200);
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`, key: { privateKey, keyId, teamId },
    pem: privateKey.export({ type: 'pkcs8', format: 'pem' }), pushes, tokens,
    get connections() { return connections; },
    get open() { return sessions.size; },
    // Ends every connection the polite way (GOAWAY), and resolves once they are gone.
    async goAway() {
      for (const s of sessions) s.close();
      while (sessions.size) await new Promise((resolve) => setTimeout(resolve, 5));
    },
    answer({ times = 1, ...how }) { planned = { ...how, left: times }; },
    close: () => new Promise((resolve) => {
      server.close(resolve);
      for (const s of sessions) s.destroy();
    }),
  };
}

module.exports = { startFakeApns };
