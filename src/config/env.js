'use strict';

const { pushUrl } = require('../push/keys');

// The brain's whole configuration comes from its environment (.env on the box), validated once at boot,
// so the same code runs as the legacy brain (ENV unset) and as dev or alpha.

const ENVS = ['legacy', 'dev', 'alpha', 'prod'];

// ENV unset is the legacy brain: everything defaults to what the code hardcoded before RJ 462, so an
// untouched legacy .env (MYSQL_* only) keeps today's behaviour.
const LEGACY_DEFAULTS = {
  PUBLIC_PORT: '3000',
  GAME_PORTS: '8080-8085',
  SERVER_BINARY: '/home/ec2-user/rift_jumper_multiplayer_server_test.x86_64',
};

const KEY_NAMES = ['SESSION_KEY', 'JOIN_KEY', 'LOBBY_MASTER_KEY'];

class EnvError extends Error {
  constructor(problems) {
    super(`Invalid environment:\n  - ${problems.join('\n  - ')}`);
    this.name = 'EnvError';
    this.problems = problems;
  }
}

function isBlank(v) {
  return v === undefined || v === null || String(v).trim() === '';
}

function parsePort(name, value, problems) {
  const s = String(value).trim();
  if (!/^\d+$/.test(s)) {
    problems.push(`${name} must be a port number, got "${value}"`);
    return null;
  }
  const n = Number(s);
  if (n < 1 || n > 65535) {
    problems.push(`${name} must be in 1..65535, got ${n}`);
    return null;
  }
  return n;
}

// "8080-8085", "8080,8081,8090-8092" -> [8080, ...] in the order written, duplicates refused.
function parsePortList(name, value, problems) {
  const ports = [];
  for (const part of String(value).split(',').map((p) => p.trim()).filter((p) => p !== '')) {
    const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const lo = parsePort(name, range[1], problems);
      const hi = parsePort(name, range[2], problems);
      if (lo === null || hi === null) continue;
      if (hi < lo) {
        problems.push(`${name} range "${part}" runs backwards`);
        continue;
      }
      for (let p = lo; p <= hi; p++) ports.push(p);
    } else {
      const p = parsePort(name, part, problems);
      if (p !== null) ports.push(p);
    }
  }
  if (ports.length === 0) problems.push(`${name} names no ports`);
  if (new Set(ports).size !== ports.length) problems.push(`${name} names a port twice`);
  return ports;
}

// MYSQL_* alone: what src/migrate.js needs, and part of what the brain needs.
function readMysql(raw, problems) {
  for (const name of ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DATABASE']) {
    if (isBlank(raw[name])) problems.push(`${name} is required`);
  }
  if (raw.MYSQL_PASSWORD === undefined) problems.push('MYSQL_PASSWORD is required (it may be empty)');
  const mysql = {
    host: raw.MYSQL_HOST,
    user: raw.MYSQL_USER,
    password: raw.MYSQL_PASSWORD,
    database: raw.MYSQL_DATABASE,
  };
  if (!isBlank(raw.MYSQL_PORT)) mysql.port = parsePort('MYSQL_PORT', raw.MYSQL_PORT, problems);
  return mysql;
}

function loadMysqlEnv(raw = process.env) {
  const problems = [];
  const mysql = readMysql(raw, problems);
  if (problems.length) throw new EnvError(problems);
  return Object.freeze(mysql);
}

