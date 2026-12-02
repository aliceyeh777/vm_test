// Run the server in this process with a stubbed database, then run the
// self-test against it.
//   node test/run-local.js
//   node test/run-local.js --serve     only serve; prints "LISTENING <port> <token> <direct TLS port>"
//                                      (used by the EW-7712 tool's offline tests)
// Uses a random free port and a throw-away test token.

const Module = require('module');
const path = require('path');
const os = require('os');
const net = require('net');
const fs = require('fs');
const { execFileSync } = require('child_process');

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'better-sqlite3') return require('./fake-sqlite');
  return origLoad.call(this, request, parent, isMain);
};

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

(async () => {
  const port = await freePort();
  process.env.PORT = String(port);
  process.env.CTRL_TEST_TOKEN = 'local-selftest-token';
  process.env.DB_PATH = path.join(os.tmpdir(), `mock-jihan-selftest-${process.pid}`, 'mock.db');
  // direct TLS listener with a throw-away self-signed certificate (skipped without openssl)
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-jihan-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-keyout', path.join(certDir, 'key.pem'), '-out', path.join(certDir, 'cert.pem')], { stdio: 'ignore' });
    process.env.DIRECT_TLS_PORT = '0';
    process.env.DIRECT_TLS_CERT = path.join(certDir, 'cert.pem');
    process.env.DIRECT_TLS_KEY = path.join(certDir, 'key.pem');
  } catch (_) { /* no openssl: the direct checks are skipped */ }
  require('../server');
  await new Promise(r => setTimeout(r, 300));
  if (process.argv.includes('--serve')) {
    // the direct TLS listener's port last; "-" when openssl was missing
    console.log(`LISTENING ${port} ${process.env.CTRL_TEST_TOKEN} ${process.env.DIRECT_TLS_LISTENING || '-'}`);
    return;
  }
  const { run } = require('./selftest');
  const failed = await run({
    base: `http://127.0.0.1:${port}`,
    token: process.env.CTRL_TEST_TOKEN,
    allowGlobalFault: true,
    local: true,
    direct: process.env.DIRECT_TLS_LISTENING ? `https://127.0.0.1:${process.env.DIRECT_TLS_LISTENING}` : null,
  });
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
