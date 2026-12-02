// test-session.js
// Automated test sessions: one terminal at a time is put under the control of
// a test tool, which queues response plans for it and reads back a journal of
// everything that terminal sent and received.
//
// Compatibility rule: a terminal without an active session is not touched —
// every request goes to the normal route handlers exactly as before. For a
// terminal under test the order is:
//   1. its test plans (consumed in order, first match wins)
//   2. manual settings aimed at that terminal (per-terminal fault, confirm
//      reject, OTA arm) — handled by the normal routes
//   3. the normal response
// Faults set for all terminals from the Web UI do not apply to a terminal
// under test (fault-injection.js asks isUnderTest()).
//
// State lives in memory: a deploy or pm2 restart ends every session. The test
// tool detects that by comparing /ctrl/version deploy_time.

const crypto = require('crypto');
const fs = require('fs');
const { Router } = require('express');

const DEFAULT_TTL_S = 600;
const MAX_TTL_S = 3600;
const JOURNAL_MAX = 5000;          // entries kept per session; older ones are dropped
const BODY_CAPTURE_MAX = 65536;    // bytes of each request/response body kept in the journal
const SWEEP_INTERVAL_MS = 5000;
const DEFAULT_HOLD_MS = 30000;     // 'no_response': how long to hold before dropping the socket

// terminal_id -> session
const sessions = new Map();

function now() { return Date.now(); }

function getSession(imei) {
  const s = sessions.get(imei);
  if (!s) return null;
  if (s.expires_at <= now()) {
    endSession(imei, 'expired');
    return null;
  }
  return s;
}

function isUnderTest(imei) {
  return !!(imei && getSession(imei));
}

function journal(imei, entry) {
  const s = getSession(imei);
  if (!s) return null;
  s.seq += 1;
  const e = { seq: s.seq, t: new Date().toISOString(), ...entry };
  s.journal.push(e);
  if (s.journal.length > JOURNAL_MAX) {
    s.journal.shift();
    s.dropped += 1;
  }
  return e;
}

function endSession(imei, reason) {
  const s = sessions.get(imei);
  if (!s) return false;
  sessions.delete(imei);
  console.log(`[TEST] session ${s.id} for ${imei} ended (${reason})`);
  return true;
}

setInterval(() => {
  for (const imei of [...sessions.keys()]) getSession(imei);
}, SWEEP_INTERVAL_MS).unref();

function publicSession(s) {
  return {
    id: s.id,
    terminal_id: s.imei,
    owner: s.owner,
    created_at: new Date(s.created_at).toISOString(),
    expires_at: new Date(s.expires_at).toISOString(),
    plans: s.plans.length,
    journal_seq: s.seq,
    journal_dropped: s.dropped,
    pong_paused: s.pong_paused,
  };
}

// ─── Plans ──────────────────────────────────────────────────────────────────

const PLAN_MODES = new Set(['respond', 'delay', 'no_response', 'close', 'raw']);

// API name = path under /api/v1/terminal, e.g. 'payment/confirm', 'status'
function apiName(req) {
  return (req.path || '').replace(/^\/+|\/+$/g, '');
}

function planMatches(plan, api, req) {
  if (plan.api !== '*' && plan.api !== api) return false;
  const m = plan.match;
  if (!m) return true;
  if (m.headers) {
    for (const [name, want] of Object.entries(m.headers)) {
      const got = req.get(name);
      if (want === null) { if (got !== undefined) return false; continue; }
      if (got === undefined || !new RegExp(want).test(got)) return false;
    }
  }
  if (m.body) {
    const body = req.body || {};
    for (const [field, want] of Object.entries(m.body)) {
      if (String(body[field]) !== String(want)) return false;
    }
  }
  return true;
}

// Replace {{req.<field>}} in strings with the request body field
function fillTemplate(value, reqBody) {
  if (typeof value === 'string') {
    return value.replace(/\{\{req\.([A-Za-z0-9_]+)\}\}/g, (_, f) => (reqBody && reqBody[f] != null ? String(reqBody[f]) : ''));
  }
  if (Array.isArray(value)) return value.map(v => fillTemplate(v, reqBody));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fillTemplate(v, reqBody);
    return out;
  }
  return value;
}

