'use strict';
// Apple's push service (RJ 497; Wobble Planet specs/push.md, 2.4): one iOS notification to one phone over HTTP/2.
//
// - Production only (a build signed for development gets a sandbox address, which production refuses as BadDeviceToken).
// - The provider token is a JWT signed ES256 with the .p8, made again after TOKEN_MS: Apple refuses one over an hour old,
//   and one made more often than every 20 min.
// - One connection, opened by the first push and closed after IDLE_MS without one. A connection that breaks, or gives no
//   answer in TIMEOUT_MS, is dropped, and the next push (its one retry included) opens another.
// - What an answer means is returned, never thrown, as src/push/fcm.js does.

const crypto = require('crypto');
const http2 = require('http2');

const DEFAULT_URL = 'https://api.push.apple.com';
const TOPIC = 'com.riftjumpers.game';
const THREAD_ID = 'invites';
const TOKEN_MS = 40 * 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
const IDLE_MS = 5 * 60 * 1000;
const MAX_ANSWER_BYTES = 4 * 1024;

const DEAD_400 = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic']);

// key: {privateKey (a KeyObject), keyId, teamId}.
function createApns({ key, url = DEFAULT_URL, now = () => Date.now(), timeoutMs = TIMEOUT_MS, idleMs = IDLE_MS }) {
  let token = null; // {value, at}
  let session = null;

  function providerToken() {
    const t = now();
    if (!token || t - token.at >= TOKEN_MS || t < token.at) {
      const part = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
      const signed = `${part({ alg: 'ES256', kid: key.keyId })}.${part({ iss: key.teamId, iat: Math.floor(t / 1000) })}`;
      const sig = crypto.sign('sha256', Buffer.from(signed), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
      token = { value: `${signed}.${sig.toString('base64url')}`, at: t };
    }
    return token.value;
  }

  function forget(s) {
    if (session === s) session = null;
  }

  function connection() {
    if (session && !session.closed && !session.destroyed) return session;
    const s = http2.connect(url);
    for (const event of ['error', 'goaway', 'close']) s.on(event, () => forget(s));
    s.setTimeout(idleMs, () => {
      forget(s);
      s.close();
    });
    s.unref();
    session = s;
    return s;
  }

  // Resolves {status, text}, or null when the connection broke before an answer.
  function request(headers, body) {
    return new Promise((resolve) => {
      let s;
      let req;
      try {
        s = connection();
        req = s.request(headers);
      } catch (e) {
        if (s) forget(s);
        resolve(null);
        return;
      }
      let status = 0;
      let answer = '';
      const timer = setTimeout(() => {
        forget(s);
        s.destroy();
      }, timeoutMs);
      req.setEncoding('utf8');
      req.on('response', (h) => { status = Number(h[':status']) || 0; });
      req.on('data', (c) => { if (answer.length < MAX_ANSWER_BYTES) answer += c; });
      req.on('error', () => {});
      req.on('close', () => {
        clearTimeout(timer);
        if (!status) {
          forget(s);
          s.destroy();
        }
        resolve(status ? { status, text: answer } : null);
      });
      req.end(body);
    });
  }

  // One notification: {address, title, body, invite, tag, expiresAt (ms)}. Resolves an outcome.
  async function send({ address, title, body, invite, tag, expiresAt }) {
    const payload = JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': THREAD_ID }, invite });
    const r = await request({
      ':method': 'POST', ':path': `/3/device/${address}`, authorization: `bearer ${providerToken()}`, 'apns-topic': TOPIC,
      'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(expiresAt / 1000)),
      'apns-collapse-id': tag, 'content-type': 'application/json',
    }, payload);
    if (!r) return { outcome: 'broken' };
    if (r.status === 200) return { outcome: 'sent' };
    let answer = {};
    try {
      answer = JSON.parse(r.text) || {};
    } catch (e) {
      answer = {};
    }
    const reason = typeof answer.reason === 'string' && /^[A-Za-z]{1,40}$/.test(answer.reason) ? answer.reason : null;
    const code = reason ? `${reason} (${r.status})` : String(r.status);
    if (r.status === 400 && DEAD_400.has(reason)) return { outcome: 'dead', code };
    if (r.status === 410) {
      const at = answer.timestamp;
      return { outcome: 'dead', code, ...(Number.isInteger(at) && at > 0 && at < 1e14 ? { deadAt: at } : {}) };
    }
    return { outcome: 'failed', code };
  }

  return {
    send,
    close() {
      const s = session;
      session = null;
      if (s) s.destroy();
    },
  };
}

module.exports = { createApns, DEFAULT_URL, TOPIC, TOKEN_MS };
