// Bootstrap: the environment, the database, the lobby registry and the listeners.
// Every value that differs between the legacy brain, dev and alpha comes from config/env.js.

const fs = require('fs');
const path = require('path');
const express = require('express');
const morgan = require('morgan');

const log = require('./log');
const { loadEnv } = require('./config/env');
const { createRemoteConfig } = require('./config/remote');
const { createV1Router } = require('./routes/v1');
const { createAdmission } = require('./admission/admission');
const { initDB, connectDB } = require('./db');
const { createLobbyRegistry } = require('./match/lobbies');
const { createMatchRegistry, brainUrlFor } = require('./match/registry');
const { createManifestReader } = require('./match/manifest');
const { createHost } = require('./match/host');
const { registerLobbyRoutes, registerProbeRoutes } = require('./routes/legacy/lobby');
const { createInternalRouter } = require('./routes/internal');
const { registerStorageRoutes } = require('./routes/legacy/storage');
const { createFeedbackForwarder } = require('./feedback/forwarder');
const { createFeedbackSheetStore } = require('./storage/feedback');
const { createGuestCull } = require('./guests/cull');
const { createInviteSweep } = require('./invites/sweep');
const { createSocialHub } = require('./social/hub');
const { createPartyRoom } = require('./social/partyRoom');
const { createPush, createTagger } = require('./push');
const { createFcm } = require('./push/fcm');
const { createApns } = require('./push/apns');
const { loadFcmKey, loadApnsKey } = require('./push/keys');
const { openCatalog } = require('./contract/shop');
const { logCatalogOpened, checkCatalogSources, partyLoadout } = require('./storage/shop');

// Ensure fatal errors have a dedicated log file outside stdout/stderr.
const fatalLogDir = path.join(__dirname, '..', 'logs');
const fatalLogPath = path.join(fatalLogDir, 'fatal.log');

// Central helper to persist fatal errors with context and stack traces.
function logFatalError(err, context) {
  const timestamp = new Date().toISOString();
  const details = log.redactString(err && err.stack ? err.stack : String(err));
  const line = `[${timestamp}] ${context}\n${details}\n`;
  fs.appendFile(fatalLogPath, line, (writeErr) => {
    if (writeErr) {
      log.error('Failed to write fatal log:', writeErr);
    }
  });
}

// RJ 510: Route 53's health check of alpha (infra/cfn/rj-edge.yaml) GETs / every few seconds, and was 99.8% of the
// log. A check the brain answered 2xx is not logged. Anything else at / is: a check answered otherwise or never
// answered (no headers sent), a query string, another method or another User-Agent.
const ROUTE53_UA = /^Amazon-Route53-Health-Check-Service\b/;

function isPassedHealthCheck(req, res) {
  return req.method === 'GET' && req.originalUrl === '/' && res.headersSent
    && res.statusCode >= 200 && res.statusCode < 300 && ROUTE53_UA.test(req.get('user-agent') || '');
}