function loadEnv(raw = process.env) {
  const problems = [];
  const env = isBlank(raw.ENV) ? 'legacy' : String(raw.ENV).trim();
  if (!ENVS.includes(env)) problems.push(`ENV must be one of ${ENVS.join(', ')}, got "${env}"`);
  const legacy = env === 'legacy';

  const pick = (name) => {
    if (!isBlank(raw[name])) return String(raw[name]).trim();
    return legacy ? LEGACY_DEFAULTS[name] : undefined;
  };

  // A new environment spells its ports out, so it can never default onto the legacy brain's. It runs one server
  // binary per wire protocol from SERVERS_DIR's manifest (M4), so SERVER_BINARY is the legacy brain's alone.
  const required = legacy ? ['PUBLIC_PORT', 'GAME_PORTS', 'SERVER_BINARY']
    : ['PUBLIC_PORT', 'GAME_PORTS', 'INTERNAL_PORT', 'SERVERS_DIR', 'GAME_HOST'];
  for (const name of required) {
    if (pick(name) === undefined) problems.push(`${name} is required when ENV=${env}`);
  }

  const publicPortRaw = pick('PUBLIC_PORT');
  const publicPort = publicPortRaw === undefined ? null : parsePort('PUBLIC_PORT', publicPortRaw, problems);
  const internalPort = isBlank(raw.INTERNAL_PORT) ? null : parsePort('INTERNAL_PORT', raw.INTERNAL_PORT, problems);
  if (publicPort !== null && internalPort !== null && publicPort === internalPort) {
    problems.push('INTERNAL_PORT must differ from PUBLIC_PORT');
  }

  const gamePortsRaw = pick('GAME_PORTS');
  const gamePorts = gamePortsRaw === undefined ? [] : parsePortList('GAME_PORTS', gamePortsRaw, problems);
  for (const p of [publicPort, internalPort]) {
    if (p !== null && gamePorts.includes(p)) problems.push(`GAME_PORTS must not include the brain's own port ${p}`);
  }

  const keys = {};
  for (const name of KEY_NAMES) {
    if (isBlank(raw[name])) {
      keys[name] = null;
      continue;
    }
    const v = String(raw[name]).trim();
    if (!/^[0-9a-fA-F]{64}$/.test(v)) problems.push(`${name} must be 64 hex characters (32 bytes, openssl rand -hex 32)`);
    keys[name] = v.toLowerCase();
  }

  // /v1 signs sessions with SESSION_KEY (RJ 465), join tokens with JOIN_KEY and derives lobby keys from
  // LOBBY_MASTER_KEY (M4): a new environment cannot serve without all three, and no two may be the same key.
  if (!legacy) {
    for (const name of KEY_NAMES) if (keys[name] === null) problems.push(`${name} is required when ENV=${env}`);
  }
  const given = KEY_NAMES.filter((n) => keys[n]);
  if (new Set(given.map((n) => keys[n])).size !== given.length) problems.push(`${given.join(', ')} must be different keys`);

  let serversDir = null;
  if (!isBlank(raw.SERVERS_DIR)) {
    serversDir = String(raw.SERVERS_DIR).trim().replace(/\/+$/, '');
    if (!serversDir.startsWith('/')) problems.push('SERVERS_DIR must be an absolute path');
  }
  // A new environment keeps each game server's output by default (a server that died before its first line once took
  // the box down with nothing to read); SERVER_LOGS_DIR=off discards it, as the legacy brain does.
  let serverLogsDir = legacy ? null : `/opt/rj/${env}/logs/servers`;
  if (!isBlank(raw.SERVER_LOGS_DIR)) {
    serverLogsDir = String(raw.SERVER_LOGS_DIR).trim().replace(/\/+$/, '');
    if (serverLogsDir === 'off') serverLogsDir = null;
    else if (!serverLogsDir.startsWith('/')) problems.push('SERVER_LOGS_DIR must be an absolute path (or off)');
  }

  let configUrl = null;
  if (!isBlank(raw.CONFIG_URL)) {
    try {
      const u = new URL(String(raw.CONFIG_URL).trim());
      if (u.protocol !== 'https:') problems.push('CONFIG_URL must be https');
      configUrl = u.toString();
    } catch (e) {
      problems.push(`CONFIG_URL is not a URL: "${raw.CONFIG_URL}"`);
    }
  }

  const mysql = readMysql(raw, problems);
  const feedbackSheet = readFeedbackSheet(raw);
  const push = readPush(raw);
  // RJ 493: when the guest cull first runs after boot, and how often after that. A local stack sets them short.
  const guestCullFirstSec = readSeconds(raw, 'GUEST_CULL_FIRST_SEC', 300, 0, problems);
  const guestCullEverySec = readSeconds(raw, 'GUEST_CULL_EVERY_SEC', 3600, 1, problems);
  const joinUrlBase = readJoinUrlBase(raw, env, problems);
  const joinPageOrigins = readJoinPageOrigins(raw, joinUrlBase, problems);
  // RJ 458: how long a follow ticket waits for its inviter to take a seat. A local stack sets it short.
  const followWindowSec = readSeconds(raw, 'FOLLOW_WINDOW_SEC', 600, 1, problems);
  // RJ 614: write log.debug()'s lines too.
  const logDebug = isBlank(raw.LOG_DEBUG) ? '0' : String(raw.LOG_DEBUG).trim();
  if (!['0', '1'].includes(logDebug)) problems.push(`LOG_DEBUG must be 0 or 1, got "${raw.LOG_DEBUG}"`);

  if (problems.length) throw new EnvError(problems);

  return Object.freeze({
    ENV: env,
    // null: every interface, as app.listen(port) did before RJ 462. Only the legacy brain gets it by default.
    BIND_HOST: !isBlank(raw.BIND_HOST) ? String(raw.BIND_HOST).trim() : (legacy ? null : '127.0.0.1'),
    PUBLIC_PORT: publicPort,
    INTERNAL_PORT: internalPort,
    MYSQL: Object.freeze(mysql),
    SESSION_KEY: keys.SESSION_KEY,
    JOIN_KEY: keys.JOIN_KEY,
    LOBBY_MASTER_KEY: keys.LOBBY_MASTER_KEY,
    GAME_HOST: isBlank(raw.GAME_HOST) ? null : String(raw.GAME_HOST).trim(),
    GAME_PORTS: Object.freeze(gamePorts),
    SERVER_BINARY: legacy ? pick('SERVER_BINARY') : null,
    SERVERS_DIR: serversDir,
    // Each game server's stdout and stderr, as lobby-<id>.log (match/host.js caps them). null: discarded.
    SERVER_LOGS_DIR: serverLogsDir,
    CONFIG_URL: configUrl,
    // RJ 489: where the feedback forwarder sends rows ({url, secret}), or null: rows wait in the database.
    FEEDBACK_SHEET: feedbackSheet.sheet,
    // Why a half-set or malformed pair was ignored; app.js logs each at boot.
    FEEDBACK_SHEET_WARNINGS: Object.freeze(feedbackSheet.warnings),
    // RJ 497: where each push provider's key is ({keyFile, url} and {keyFile, keyId, teamId, url}), or null: off.
    PUSH: Object.freeze({ fcm: push.fcm, apns: push.apns }),
    // Why a half-set provider was ignored; app.js logs each at boot.
    PUSH_WARNINGS: Object.freeze(push.warnings),
    GUEST_CULL_FIRST_SEC: guestCullFirstSec,
    GUEST_CULL_EVERY_SEC: guestCullEverySec,
    // RJ 458: what an invite's url starts with (no trailing slash), or null: POST /v1/me/invites answers INTERNAL.
    JOIN_URL_BASE: joinUrlBase,
    // RJ 458: the origins whose pages may read GET /v1/invites/:id (CORS), exactly as a browser sends Origin.
    JOIN_PAGE_ORIGINS: Object.freeze(joinPageOrigins),
    FOLLOW_WINDOW_SEC: followWindowSec,
    LOG_DEBUG: logDebug === '1',
  });
}

