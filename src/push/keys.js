'use strict';
// The push providers' keys (RJ 497; Wobble Planet specs/push.md, 2.6): reading the two key files, and the one rule for
// every URL a push goes to. config/env.js names the files; infra/push_keys.sh puts them on the box, checking them with
// these same functions first.
//
// Nothing thrown here quotes a file: JSON.parse's own message would, and the message goes to the log.

const crypto = require('crypto');
const fs = require('fs');

// A base URL a key or a token may be sent to: https, or http to 127.0.0.1 alone (a fake server on this machine). It has
// no credentials, query or fragment. Returns it without a trailing slash, or null.
function pushUrl(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch (e) {
    return null;
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === '127.0.0.1')) return null;
  if (u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

function readFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`cannot be read (${(e && e.code) || 'error'})`);
  }
}

function privateKey(pem, type) {
  let key = null;
  try {
    key = crypto.createPrivateKey(pem);
  } catch (e) {
    key = null;
  }
  if (!key || key.asymmetricKeyType !== type) throw new Error(`holds no ${type === 'rsa' ? 'RSA' : 'EC'} private key`);
  return key;
}

const text = (v) => typeof v === 'string' && v.trim() !== '';

// FCM_KEY_FILE, a service account's JSON: {projectId, clientEmail, keyId, privateKey, tokenUri}. Throws an Error whose
// message completes "FCM_KEY_FILE ...".
function loadFcmKey(file) {
  let doc = null;
  try {
    doc = JSON.parse(readFile(file));
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  if (!doc || typeof doc !== 'object' || doc.type !== 'service_account' || !text(doc.project_id) || !text(doc.client_email)
    || !text(doc.private_key) || !text(doc.token_uri)) throw new Error("is not a service account's JSON key");
  const tokenUri = pushUrl(doc.token_uri);
  if (!tokenUri) throw new Error('has a token_uri that is not https');
  return Object.freeze({
    projectId: doc.project_id.trim(), clientEmail: doc.client_email.trim(), keyId: text(doc.private_key_id) ? doc.private_key_id : null,
    privateKey: privateKey(doc.private_key, 'rsa'), tokenUri,
  });
}

// APNS_KEY_FILE, the .p8: a P-256 private key (a KeyObject). Throws as loadFcmKey does.
function loadApnsKey(file) {
  const key = privateKey(readFile(file), 'ec');
  if (key.asymmetricKeyDetails && key.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw new Error('holds no P-256 private key');
  return key;
}

module.exports = { pushUrl, loadFcmKey, loadApnsKey };