// The public app: /v1 (RJ 465) when `v1` is given, and today's routes, unchanged. Takes the registry so tests can
// drive it without a database. v1: {env, remote, now?, match?} (routes/v1/index.js).
// lobbies: the legacy registry (match/lobbies.js); null in a new environment. Only the legacy brain serves today's
// matchmaking and storage routes. A new environment matches through /v1/match/join (M4) and keeps only the two probes
// (GET / and /server_health_check): the storage routes take a user_id without any auth, so serving them there let
// anyone write any account's stats (RJ 494).
function createPublicApp(lobbies, { v1 } = {}) {
  const app = express();
  // Caddy on the same box is the only proxy: req.ip is the client's address behind it (spec 4.9).
  app.set('trust proxy', 'loopback');
  if (v1) app.use('/v1', createV1Router(v1));
  app.use(express.json());
  // Keep request logging minimal and low overhead; through log.js, like every other line.
  app.use(morgan('tiny', { stream: log.stream, skip: isPassedHealthCheck }));

  if (lobbies) {
    registerLobbyRoutes(app, lobbies);
    registerStorageRoutes(app);
  } else {
    registerProbeRoutes(app);
  }

  // Treat unexpected route errors as fatal and return a safe 500 response.
  app.use(function (err, req, res, next) {
    logFatalError(err, `express ${req.method} ${req.originalUrl}`);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

// The internal app (game server -> brain, 127.0.0.1 only; spec 4.11). internal: {env, match, config?, store?, catalog?}.
function createInternalApp(internal) {
  const app = express();
  if (internal) app.use('/internal/v1', createInternalRouter(internal));
  return app;
}

function listen(app, port, host, name) {
  return new Promise((resolve, reject) => {
    const onListening = () => {
      log.info(`Rift brain ${name} listener on ${host || '*'}:${port}`);
      resolve(server);
    };
    const server = host ? app.listen(port, host, onListening) : app.listen(port, onListening);
    server.on('error', reject);
  });
}

async function main() {
  require('dotenv').config();

  fs.mkdirSync(fatalLogDir, { recursive: true });

  // Capture process-level failures so they are recorded as fatal.
  process.on('uncaughtException', (err) => {
    logFatalError(err, 'uncaughtException');
  });

  process.on('unhandledRejection', (err) => {
    logFatalError(err, 'unhandledRejection');
  });

  let env;
  try {
    env = loadEnv(process.env);
  } catch (err) {
    log.error(err.message);
    logFatalError(err, 'boot: environment');
    process.exitCode = 1;
    return;
  }
  log.setDebug(env.LOG_DEBUG);
  log.info(`Rift brain ENV=${env.ENV}`);

  initDB(env.MYSQL);
  await connectDB();

  // The legacy brain: today's routes and registry, unchanged.
  if (env.ENV === 'legacy') {
    const lobbies = createLobbyRegistry({ ports: env.GAME_PORTS, serverBinary: env.SERVER_BINARY });
    lobbies.start();
    await listen(createPublicApp(lobbies), env.PUBLIC_PORT, env.BIND_HOST, 'public');
    if (env.INTERNAL_PORT !== null) await listen(createInternalApp(null), env.INTERNAL_PORT, '127.0.0.1', 'internal');
    return;
  }

  // A new environment: /v1 with its remote config's gates, and matchmaking per wire protocol (M4).
  const remote = createRemoteConfig({ env: env.ENV, url: env.CONFIG_URL });
  await remote.start();
  const config = () => remote.current();
  // RJ 601: the shop's catalog, opened once and handed to both routers (Wobble Planet specs/shop.md, 2.2). An invalid
  // file closes the shop, not the brain: its routes answer INTERNAL and the accolade answers carry unlocked_items [].
  const catalog = openCatalog();
  logCatalogOpened(catalog);
  const match = createMatchRegistry({
    env,
    manifest: createManifestReader(env.SERVERS_DIR),
    host: createHost({ serversDir: env.SERVERS_DIR, brainUrl: brainUrlFor(env), logDir: env.SERVER_LOGS_DIR }),
    config,
    followWindowMs: env.FOLLOW_WINDOW_SEC * 1000,
    // RJ 612: what a party member wears in the party view (every slot "" while the shop is closed).
    readLoadout: (uid) => partyLoadout(uid, { catalog }),
  });
  // The internal listener first: lobbies that outlived the last brain heartbeat into it from the first moment.
  await listen(createInternalApp({ env, match, config, catalog }), env.INTERNAL_PORT, '127.0.0.1', 'internal');
  match.start();
  const admission = createAdmission({ env, config });
  admission.start();
  const { app, social } = createPublicSide({ env, remote, config, match, admission, catalog });
  social.start();
  const server = await listen(app, env.PUBLIC_PORT, env.BIND_HOST, 'public');
  startPartyRoom(server, { env, config, match });
  // RJ 601: each accolade item's key against the two accolade tables; never throws, and closes nothing (such an item
  // stays locked). Not awaited: the rest of the boot does not wait on it.
  checkCatalogSources(catalog);
  startFeedbackForwarder(env, config);
  // RJ 493: idle guests, first after GUEST_CULL_FIRST_SEC, then every GUEST_CULL_EVERY_SEC.
  createGuestCull({ config, match, social, firstMs: env.GUEST_CULL_FIRST_SEC * 1000, everyMs: env.GUEST_CULL_EVERY_SEC * 1000 }).start();
  // RJ 458: expired invites, on the cull's cadence.
  createInviteSweep({ firstMs: env.GUEST_CULL_FIRST_SEC * 1000, everyMs: env.GUEST_CULL_EVERY_SEC * 1000 }).start();
  if (env.JOIN_URL_BASE) {
    log.info(`[invites] links are ${env.JOIN_URL_BASE}/<id>; the lookup's CORS allows ${env.JOIN_PAGE_ORIGINS.join(', ') || 'no origin'}; a follow waits ${env.FOLLOW_WINDOW_SEC} s`);
  }
  else log.warn(`[invites] JOIN_URL_BASE is not set for ENV=${env.ENV}: POST /v1/me/invites answers INTERNAL`);
}

// What a new environment's public listener serves, as main() runs it: the /v1 app, and behind it the social hub (RJ 496:
// the long-poll, presence and in-app invites, in memory; presence follows the registry's seats. RJ 604: and each
// member's view of their party, which follows the registry's parties) with the pushes its invites are due (RJ 497).
// stubs: {push, hub, v1}, what a test gives createPush(), createSocialHub() and the /v1 router of its own.
function createPublicSide({ env, remote, config, match, admission, catalog }, stubs = {}) {
  const push = startPush(env, config, stubs.push);
  const social = createSocialHub({
    presenceOf: match.presenceOf, lobbyOf: match.lobbyOf, partyOf: match.partyOf, partyExitOf: match.partyExitOf,
    partyMates: match.partyMates, push, ...stubs.hub,
  });
  push.onDropped(social.pushChanged);
  match.onPresence(social.presenceChanged);
  match.onParty(social.partyChanged);
  return { app: createPublicApp(null, { v1: { env, remote, match, admission, social, push, catalog, ...stubs.v1 } }), social };
}

// RJ 497: push notifications (src/push/): a sender for each provider whose key the .env names and that reads. Anything
// wrong with one is a warning and leaves it off; it never stops the boot. deps: createPush()'s, for a test.
function startPush(env, config, deps = {}) {
  const logger = deps.logger || log;
  for (const w of env.PUSH_WARNINGS) logger.warn(`[push] ${w}`);
  const senders = {};
  const add = (name, setting, make) => {
    if (!setting) return;
    try {
      senders[name] = make(setting);
    } catch (e) {
      logger.warn(`[push] ${name === 'fcm' ? 'FCM_KEY_FILE' : 'APNS_KEY_FILE'} ${e.message}: no ${name === 'fcm' ? 'Android' : 'iOS'} phone is notified`);
    }
  };
  const now = deps.now ? { now: deps.now } : {};
  add('fcm', env.PUSH.fcm, ({ keyFile, url }) => createFcm({ key: loadFcmKey(keyFile), url, ...now }));
  add('apns', env.PUSH.apns, ({ keyFile, keyId, teamId, url }) => createApns({ key: { privateKey: loadApnsKey(keyFile), keyId, teamId }, url, ...now }));
  const names = Object.keys(senders);
  logger.info(`[push] ${names.length ? `keys for ${names.join(' and ')}` : 'no keys: nobody is notified'}; flags.push is ${config().flags.push}`);
  return createPush({ config, senders, tagOf: createTagger(env.SESSION_KEY), ...deps });
}

// RJ 614: the party room (social/partyRoom.js), a WebSocket on the public listener: closed for whoever the registry takes
// out of their party, pinging, and closed before the brain stops. deps: createPartyRoom()'s; proc: the process, or a
// test's.
function startPartyRoom(server, { proc = process, ...deps }) {
  const room = createPartyRoom(deps);
  deps.match.onParty(room.partyChanged);
  room.attach(server);
  room.start();
  closeRoomOnSignal(room, proc);
  return room;
}

// pm2 stops the brain with SIGINT (a local stack, SIGTERM). The room's members hear 1012 first, for at most a second (pm2
// allows 5); then the signal is raised again, to end the process as it always has.
function closeRoomOnSignal(room, proc = process) {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    proc.once(sig, () => {
      room.shutdown().catch((e) => log.error('[room] shutdown failed:', e)).finally(() => proc.kill(proc.pid, sig));
    });
  }
}

// RJ 489: feedback rows go to the Player Feedback sheet only when the box's .env names it (ops/feedback/README.md);
// without it they wait in the database as `pending`.
function startFeedbackForwarder(env, config) {
  for (const w of env.FEEDBACK_SHEET_WARNINGS) log.warn(`[feedback] ${w}`);
  if (!env.FEEDBACK_SHEET) {
    log.info('[feedback] no sheet configured: feedback is kept in the database and not forwarded');
    return;
  }
  if (typeof fetch !== 'function') {
    log.warn(`[feedback] this Node (${process.version}) has no fetch: feedback is not forwarded (the brain needs Node 20)`);
    return;
  }
  createFeedbackForwarder({ ...env.FEEDBACK_SHEET, config, store: createFeedbackSheetStore() }).start();
  log.info('[feedback] forwarding to the sheet every 30 s');
}

if (require.main === module) {
  main();
}

module.exports = {
  createPublicApp, createInternalApp, createPublicSide, startPush, startPartyRoom, closeRoomOnSignal, main,
};