// An optional whole number of seconds in lo..86400, or its default.
function readSeconds(raw, name, def, lo, problems) {
  if (isBlank(raw[name])) return def;
  const s = String(raw[name]).trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isInteger(n) || n < lo || n > 86400) {
    problems.push(`${name} must be a whole number of seconds in ${lo}..86400, got "${raw[name]}"`);
    return def;
  }
  return n;
}

// RJ 458 (Wobble Planet specs/invite-links.md, 2.1): an invite's url is JOIN_URL_BASE/<id>. Unset, dev and alpha take
// the link domain's own (an existing .env needs no new line); legacy and prod have none. Set, it must be an https URL
// with no query, fragment or credentials; a trailing slash is dropped.
const JOIN_URL_DEFAULTS = Object.freeze({
  dev: 'https://join.riftjumpers.space/dev',
  alpha: 'https://join.riftjumpers.space',
});

function readJoinUrlBase(raw, env, problems) {
  if (isBlank(raw.JOIN_URL_BASE)) return JOIN_URL_DEFAULTS[env] || null;
  const s = String(raw.JOIN_URL_BASE).trim().replace(/\/+$/, '');
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    problems.push(`JOIN_URL_BASE is not a URL: "${raw.JOIN_URL_BASE}"`);
    return null;
  }
  if (u.protocol !== 'https:' || u.search || u.hash || u.username || u.password) {
    problems.push(`JOIN_URL_BASE must be https://host[/path], with no query, fragment or credentials, got "${raw.JOIN_URL_BASE}"`);
    return null;
  }
  return s;
}

// JOIN_PAGE_ORIGINS (RJ 458): the origins of the page an invite link opens, which reads GET /v1/invites/:id from the
// browser; CORS allows these and nothing else. Comma- or space-separated. Unset: JOIN_URL_BASE's own origin (none
// without one). Each is https://host[:port] (http only for localhost or 127.0.0.1, a local preview), with no path.
function readJoinPageOrigins(raw, joinUrlBase, problems) {
  if (isBlank(raw.JOIN_PAGE_ORIGINS)) return joinUrlBase ? [new URL(joinUrlBase).origin] : [];
  const out = [];
  for (const part of String(raw.JOIN_PAGE_ORIGINS).split(/[\s,]+/).filter((p) => p !== '')) {
    let u = null;
    try {
      u = new URL(part);
    } catch (e) {
      u = null;
    }
    const loopback = u && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if (!u || !(u.protocol === 'https:' || (u.protocol === 'http:' && loopback)) || u.origin !== part.replace(/\/$/, '')) {
      problems.push(`JOIN_PAGE_ORIGINS: "${part}" is not an origin (https://host[:port], no path)`);
      continue;
    }
    if (!out.includes(u.origin)) out.push(u.origin);
  }
  return out;
}

