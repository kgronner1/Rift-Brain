'use strict';
// Firebase Cloud Messaging (RJ 497; Wobble Planet specs/push.md, 2.4): one Android notification to one phone, over the
// HTTP v1 API, targeted by Firebase Installation ID (`fid`; Google has deprecated `token`).
//
// - The access token comes from the service account's key: a JWT signed RS256, exchanged at its token_uri, kept until
//   TOKEN_SPARE_MS before it expires, and dropped at a 401 so that the next send asks for another. Its endpoint's 500,
//   503 and 429 count as FCM's own, and so does a connection that breaks there.
// - Every request is a connection of its own (agent: false): pushes are few, and the one retry after a broken
//   connection must not be handed another stale one.
// - What an answer means is returned, never thrown (an outcome, src/push/index.js). `code` is FCM's error code or the
//   HTTP status, never the answer's text, which may quote the address.

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const DEFAULT_URL = 'https://fcm.googleapis.com';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const CHANNEL_ID = 'invites';
const TIMEOUT_MS = 10 * 1000;
const JWT_TTL_SEC = 3600;
const TOKEN_SPARE_MS = 5 * 60 * 1000;
const MAX_ANSWER_BYTES = 64 * 1024;

const DEAD = new Set(['UNREGISTERED', 'SENDER_ID_MISMATCH']);

// Resolves {status, headers, text}, or null when the connection broke, or timed out, before an answer. Once the status
// has come it is an answer, whatever happens to the rest of it.
function request(url, { headers, body, timeoutMs }) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http;
    let answer = null;
    let size = 0;
    const chunks = [];
    const done = () => {
      clearTimeout(timer);
      resolve(answer && { ...answer, text: Buffer.concat(chunks).toString('utf8') });
    };
    const req = lib.request(url, {
      method: 'POST', agent: false, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      answer = { status: res.statusCode, headers: res.headers };
      res.on('data', (c) => {
        size += c.length;
        if (size <= MAX_ANSWER_BYTES) chunks.push(c);
      });
      res.on('close', done);
      res.on('error', () => {});
    });
    const timer = setTimeout(() => req.destroy(), timeoutMs);
    req.on('error', done);
    req.on('close', done);
    req.end(body);
  });
}

function parse(s) {
  try {
    const v = JSON.parse(s);
    return v !== null && typeof v === 'object' ? v : {};
  } catch (e) {
    return {};
  }
}

// Retry-After, seconds or an HTTP date, as ms from now; null when there is none that reads.
function retryAfterMs(headers, nowMs) {
  const v = String(headers['retry-after'] || '').trim();
  if (/^\d{1,9}$/.test(v)) return Number(v) * 1000;
  const at = v ? Date.parse(v) : NaN;
  return Number.isNaN(at) ? null : Math.max(0, at - nowMs);
}

const wordOr = (v, re, other) => (typeof v === 'string' && re.test(v) ? v : other);

function createFcm({ key, url = DEFAULT_URL, now = () => Date.now(), timeoutMs = TIMEOUT_MS }) {
  let token = null; // {value, until}
  let asking = null;

  function assertion() {
    const iat = Math.floor(now() / 1000);
    const part = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
    const head = part({ alg: 'RS256', typ: 'JWT', ...(key.keyId ? { kid: key.keyId } : {}) });
    const claims = part({ iss: key.clientEmail, scope: SCOPE, aud: key.tokenUri, iat, exp: iat + JWT_TTL_SEC });
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), key.privateKey).toString('base64url');
    return `${head}.${claims}.${sig}`;
  }

  // Resolves {value} or the outcome of not getting one.
  async function askToken() {
    const r = await request(key.tokenUri, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeoutMs,
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion() }).toString(),
    });
    if (!r) return { outcome: 'broken' };
    const b = parse(r.text);
    if (r.status === 200 && typeof b.access_token === 'string' && b.access_token !== '') {
      const ttlMs = Number.isFinite(b.expires_in) ? b.expires_in * 1000 : JWT_TTL_SEC * 1000;
      token = { value: b.access_token, until: now() + ttlMs - TOKEN_SPARE_MS };
      return { value: b.access_token };
    }
    if ([500, 503, 429].includes(r.status)) return busy(r, `sign-in ${r.status}`);
    return { outcome: 'failed', code: `sign-in ${wordOr(b.error, /^[a-z_]{1,40}$/, 'refused')} (${r.status})` };
  }

  function accessToken() {
    if (token && now() < token.until) return Promise.resolve({ value: token.value });
    if (!asking) asking = askToken().finally(() => { asking = null; });
    return asking;
  }

  function busy(r, code) {
    return { outcome: r.status === 429 ? 'quota' : 'busy', code, afterMs: retryAfterMs(r.headers, now()) };
  }

  // What a send needs first, which may take as long as a request does: {access}, or the outcome of not getting it. Apart
  // from send(), so that the caller looks again between the two.
  async function ready() {
    const t = await accessToken();
    return t.value ? { access: t.value } : t;
  }

  // One notification: {access (ready()'s), address, title, body, invite, tag, expiresAt (ms)}. Resolves an outcome.
  async function send({ access, address, title, body, invite, tag, expiresAt }) {
    const message = {
      fid: address,
      notification: { title, body },
      data: { invite },
      android: {
        priority: 'high', ttl: `${Math.max(1, Math.floor((expiresAt - now()) / 1000))}s`,
        notification: { channel_id: CHANNEL_ID, tag },
      },
    };
    const r = await request(`${url}/v1/projects/${encodeURIComponent(key.projectId)}/messages:send`, {
      headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' }, timeoutMs,
      body: JSON.stringify({ message }),
    });
    if (!r) return { outcome: 'broken' };
    if (r.status === 200) return { outcome: 'sent' };
    const error = parse(r.text).error || {};
    const detail = Array.isArray(error.details) ? error.details.find((d) => d && typeof d.errorCode === 'string') : null;
    const code = wordOr(detail ? detail.errorCode : error.status, /^[A-Z_]{1,40}$/, null);
    const shown = code ? `${code} (${r.status})` : String(r.status);
    if (detail && DEAD.has(code)) return { outcome: 'dead', code: shown };
    if (r.status === 401) token = null;
    if ([500, 503, 429].includes(r.status)) return busy(r, shown);
    return { outcome: 'failed', code: shown };
  }

  return { ready, send };
}

module.exports = { createFcm, retryAfterMs, DEFAULT_URL, SCOPE, CHANNEL_ID, TOKEN_SPARE_MS };
