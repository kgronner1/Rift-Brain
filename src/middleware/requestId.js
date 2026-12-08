'use strict';
// The request id (spec 4.2, `ref`): in every /v1 error body, in the X-RJ-Ref response header, and in the brain's
// log line for the request, so a player's report and the log meet.

const crypto = require('crypto');
const log = require('../log');

function newRef() {
  return `r-${crypto.randomBytes(6).toString('hex')}`;
}

// The path a log line shows: an invite's id (RJ 458) is a link anyone holding can follow, so it stays out of logs.
function loggedPath(path) {
  return path.replace(/^(\/v1\/invites\/)[^/]+/, '$1:id');
}

// RJ 496: a social long-poll answered ok is not logged. A foregrounded player makes two or three a minute, every
// minute, and they would be most of the log (as RJ 510's health checks were); one refused still is.
function quietOk(req, res) {
  return req.method === 'GET' && res.statusCode === 200 && /^\/v1\/me\/social\/?$/.test(String(req.originalUrl || req.url).split('?')[0]);
}

// Sets req.ref and X-RJ-Ref, and logs one line when the response is finished: method, path (no query), status,
// time, ref, and the error code when there was one (but not an ok social poll: quietOk).
function requestId({ logger = log } = {}) {
  return function requestIdMiddleware(req, res, next) {
    const ref = newRef();
    const started = process.hrtime.bigint();
    const path = loggedPath(String(req.originalUrl || req.url).split('?')[0]);
    req.ref = ref;
    res.setHeader('X-RJ-Ref', ref);
    res.on('finish', () => {
      if (quietOk(req, res)) return;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const code = res.locals.errorCode ? ` ${res.locals.errorCode}` : '';
      logger.info(`[v1] ${ref} ${req.method} ${path} ${res.statusCode}${code} ${ms.toFixed(1)}ms`);
    });
    next();
  };
}

module.exports = { requestId, newRef, loggedPath };