function validatePlan(p) {
  if (!p || typeof p !== 'object') return 'plan must be an object';
  if (!p.api || typeof p.api !== 'string') return 'api required (e.g. "payment/confirm" or "*")';
  const mode = p.mode || 'respond';
  if (!PLAN_MODES.has(mode)) return `unknown mode: ${mode}`;
  if (mode === 'respond' && !Number.isInteger(p.status)) return 'respond needs an integer status';
  if (mode === 'raw') {
    if (typeof p.raw_head !== 'string') return 'raw needs raw_head (status line and headers, CRLF, blank line)';
    if (p.body_file_id != null && !Number.isInteger(p.body_file_id)) return 'body_file_id must be an OTA file id';
    if (p.body_bytes != null && !(Number.isInteger(p.body_bytes) && p.body_bytes >= 0)) return 'body_bytes must be >= 0';
    if (p.body_zero_bytes != null && !(Number.isInteger(p.body_zero_bytes) && p.body_zero_bytes >= 0
      && p.body_zero_bytes <= RAW_ZERO_MAX)) return `body_zero_bytes must be 0..${RAW_ZERO_MAX}`;
  }
  if (p.times != null && !(Number.isInteger(p.times) && (p.times > 0 || p.times === -1))) return 'times must be a positive integer or -1';
  if (p.delay_ms != null && !(Number.isFinite(p.delay_ms) && p.delay_ms >= 0)) return 'delay_ms must be >= 0';
  return null;
}

function takePlan(s, api, req) {
  const idx = s.plans.findIndex(p => planMatches(p, api, req));
  if (idx < 0) return null;
  const plan = s.plans[idx];
  plan.used += 1;
  if (plan.times !== -1 && plan.used >= plan.times) s.plans.splice(idx, 1);
  return plan;
}

// ─── Middleware on /api/v1/terminal ─────────────────────────────────────────

