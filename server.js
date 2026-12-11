require('dotenv').config();
const http = require('http');
const https = require('https');
const fs = require('fs');
const express = require('express');
const { WebSocketServer } = require('ws');
const path = require('path');
const { execSync } = require('child_process');

const { getRecentLogs, getRecentWsMessages, getAllTerminals } = require('./db');
const routes = require('./routes');
const wsHandler = require('./ws/handler');
const productRoute = require('./routes/product');
const confirmRoute = require('./routes/confirm');
const printerRoute = require('./routes/printer');
const faultRoute = require('./routes/fault');
const otaAdminRoute = require('./routes/ota-admin');
const otaDownloadRoute = require('./routes/ota-download');
const testSession = require('./test-session');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Version info ─────────────────────────────────────────────────────────────
function getVersion() {
  // Railway injects RAILWAY_GIT_COMMIT_SHA automatically
  const sha = process.env.RAILWAY_GIT_COMMIT_SHA;
  if (sha) return sha.slice(0, 7);
  try {
    return execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    return 'unknown';
  }
}
const VERSION = getVersion();
const DEPLOY_TIME = new Date().toISOString();
console.log(`Version: ${VERSION}  deployed: ${DEPLOY_TIME}`);

// rawBody: the test journal keeps the bytes the terminal actually sent
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, 'public')));

// SIM7500 sends "Connection: Keep-Alive" and expects the TCP connection to stay
// open until it explicitly sends AT+CHTTPSCLSE. Railway's proxy closes connections
// eagerly after each response, causing +CHTTPSNOTIFY: PEER CLOSED before the
// device can close cleanly. Explicitly advertising keep-alive may help.
app.use((req, res, next) => {
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Keep-Alive', 'timeout=30, max=10');
  next();
});

// ─── HTTPS Mock APIs ─────────────────────────────────────────────────────────
// Terminals under an automated test session are answered from their test
// plans first; every other terminal goes straight to the normal routes.
app.use('/api/v1/terminal', testSession.middleware);
app.use('/api/v1/terminal', routes);

// ─── OTA firmware download (device fetches the image here) ───────────────────
// Public, no auth — mounted outside /api/v1/terminal because the firmware GETs
// the raw image over AT+CHTTPS with no Authorization header.
app.use('/ota/t/:tid', testSession.fotaDownload);
app.use('/ota', otaDownloadRoute);

// ─── OTA admin (upload / arm / trigger, used by the web UI) ──────────────────
app.use('/ctrl/ota', otaAdminRoute);

// ─── Control Panel APIs (used by the web UI) ─────────────────────────────────

// Push a WS command to a specific terminal
app.post('/ctrl/push', (req, res) => {
  const { imei, type, ...extra } = req.body || {};
  if (!imei || !type) return res.status(400).json({ error: 'imei and type required' });
  const ok = wsHandler.pushToTerminal(imei, type, extra);
  res.json({ ok });
});

// Broadcast a WS command to all connected terminals
app.post('/ctrl/broadcast', (req, res) => {
  const { type, ...extra } = req.body || {};
  if (!type) return res.status(400).json({ error: 'type required' });
  const count = wsHandler.broadcast(type, extra);
  res.json({ ok: true, count });
});

// List connected terminals (live WS)
app.get('/ctrl/terminals', (_req, res) => {
  res.json(wsHandler.getConnectedTerminals());
});

// List all known terminals (DB)
app.get('/ctrl/terminals/all', (_req, res) => {
  res.json(getAllTerminals());
});

// Recent HTTPS API logs
app.get('/ctrl/logs', (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  const imei = req.query.imei || null;
  res.json(getRecentLogs(limit, imei));
});

// Recent WS messages
app.get('/ctrl/ws-messages', (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  const imei = req.query.imei || null;
  res.json(getRecentWsMessages(limit, imei));
});

// Version info
app.get('/ctrl/version', (_req, res) => {
  res.json({ version: VERSION, deploy_time: DEPLOY_TIME });
});

// Latest product selection per terminal (for payment_confirm button)
app.get('/ctrl/latest-products', (_req, res) => {
  res.json(productRoute.getAllLatestProducts());
});

// Set next confirm response to reject (one-shot per terminal)
// mode: 'reject'=402 payment declined, 'conflict'=409 retry
app.post('/ctrl/confirm-reject', (req, res) => {
  const { imei, mode } = req.body || {};
  if (!imei) return res.status(400).json({ error: 'imei required' });
  confirmRoute.setRejectNext(imei, mode || 'reject');
  console.log(`[CTRL] Next confirm for ${imei} will be rejected (${mode || 'reject'})`);
  res.json({ ok: true, imei, mode: mode || 'reject' });
});

// Get current reject mode for a terminal
app.get('/ctrl/confirm-reject/:imei', (req, res) => {
  res.json({ mode: confirmRoute.getRejectMode(req.params.imei) });
});

