'use strict';
// A fake Firebase Cloud Messaging with its OAuth token endpoint, on 127.0.0.1 (RJ 497; Wobble Planet specs/push.md, 2.4,
// 5.1). It is as strict as the contract: a token only for a JWT signed by its own throwaway key with the right claims,
// a message only with a token it gave and in exactly the contract's shape. For the tests here (startFakeFcm), and on
// its own for another process's (Wobble Planet's stack loop):
//
//   node test/fake_fcm.js --port 9099 --key-out /path/fcm_key.json --record /path/pushes.jsonl [--answer '<json>']
//
//   --port      0 or none: any free one. It prints "[fake_fcm] ready on http://127.0.0.1:<port>" once it listens
//   --key-out   writes a service account's JSON whose token_uri is this fake: the brain's FCM_KEY_FILE. The brain also
//               needs FCM_URL=http://127.0.0.1:<port>
//   --record    one JSON line per message sent to it: {"at": <ms>, "status": 200, "code": null, "message": {...}}, the
//               message as FCM received it, and what it was answered. The file is emptied at the start
//   --answer    how to answer, from the start, as POST /_answer below
//
// While it runs:
//   curl -d '{"status": 404, "code": "UNREGISTERED"}' http://127.0.0.1:9099/_answer
//     the next message is answered so. "times": how many are (default 1; "always": until the next /_answer);
//     "retry_after": the Retry-After header; {"break": true}: the connection is cut with no answer; {"hang": true}: no
//     answer at all, the connection left open; {"status": 200}: back to normal. "on": "token" answers the token
//     endpoint so instead of a message
//   curl http://127.0.0.1:9099/_messages     every message so far, as in the file, as one JSON array
//   curl -X POST http://127.0.0.1:9099/_expire     every access token it gave stops working (401)

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const STATUS_WORDS = {
  400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL', 503: 'UNAVAILABLE',
};

const keysOf = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).sort().join() : null);
const isText = (v) => typeof v === 'string' && v !== '';

// What is wrong with a request's body, or null: the contract's shape, no field more and none less.
function messageProblem(body) {
  const m = body && body.message;
  if (keysOf(body) !== 'message' || keysOf(m) !== 'android,data,fid,notification') return 'message must be {fid, notification, data, android}';
  if (typeof m.fid !== 'string' || !/^[A-Za-z0-9_:-]{1,512}$/.test(m.fid)) return 'fid';
  if (keysOf(m.notification) !== 'body,title' || !isText(m.notification.title) || !isText(m.notification.body)) return 'notification';
  if (keysOf(m.data) !== 'invite' || !isText(m.data.invite)) return 'data';
  const a = m.android;
  if (keysOf(a) !== 'notification,priority,ttl' || a.priority !== 'high' || !/^[1-9]\d*s$/.test(a.ttl)) return 'android';
  const n = a.notification;
  if (keysOf(n) !== 'channel_id,tag' || n.channel_id !== 'invites' || !isText(n.tag) || Buffer.byteLength(n.tag) > 64) return 'android.notification';
  return null;
}