// FEEDBACK_SHEET_URL and FEEDBACK_SHEET_SECRET (RJ 489, ops/feedback/README.md): both optional, and both or neither.
// A bad pair is a warning, not a refusal to boot: an optional sheet setting must never take logins and matchmaking
// down with it. The URL must be https; the secret 64 hex characters (openssl rand -hex 32), like the other keys.
function readFeedbackSheet(raw) {
  const warnings = [];
  const url = isBlank(raw.FEEDBACK_SHEET_URL) ? null : String(raw.FEEDBACK_SHEET_URL).trim();
  const secret = isBlank(raw.FEEDBACK_SHEET_SECRET) ? null : String(raw.FEEDBACK_SHEET_SECRET).trim();
  if (url === null && secret === null) return { sheet: null, warnings };
  if (url === null || secret === null) {
    warnings.push(`FEEDBACK_SHEET_URL and FEEDBACK_SHEET_SECRET go together, and only ${url === null ? 'the secret' : 'the URL'} is set: feedback is not forwarded`);
    return { sheet: null, warnings };
  }
  let ok = true;
  try {
    if (new URL(url).protocol !== 'https:') {
      warnings.push('FEEDBACK_SHEET_URL must be https: feedback is not forwarded');
      ok = false;
    }
  } catch (e) {
    warnings.push('FEEDBACK_SHEET_URL is not a URL: feedback is not forwarded');
    ok = false;
  }
  if (!/^[0-9a-fA-F]{64}$/.test(secret)) {
    warnings.push('FEEDBACK_SHEET_SECRET must be 64 hex characters (openssl rand -hex 32): feedback is not forwarded');
    ok = false;
  }
  return { sheet: ok ? Object.freeze({ url, secret }) : null, warnings };
}

// The push providers (RJ 497; Wobble Planet specs/push.md, 2.6), each on its own: FCM_KEY_FILE (a service account's
// JSON); APNS_KEY_FILE (the .p8) with APNS_KEY_ID and APNS_TEAM_ID (Apple's 10 characters). Unset: that provider is off.
// Half set or malformed: one warning, and off, never a refusal to boot (as the feedback sheet's pair). FCM_URL and
// APNS_URL point a test at a fake server (src/push/keys.js pushUrl: https, or http to 127.0.0.1); they are read only
// with their provider's key. The files themselves are read by app.js (startPush).
function readPush(raw) {
  const warnings = [];
  const get = (name) => (isBlank(raw[name]) ? null : String(raw[name]).trim());
  const provider = (names, urlName, build) => {
    const given = names.filter((n) => get(n) !== null);
    if (given.length === 0) return null;
    const off = (why) => {
      warnings.push(`${why}: no ${urlName === 'FCM_URL' ? 'Android' : 'iOS'} phone is notified`);
      return null;
    };
    if (given.length < names.length) return off(`${names.join(', ')} go together, and ${names.filter((n) => !given.includes(n)).join(', ')} is not set`);
    for (const n of names.filter((x) => x.endsWith('_FILE'))) if (!get(n).startsWith('/')) return off(`${n} must be an absolute path`);
    for (const n of names.filter((x) => x.endsWith('_ID'))) {
      if (!/^[A-Z0-9]{10}$/.test(get(n))) return off(`${n} must be 10 capital letters and digits`);
    }
    const url = get(urlName) === null ? undefined : pushUrl(get(urlName));
    if (url === null) return off(`${urlName} must be https (or http to 127.0.0.1)`);
    return Object.freeze({ ...build(), ...(url ? { url } : {}) });
  };
  const fcm = provider(['FCM_KEY_FILE'], 'FCM_URL', () => ({ keyFile: get('FCM_KEY_FILE') }));
  const apns = provider(['APNS_KEY_FILE', 'APNS_KEY_ID', 'APNS_TEAM_ID'], 'APNS_URL',
    () => ({ keyFile: get('APNS_KEY_FILE'), keyId: get('APNS_KEY_ID'), teamId: get('APNS_TEAM_ID') }));
  return { fcm, apns, warnings };
}

module.exports = { loadEnv, loadMysqlEnv, EnvError, ENVS, LEGACY_DEFAULTS, JOIN_URL_DEFAULTS };