// Printer reports received (newest first); text of one report by id
app.get('/ctrl/printer/reports', (req, res) => {
  const limit = parseInt(req.query.limit) || 30;
  res.json(printerRoute.listReports(req.query.imei || null, limit));
});
app.get('/ctrl/printer/reports/:id', (req, res) => {
  const r = printerRoute.getReport(parseInt(req.params.id));
  if (!r) return res.status(404).json({ error: 'no such report' });
  res.json(r);
});

// Fault injection control
app.use('/ctrl/fault', faultRoute);

// Automated test sessions (needs X-Test-Token; see test-session.js)
app.use('/ctrl/test', testSession.createRouter({
  wsHandler,
  getVersion: () => ({ version: VERSION, deploy_time: DEPLOY_TIME }),
}));
app.get('/ctrl/test-sessions', (_req, res) => {
  // Read-only list for the Web UI (no token): which terminals are under test
  res.json(testSession.listSessionsPublic());
});

// One-terminal page for SQA: https://<host>/<terminal_id> is the control panel locked to that
// terminal (index.html reads the terminal_id from the path)
app.get(/^\/(\d{15})\/?$/, (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── SSE: real-time events to browser ────────────────────────────────────────
const sseClients = new Set();

app.get('/ctrl/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('data: {"type":"connected"}\n\n');

  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

function sseEmit(eventType, data) {
  const payload = `data: ${JSON.stringify({ type: eventType, ...data })}\n\n`;
  for (const client of sseClients) {
    client.write(payload);
  }
}

// Heartbeat: an idle SSE connection can be dropped silently by NAT/proxies on the
// browser side, and the lost events are never replayed. The heartbeat keeps the
// connection busy and lets the page detect a dead connection (see initSSE()).
const SSE_HEARTBEAT_MS = 15000;
setInterval(() => sseEmit('heartbeat', {}), SSE_HEARTBEAT_MS);

// Export so routes can use it
app.locals.sseEmit = sseEmit;

// ─── Server ──────────────────────────────────────────────────────────────────
const server = http.createServer(app);

// WebSocket server shares the same HTTP server (same port)
// autoPong off: ws/handler.js answers pings itself so a test can pause pongs
const wss = new WebSocketServer({ server, autoPong: false });

// Railway's proxy normalizes header names to Title-Case:
//   upgrade: websocket  →  Upgrade: websocket
// The firmware checks with case-sensitive strstr("upgrade: websocket").
// Fix: inject a custom header whose VALUE contains the exact string the
// firmware looks for. Railway preserves header values, only title-cases names.
wss.on('headers', (headers) => {
  headers.push('X-WS-Compat: upgrade: websocket');
});

wsHandler.init(wss);

// ─── Direct TLS listener (test aid) ─────────────────────────────────────────
// nginx answers a broken upstream response with a clean one of its own, so a
// test that must hand the terminal a broken firmware download (wrong or
// missing Content-Length, two responses in one) gives it a URL on a host that
// nginx passes through untouched (stream, by SNI) to this listener. Only /ota/
// is served here. Off unless DIRECT_TLS_PORT is set; DIRECT_TLS_CERT and
// DIRECT_TLS_KEY are PEM paths, read again every 12 h so a renewed
// certificate is picked up without a restart.
const DIRECT_TLS_RELOAD_MS = 12 * 3600 * 1000;
if (process.env.DIRECT_TLS_PORT) {
  const readCert = () => ({
    cert: fs.readFileSync(process.env.DIRECT_TLS_CERT),
    key: fs.readFileSync(process.env.DIRECT_TLS_KEY),
  });
  const direct = https.createServer(readCert(), (req, res) => {
    // the firmware writes the target in absolute form ("GET https://host/path"); nginx
    // turns that into a path, here it is done before routing
    if (/^https?:\/\//i.test(req.url)) {
      try { const u = new URL(req.url); req.url = u.pathname + u.search; } catch (_) { /* left as is: 404 */ }
    }
    if (!req.url.startsWith('/ota/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not served on this host');
    }
    app(req, res);
  });
  setInterval(() => {
    try { direct.setSecureContext(readCert()); }
    catch (e) { console.error(`[DIRECT] certificate reload failed: ${e.message}`); }
  }, DIRECT_TLS_RELOAD_MS).unref();
  const host = process.env.DIRECT_TLS_HOST || '127.0.0.1';
  direct.listen(Number(process.env.DIRECT_TLS_PORT), host, () => {
    console.log(`  Direct TLS : https://${host}:${direct.address().port}/ota/ (no proxy in front)`);
    process.env.DIRECT_TLS_LISTENING = String(direct.address().port);
  });
}

server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════╗
║  Mock Jihan Server  →  http://localhost:${PORT}  ║
╚══════════════════════════════════════════════╝
  HTTPS APIs : /api/v1/terminal/*
  WebSocket  : ws://localhost:${PORT}/<IMEI>
  Control UI : http://localhost:${PORT}
`);
});