// port: 0 for any. now: the clock the JWT's times are checked against. Resolves {url, port, key (the service account's
// JSON), messages, tokensAsked, answer(how), expireTokens(), close()}. answer({on: 'token', until: a promise}), here
// alone: the token is given once that resolves.
async function startFakeFcm({ port = 0, keyOut = null, record = null, now = () => Date.now(), projectId = 'fake-project' } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const messages = [];
  const tokens = new Set();
  const planned = { message: null, token: null };
  const seen = { tokensAsked: 0 };
  let key = null;

  function answer({ on = 'message', times = 1, ...how }) {
    planned[on] = how.status === 200 && !how.break ? null : { ...how, left: times === 'always' ? Infinity : times };
  }

  function plannedFor(on) {
    const p = planned[on];
    if (!p) return null;
    p.left--;
    if (p.left <= 0) planned[on] = null;
    return p;
  }

  function assertionProblem(form) {
    if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return 'unsupported_grant_type';
    const parts = String(form.get('assertion')).split('.');
    if (parts.length !== 3) return 'invalid_grant';
    if (!crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'))) return 'invalid_grant';
    const [head, claims] = parts.slice(0, 2).map((p) => JSON.parse(Buffer.from(p, 'base64url').toString('utf8')));
    const sec = now() / 1000;
    const ok = head.alg === 'RS256' && head.typ === 'JWT' && head.kid === key.private_key_id && claims.iss === key.client_email
      && claims.scope === SCOPE && claims.aud === key.token_uri && claims.iat <= sec + 1 && claims.iat > sec - 300
      && claims.exp > sec && claims.exp - claims.iat <= 3600;
    return ok ? null : 'invalid_grant';
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const send = (status, o, headers = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8', ...headers });
        res.end(JSON.stringify(o));
      };
      const refuse = (status, code, message, headers) => send(status, { error: {
        code: status, message, status: STATUS_WORDS[status] || 'UNKNOWN',
        ...(code ? { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: code }] } : {}),
      } }, headers);
      const retryHeader = (p) => (p.retry_after === undefined ? {} : { 'Retry-After': String(p.retry_after) });

      if (req.method === 'POST' && req.url === '/_answer') {
        answer(JSON.parse(body));
        return send(200, {});
      }
      if (req.method === 'GET' && req.url === '/_messages') return send(200, messages);
      if (req.method === 'POST' && req.url === '/_expire') {
        tokens.clear();
        return send(200, {});
      }

      if (req.method === 'POST' && req.url === '/token') {
        seen.tokensAsked++;
        const p = plannedFor('token');
        if (p && p.hang) return undefined;
        if (p && p.break) return req.socket.destroy();
        if (p && p.status) return send(p.status, { error: p.code || 'internal_failure' }, retryHeader(p));
        const wrong = assertionProblem(new URLSearchParams(body));
        if (wrong) return send(400, { error: wrong, error_description: 'Invalid JWT.' });
        const value = `fake-access-${crypto.randomBytes(12).toString('hex')}`;
        tokens.add(value);
        const give = () => send(200, { access_token: value, expires_in: 3599, token_type: 'Bearer' });
        return p && p.until ? p.until.then(give) : give();
      }

      if (req.method !== 'POST' || req.url !== `/v1/projects/${projectId}/messages:send`) return refuse(404, null, 'no such route');
      let sent = null;
      try {
        sent = JSON.parse(body);
      } catch (e) {
        sent = null;
      }
      const note = (status, code) => {
        const line = { at: now(), status, code: code || null, message: sent && sent.message };
        messages.push(line);
        if (record) fs.appendFileSync(record, `${JSON.stringify(line)}\n`);
      };
      if (!tokens.has(String(req.headers.authorization || '').replace(/^Bearer /, ''))) {
        note(401);
        return refuse(401, 'THIRD_PARTY_AUTH_ERROR', 'Request had invalid authentication credentials.');
      }
      const wrong = messageProblem(sent);
      if (wrong) {
        note(400, 'INVALID_ARGUMENT');
        return refuse(400, 'INVALID_ARGUMENT', `Invalid value at ${wrong}`);
      }
      const p = plannedFor('message');
      if (p && p.hang) return note(0, 'hung');
      if (p && p.break) {
        note(0, 'broken');
        return req.socket.destroy();
      }
      if (p) {
        note(p.status, p.code);
        // Quotes the address, as nothing promises FCM would not: it must not reach a log.
        return refuse(p.status, p.code, `The registration ${sent.message.fid} was refused.`, retryHeader(p));
      }
      note(200);
      return send(200, { name: `projects/${projectId}/messages/0:${messages.length}` });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  key = {
    type: 'service_account', project_id: projectId, private_key_id: crypto.randomBytes(20).toString('hex'),
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), client_email: `brain@${projectId}.iam.example.test`,
    token_uri: `${url}/token`,
  };
  if (keyOut) fs.writeFileSync(keyOut, `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600 });
  if (record) fs.writeFileSync(record, '');
  return {
    url, port: server.address().port, key, messages, answer, expireTokens: () => tokens.clear(),
    get tokensAsked() { return seen.tokensAsked; },
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

const USAGE = "usage: node test/fake_fcm.js [--port N] --key-out FILE --record FILE [--answer '<json>']";

async function main(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!['port', 'key-out', 'record', 'answer'].includes(name) || argv[i] === name || argv[i + 1] === undefined) throw new Error(USAGE);
    opts[name] = argv[i + 1];
  }
  if (!opts['key-out'] || !opts.record) throw new Error(USAGE);
  const fake = await startFakeFcm({ port: Number(opts.port || 0), keyOut: opts['key-out'], record: opts.record });
  if (opts.answer) fake.answer(JSON.parse(opts.answer));
  console.log(`[fake_fcm] ready on ${fake.url}`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`[fake_fcm] ${e.message}`);
    process.exit(2);
  });
}

module.exports = { startFakeFcm };