function captureResponse(res, onDone) {
  const chunks = [];
  let size = 0;
  const push = (chunk, encoding) => {
    if (chunk == null || size >= BODY_CAPTURE_MAX) return;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
    chunks.push(b.subarray(0, BODY_CAPTURE_MAX - size));
    size += b.length;
  };
  const origWrite = res.write;
  const origEnd = res.end;
  res.write = function (chunk, encoding, cb) { push(chunk, encoding); return origWrite.call(this, chunk, encoding, cb); };
  res.end = function (chunk, encoding, cb) {
    if (typeof chunk !== 'function') push(chunk, encoding);
    return origEnd.call(this, chunk, encoding, cb);
  };
  res.on('finish', () => onDone({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  res.on('close', () => { if (!res.writableFinished) onDone({ status: null, aborted: true }); });
}

// Journals go into test reports: never keep the token or WS signature itself.
function maskSecrets(url) {
  return String(url || '').replace(/([?&](?:token|sign)=)[^&]*/g, '$1***');
}

// Authorization header summary instead of the value: present, length, and
// whether it equals the token this server last issued to the terminal.
function authSummary(req, imei) {
  const v = req.get('Authorization');
  if (v === undefined) return { present: false };
  let issued = null;
  try { issued = require('./db').getToken(imei); } catch (_) {}
  return { present: true, length: v.length, matches_issued_token: issued ? v === issued : null };
}

function safeHeaders(headers) {
  const out = { ...headers };
  if ('authorization' in out) out.authorization = '***';
  return out;
}

function middleware(req, res, next) {
  const imei = (req.body && req.body.terminal_id) || null;
  const s = imei ? getSession(imei) : null;
  if (!s) return next();

  const api = req.testApi || apiName(req);
  const plan = takePlan(s, api, req);
  const entry = journal(imei, {
    kind: 'http',
    method: req.method,
    api,
    path: req.originalUrl,
    headers: safeHeaders(req.headers),
    auth: authSummary(req, imei),
    body_raw: req.rawBody ? req.rawBody.subarray(0, BODY_CAPTURE_MAX).toString('utf8') : '',
    plan_id: plan ? plan.id : null,
    response: null,
  });
  let recorded = false;
  captureResponse(res, (r) => {
    if (recorded) return;
    recorded = true;
    if (r.body) r.body = r.body.replace(/("token"\s*:\s*")[^"]*/g, '$1***');
    if (entry) entry.response = r;
  });

  if (!plan) return next();

  const mode = plan.mode || 'respond';
  console.log(`[TEST] ${imei} ${api} -> plan ${plan.id} (${mode})`);
  const delay = plan.delay_ms || 0;

  if (mode === 'close') {
    setTimeout(() => req.socket.destroy(), delay);
    return;
  }
  if (mode === 'no_response') {
    const t = setTimeout(() => req.socket.destroy(), plan.hold_ms || DEFAULT_HOLD_MS);
    res.on('close', () => clearTimeout(t));
    return;
  }
  if (mode === 'delay') {
    setTimeout(next, delay);
    return;
  }
  if (mode === 'raw') {
    setTimeout(() => sendRaw(req, plan, entry), delay);
    return;
  }
  // respond
  setTimeout(() => {
    if (res.writableEnded || req.socket.destroyed) return;
    if (plan.headers) res.set(fillTemplate(plan.headers, req.body));
    res.status(plan.status);
    if (plan.body === undefined) return res.end();
    const body = fillTemplate(plan.body, req.body);
    if (typeof body === 'string') return res.type(plan.content_type || 'application/json').send(body);
    return res.json(body);
  }, delay);
}

// ─── Raw responses ──────────────────────────────────────────────────────────
// mode 'raw' writes bytes straight to the socket, so a test can send what an
// HTTP library refuses to: a wrong or missing Content-Length, a wrong
// Content-Type, headers only, or two responses in one. Behind nginx (http)
// these are cleaned up before the terminal sees them; the direct TLS listener
// (server.js) passes them through untouched.
//   raw_head      status line + headers + blank line, as sent. {{body_length}},
//                 {{body_length+N}} and {{body_length-N}} become numbers.
//   body_file_id  body = that uploaded OTA image, or
//   body_b64 / body  body given in the plan (base64 / text)
//   body_zero_bytes  body = that many 0x00 bytes (a long body that is no image)
//   body_bytes    send only the first N bytes of the body
//   raw_tail      bytes after the body (e.g. a second response)
//   after         'close' (default: end the connection) or 'hold' (leave it
//                 open for hold_ms, then drop it)
// The body is paced by the OTA download throttle when one is set.
const RAW_TICK_MS = 100;
const RAW_ZERO_MAX = 4 * 1024 * 1024;

function rawBody(plan) {
  let body = Buffer.alloc(0);
  if (plan.body_file_id != null) {
    const f = require('./db').getOtaFile(plan.body_file_id);
    if (f && fs.existsSync(f.stored_path)) body = fs.readFileSync(f.stored_path);
  } else if (plan.body_zero_bytes != null) {
    body = Buffer.alloc(plan.body_zero_bytes);
  } else if (typeof plan.body_b64 === 'string') {
    body = Buffer.from(plan.body_b64, 'base64');
  } else if (typeof plan.body === 'string') {
    body = Buffer.from(plan.body, 'utf8');
  }
  if (plan.body_bytes != null) body = body.subarray(0, plan.body_bytes);
  return body;
}

function fillLength(text, len) {
  return text.replace(/\{\{body_length(?:([+-])(\d+))?\}\}/g,
    (_, sign, n) => String(sign ? (sign === '+' ? len + Number(n) : len - Number(n)) : len));
}

function sendRaw(req, plan, entry) {
  const sock = req.socket;
  if (sock.destroyed) return;
  const body = rawBody(plan);
  const head = Buffer.from(fillLength(plan.raw_head, body.length), 'latin1');
  const tail = Buffer.from(fillLength(plan.raw_tail || '', body.length), 'latin1');
  const data = Buffer.concat([head, body, tail]);
  const bps = require('./routes/ota-download').getThrottle();
  const perTick = bps > 0 ? Math.max(1, Math.round(bps * RAW_TICK_MS / 1000)) : data.length;
  let sent = 0;
  const done = () => {
    if (entry) entry.raw = { bytes_planned: data.length, bytes_sent: sent, body_bytes: body.length };
    if (sock.destroyed) return;
    if (plan.after === 'hold') setTimeout(() => sock.destroy(), plan.hold_ms || DEFAULT_HOLD_MS);
    else sock.end();
  };
  const tick = () => {
    if (sock.destroyed) return done();
    const n = Math.min(perTick, data.length - sent);
    sock.write(data.subarray(sent, sent + n));
    sent += n;
    if (sent >= data.length) return done();
    setTimeout(tick, RAW_TICK_MS);
  };
  tick();
}

// ─── Firmware download under test ───────────────────────────────────────────
// GET /ota/t/<terminal_id>/<file>: a firmware URL a test hands out in a
// firmware_update answer. The download is journaled as api "ota_download"
// for that terminal's session and answered from its plans; without a plan
// it is 404, so a terminal that downloads by mistake never gets an image.
// Unknown terminals (no session) get 404 and nothing is recorded.
function fotaDownload(req, res) {
  const imei = req.params.tid;
  if (!getSession(imei)) return res.status(404).type('text/plain').send('no test session');
  req.body = { terminal_id: imei };
  req.testApi = 'ota_download';
  return middleware(req, res, () => res.status(404).type('text/plain').send('no firmware for this test'));
}

// ─── WebSocket hooks (called from ws/handler.js) ────────────────────────────

function journalWs(imei, direction, data) {
  if (!isUnderTest(imei)) return;
  journal(imei, { kind: 'ws', direction, data: String(data).slice(0, BODY_CAPTURE_MAX) });
}

function journalWsEvent(imei, event, detail) {
  if (!isUnderTest(imei)) return;
  journal(imei, { kind: 'ws_event', event, ...(detail || {}) });
}

function isPongPaused(imei) {
  const s = getSession(imei);
  return !!(s && s.pong_paused);
}

// ─── Control API: /ctrl/test ────────────────────────────────────────────────

function createRouter({ wsHandler, getVersion }) {
  const router = Router();

  // Every call needs the token. Without CTRL_TEST_TOKEN set the API is off.
  router.use((req, res, next) => {
    const token = process.env.CTRL_TEST_TOKEN;
    if (!token) return res.status(503).json({ error: 'test API disabled: CTRL_TEST_TOKEN not set' });
    const got = req.get('X-Test-Token') || '';
    const a = Buffer.from(got);
    const b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'bad or missing X-Test-Token' });
    next();
  });

  function sessionOr404(req, res) {
    const imei = req.body?.terminal_id || req.query.terminal_id;
    if (!imei) { res.status(400).json({ error: 'terminal_id required' }); return null; }
    const s = getSession(imei);
    if (!s) { res.status(404).json({ error: `no active session for ${imei}` }); return null; }
    return s;
  }

  router.get('/sessions', (_req, res) => {
    for (const imei of [...sessions.keys()]) getSession(imei);
    res.json({ version: getVersion(), sessions: [...sessions.values()].map(publicSession) });
  });

  // Create a session. A session for the same terminal by the same owner is
  // replaced; another owner's live session is refused (409).
  router.post('/session', (req, res) => {
    const { terminal_id: imei, owner, ttl_s } = req.body || {};
    if (!imei || !owner) return res.status(400).json({ error: 'terminal_id and owner required' });
    const existing = getSession(imei);
    if (existing && existing.owner !== owner) {
      return res.status(409).json({ error: `terminal ${imei} is under test by ${existing.owner}`, session: publicSession(existing) });
    }
    const ttl = Math.min(Math.max(Number(ttl_s) || DEFAULT_TTL_S, 10), MAX_TTL_S);
    const s = {
      id: crypto.randomBytes(6).toString('hex'),
      imei,
      owner: String(owner).slice(0, 64),
      created_at: now(),
      expires_at: now() + ttl * 1000,
      ttl_s: ttl,
      plans: [],
      plan_seq: 0,
      journal: [],
      seq: 0,
      dropped: 0,
      pong_paused: false,
    };
    sessions.set(imei, s);
    journal(imei, { kind: 'session', event: 'start', owner: s.owner });
    console.log(`[TEST] session ${s.id} for ${imei} started by ${s.owner} (ttl ${ttl}s)`);
    res.json({ ok: true, session: publicSession(s), version: getVersion() });
  });

  // Renew; optional new ttl_s
  router.put('/session', (req, res) => {
    const s = sessionOr404(req, res);
    if (!s) return;
    if (req.body?.ttl_s) s.ttl_s = Math.min(Math.max(Number(req.body.ttl_s) || s.ttl_s, 10), MAX_TTL_S);
    s.expires_at = now() + s.ttl_s * 1000;
    res.json({ ok: true, session: publicSession(s) });
  });

  router.delete('/session', (req, res) => {
    const imei = req.body?.terminal_id || req.query.terminal_id;
    if (!imei) return res.status(400).json({ error: 'terminal_id required' });
    res.json({ ok: endSession(imei, 'ended by tool') });
  });

  // Add one plan or a list of plans, appended in order
  router.post('/plan', (req, res) => {
    const s = sessionOr404(req, res);
    if (!s) return;
    const list = Array.isArray(req.body.plans) ? req.body.plans : [req.body.plan];
    for (const p of list) {
      const err = validatePlan(p);
      if (err) return res.status(400).json({ error: err, plan: p });
    }
    const added = list.map(p => {
      s.plan_seq += 1;
      const plan = { ...p, id: `p${s.plan_seq}`, mode: p.mode || 'respond', times: p.times ?? 1, used: 0 };
      s.plans.push(plan);
      return plan;
    });
    journal(s.imei, { kind: 'plan', event: 'add', plans: added.map(p => p.id) });
    res.json({ ok: true, added, plans: s.plans });
  });

  router.get('/plan', (req, res) => {
    const s = sessionOr404(req, res);
    if (!s) return;
    res.json({ plans: s.plans });
  });

  router.delete('/plan', (req, res) => {
    const s = sessionOr404(req, res);
    if (!s) return;
    const n = s.plans.length;
    s.plans = [];
    journal(s.imei, { kind: 'plan', event: 'clear', removed: n });
    res.json({ ok: true, removed: n });
  });

  // Entries with seq > since
  router.get('/journal', (req, res) => {
    const s = sessionOr404(req, res);
    if (!s) return;
    const since = Number(req.query.since) || 0;
    res.json({ seq: s.seq, dropped: s.dropped, entries: s.journal.filter(e => e.seq > since) });
  });

  router.post('/mark', (req, res) => {
    const s = sessionOr404(req, res);
    if (!s) return;
    const e = journal(s.imei, { kind: 'mark', label: String(req.body.label || '') });
    res.json({ ok: true, seq: e.seq });
  });

  // WebSocket actions: send | close | terminate | pong
  router.post('/ws', (req, res) => {
    const s = sessionOr404(req, res);
    if (!s) return;
    const { action } = req.body;
    if (action === 'pong') {
      s.pong_paused = !!req.body.paused;
      journal(s.imei, { kind: 'ws_event', event: s.pong_paused ? 'pong_paused' : 'pong_resumed' });
      return res.json({ ok: true, pong_paused: s.pong_paused });
    }
    const ws = wsHandler.getClient(s.imei);
    if (!ws || ws.readyState !== 1) return res.status(409).json({ error: `${s.imei} not connected` });
    if (action === 'send') {
      const payload = typeof req.body.payload === 'string' ? req.body.payload : JSON.stringify(req.body.payload);
      if (!payload) return res.status(400).json({ error: 'payload required' });
      ws.send(payload);
      journalWs(s.imei, 'send', payload);
      return res.json({ ok: true });
    }
    if (action === 'close') {
      ws.close(Number(req.body.code) || 1000, String(req.body.reason || ''));
      journal(s.imei, { kind: 'ws_event', event: 'server_close', code: Number(req.body.code) || 1000 });
      return res.json({ ok: true });
    }
    if (action === 'terminate') {
      ws.terminate();
      journal(s.imei, { kind: 'ws_event', event: 'server_terminate' });
      return res.json({ ok: true });
    }
    res.status(400).json({ error: `unknown action: ${action}` });
  });

  return router;
}

// Web UI badge: owner and expiry only, no plans or journal
function listSessionsPublic() {
  for (const imei of [...sessions.keys()]) getSession(imei);
  return [...sessions.values()].map(s => ({ terminal_id: s.imei, owner: s.owner, expires_at: new Date(s.expires_at).toISOString() }));
}

module.exports = {
  middleware,
  fotaDownload,
  maskSecrets,
  listSessionsPublic,
  createRouter,
  isUnderTest,
  journalWs,
  journalWsEvent,
  isPongPaused,
  // exposed for the self-test only
  _sessions: sessions,
};
