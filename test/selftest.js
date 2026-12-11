// Self-test of the automated test API and of the compatibility rule.
//
//   node test/run-local.js                                   (local, stubbed DB)
//   CTRL_TEST_TOKEN=... node test/selftest.js https://mock-jihan.ddns.net
//
// Requests are written byte for byte like the firmware does
// (gplus_prod_select.c: header order, "Connection: Keep-Alive", and the extra
// CRLF CRLF after the body). Fake terminal ids start with 99 so they cannot
// collide with a real IMEI.
//
// Against the shared server, the check that sets a fault for ALL terminals is
// skipped unless --allow-global-fault is given (it would briefly affect real
// devices). Per-terminal faults are aimed at the fake terminals only.

const net = require('net');
const tls = require('tls');
const WebSocket = require('ws');

const API = '/api/v1/terminal';

function fakeImei() {
  return '99' + String(Math.floor(Math.random() * 1e13)).padStart(13, '0');
}

// One firmware-style request on its own connection.
// GET a path the way the firmware fetches an image: no Authorization, no body.
// absolute: the target in absolute form, as the firmware writes it (gplus_fota.c)
function rawGet(base, path, { timeoutMs = 20000, absolute = false } = {}) {
  const u = new URL(base);
  const secure = u.protocol === 'https:';
  const port = Number(u.port) || (secure ? 443 : 80);
  const target = absolute ? `${u.protocol}//${u.host}${path}` : path;
  const req = `GET ${target} HTTP/1.1\r\nHost: ${u.hostname}\r\nConnection: close\r\n\r\n`;
  return new Promise((resolve) => {
    const chunks = [];
    // the firmware does not check the certificate either
    const sock = secure
      ? tls.connect({ host: u.hostname, port, servername: u.hostname, rejectUnauthorized: false })
      : net.connect({ host: u.hostname, port });
    const timer = setTimeout(() => sock.destroy(), timeoutMs);
    sock.on('data', (d) => chunks.push(d));
    sock.on('close', () => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = raw.match(/^HTTP\/1\.1 (\d{3})/);
      resolve({ status: m ? Number(m[1]) : null, body: raw.slice(raw.indexOf('\r\n\r\n') + 4), raw });
    });
    sock.on('error', () => {});
    sock.write(req);
  });
}

function rawRequest(base, apiPath, bodyObj, { token = 'selftest-token', timeoutMs = 20000 } = {}) {
  const u = new URL(base);
  const secure = u.protocol === 'https:';
  const port = Number(u.port) || (secure ? 443 : 80);
  const body = JSON.stringify(bodyObj);
  const req =
    `POST ${API}/${apiPath} HTTP/1.1\r\n` +
    `Host: ${u.hostname}\r\n` +
    `Authorization: ${token}\r\n` +
    `Content-Language: en-us\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: Keep-Alive\r\n` +
    `\r\n` +
    `${body}\r\n` +
    `\r\n`;
  return new Promise((resolve) => {
    const t0 = Date.now();
    const chunks = [];
    let done = false;
    const sock = secure
      ? tls.connect({ host: u.hostname, port, servername: u.hostname })
      : net.connect({ host: u.hostname, port });
    const finish = (closed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = raw.match(/^HTTP\/1\.1 (\d{3})/);
      const sep = raw.indexOf('\r\n\r\n');
      resolve({
        status: m ? Number(m[1]) : null,
        head: sep >= 0 ? raw.slice(0, sep) : raw,
        body: sep >= 0 ? raw.slice(sep + 4) : '',
        closed,
        elapsed: Date.now() - t0,
      });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once(secure ? 'secureConnect' : 'connect', () => sock.write(req));
    sock.on('data', (d) => {
      chunks.push(d);
      const raw = Buffer.concat(chunks).toString('utf8');
      const sep = raw.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const cl = raw.slice(0, sep).match(/content-length:\s*(\d+)/i);
      if (cl && Buffer.byteLength(raw.slice(sep + 4)) >= Number(cl[1])) finish(false);
    });
    sock.on('end', () => finish(true));
    sock.on('close', () => finish(true));
    sock.on('error', () => finish(true));
  });
}

function parseJson(s) { try { return JSON.parse(s); } catch { return null; } }

async function main({ base, token, allowGlobalFault = false, local = false, direct = null }) {
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  };
  const ctrl = async (method, p, body, withToken = true) => {
    const headers = { 'Content-Type': 'application/json' };
    if (withToken) headers['X-Test-Token'] = token;
    const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let j = null;
    try { j = await r.json(); } catch {}
    return { status: r.status, json: j };
  };
  const owner = `selftest-${process.pid}`;
  const A = fakeImei();   // put under test
  const B = fakeImei();   // never under test
  const pay = (imei, extra = {}) => ({ terminal_id: imei, payment_id: `PID${Date.now()}`, column_number: '1', price: 100, ...extra });

  // Faults on the server before we start, restored at the end
  const faultsBefore = (await ctrl('GET', '/ctrl/fault/detail', null, false)).json || {};

  try {
    // ── 1. compatibility: terminal without a session ─────────────────────
    let r = await rawRequest(base, 'status', { terminal_id: B, reason: 'selftest' });
    check('no session: status answers 200 {}', r.status === 200 && r.body.trim() === '{}', `status=${r.status} body=${r.body.trim()}`);
    const p1 = pay(B);
    r = await rawRequest(base, 'payment/product', p1);
    let j = parseJson(r.body);
    check('no session: product echoes payment_id, press_count -1', r.status === 200 && j && j.payment_id === p1.payment_id && j.press_count === -1, r.body.trim());
    r = await rawRequest(base, 'payment/confirm', pay(B));
    j = parseJson(r.body);
    check('no session: confirm answers 200 balance 0', r.status === 200 && j && j.balance === 0, r.body.trim());

    // ── 1b. printer report (format assumed by Edimax) ────────────────────
    // two lines of a report: 73 + "ｶｲ 120" in JIS X 0201, and the end code 71 FF FE
    const prnLines = [Buffer.from([0x73, 0xb6, 0xb2, 0x20, 0x31, 0x32, 0x30]), Buffer.from([0x71, 0xff, 0xfe])];
    const prn = {
      terminal_id: B, result: 'success', trigger: 'schedule', scheduled_at: '2026-12-11T05:12:34+09:00',
      maker_code: '003', key_code: '7B89', complete: true,
      received_at: '2026-12-11T05:12:40+09:00', time_synced: true,
      line_count: 2, total_bytes: 10, lines: prnLines.map(b => b.toString('base64')),
    };
    r = await rawRequest(base, 'printer/report', prn);
    j = parseJson(r.body);
    check('printer: report accepted', r.status === 200 && j?.result === 0, `status=${r.status} ${r.body.trim()}`);
    const prnList = await ctrl('GET', `/ctrl/printer/reports?imei=${B}`, null, false);
    const prnId = prnList.json?.[0]?.id;
    const prnFull = prnId ? (await ctrl('GET', `/ctrl/printer/reports/${prnId}`, null, false)).json : null;
    check('printer: listed and decoded (half-width katakana, control line in hex)',
      prnFull?.text?.[0] === 'ｶｲ 120' && prnFull?.text?.[1] === '[71] FF FE' && prnList.json[0].text === undefined,
      JSON.stringify(prnFull?.text));
    r = await rawRequest(base, 'printer/report', { ...prn, total_bytes: 11 });
    j = parseJson(r.body);
    check('printer: wrong total_bytes answered 400 with the reason', r.status === 400 && j?.errors?.some(e => e.includes('total_bytes')), r.body.trim());
    r = await rawRequest(base, 'printer/report', { terminal_id: B, result: 'error', error_reason: 'vendor_unknown', trigger: 'boot' });
    check('printer: error report accepted', r.status === 200, `status=${r.status}`);
    await ctrl('POST', '/ctrl/fault', { route: 'printer', mode: '500', imei: B }, false);
    r = await rawRequest(base, 'printer/report', prn);
    await ctrl('POST', '/ctrl/fault', { route: 'printer', mode: null }, false);
    check('printer: per-terminal fault 500', r.status === 500, `status=${r.status}`);

    // ── 2. token ─────────────────────────────────────────────────────────
    let c = await ctrl('GET', '/ctrl/test/sessions', null, false);
    check('test API refuses a call without token', c.status === 401 || c.status === 503, `status=${c.status}`);

    // ── 3. session ownership ─────────────────────────────────────────────
    c = await ctrl('POST', '/ctrl/test/session', { terminal_id: A, owner, ttl_s: 120 });
    check('create session', c.status === 200 && c.json?.session?.terminal_id === A, `status=${c.status}`);
    const deployTime = c.json?.version?.deploy_time;
    check('session reply carries deploy_time', !!deployTime, String(deployTime));
    c = await ctrl('POST', '/ctrl/test/session', { terminal_id: A, owner: owner + '-other' });
    check('second owner refused (409)', c.status === 409, `status=${c.status}`);
    c = await ctrl('GET', '/ctrl/test-sessions', null, false);
    check('Web UI list shows the terminal under test', Array.isArray(c.json) && c.json.some(s => s.terminal_id === A && s.owner === owner));

    // ── 4. status sequence 409 → 200, then fall through to normal ──────────
    c = await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plans: [
      { api: 'payment/confirm', status: 409, body: { error: 'conflict' } },
      { api: 'payment/confirm', status: 200, body: { balance: 787247, payment_id: '{{req.payment_id}}' } },
    ] });
    check('add plans', c.status === 200 && c.json?.added?.length === 2, `status=${c.status} ${JSON.stringify(c.json)}`);
    const pa = pay(A);
    r = await rawRequest(base, 'payment/confirm', pa);
    check('plan 1: confirm 409', r.status === 409, `status=${r.status}`);
    r = await rawRequest(base, 'payment/confirm', pa);
    j = parseJson(r.body);
    check('plan 2: confirm 200 with payment_id from the request', r.status === 200 && j?.balance === 787247 && j?.payment_id === pa.payment_id, r.body.trim());
    r = await rawRequest(base, 'payment/confirm', pa);
    j = parseJson(r.body);
    check('plans used up: normal confirm again', r.status === 200 && j?.balance === 0, r.body.trim());

    // ── 5. delay ─────────────────────────────────────────────────────────
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'status', status: 200, body: {}, delay_ms: 1500 } });
    r = await rawRequest(base, 'status', { terminal_id: A, reason: 'selftest' });
    check('respond after delay_ms 1500', r.status === 200 && r.elapsed >= 1450, `elapsed=${r.elapsed} ms`);
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'payment/product', mode: 'delay', delay_ms: 1200 } });
    const pd = pay(A);
    r = await rawRequest(base, 'payment/product', pd);
    j = parseJson(r.body);
    check('mode delay: normal product reply after 1200 ms', r.status === 200 && j?.payment_id === pd.payment_id && r.elapsed >= 1150, `elapsed=${r.elapsed} ms`);

    // ── 6. times -1, then clear ──────────────────────────────────────────
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'collation/batch', status: 400, body: { error: 'bad' }, times: -1 } });
    const s1 = (await rawRequest(base, 'collation/batch', { terminal_id: A })).status;
    const s2 = (await rawRequest(base, 'collation/batch', { terminal_id: A })).status;
    const s3 = (await rawRequest(base, 'collation/batch', { terminal_id: A })).status;
    check('times -1 keeps answering', s1 === 400 && s2 === 400 && s3 === 400, `${s1},${s2},${s3}`);
    c = await ctrl('DELETE', '/ctrl/test/plan', { terminal_id: A });
    r = await rawRequest(base, 'collation/batch', { terminal_id: A });
    check('clear plans: normal batch again', c.json?.removed === 1 && r.status === 200, `removed=${c.json?.removed} status=${r.status}`);

    // ── 7. match on a body field ─────────────────────────────────────────
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'payment/confirm', status: 500, body: { error: 'x' }, match: { body: { price: 120 } } } });
    const sNo = (await rawRequest(base, 'payment/confirm', pay(A, { price: 100 }))).status;
    const sYes = (await rawRequest(base, 'payment/confirm', pay(A, { price: 120 }))).status;
    check('match body.price: only price 120 gets the plan', sNo === 200 && sYes === 500, `price100=${sNo} price120=${sYes}`);

    // ── 8./9. connection failures ────────────────────────────────────────
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'payment/product', mode: 'close' } });
    r = await rawRequest(base, 'payment/product', pay(A));
    const closeOk = local ? (r.status === null && r.closed) : (r.status === null || r.status >= 500);
    check('mode close: connection dropped without a reply', closeOk,
      `status=${r.status} closed=${r.closed}${!local && r.status ? ' (a proxy in front turned the drop into an HTTP error)' : ''}`);
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'payment/product', mode: 'no_response', hold_ms: 1500 } });
    r = await rawRequest(base, 'payment/product', pay(A), { timeoutMs: 5000 });
    const holdOk = local ? (r.status === null && r.elapsed >= 1450) : (r.status === null || r.status >= 500);
    check('mode no_response: nothing for hold_ms, then dropped', holdOk, `status=${r.status} elapsed=${r.elapsed} ms`);

    // ── 10. journal and mark ─────────────────────────────────────────────
    c = await ctrl('POST', '/ctrl/test/mark', { terminal_id: A, label: 'selftest-mark' });
    const markSeq = c.json?.seq;
    const pj = pay(A, { price: 130 });
    await rawRequest(base, 'payment/confirm', pj);
    c = await ctrl('GET', `/ctrl/test/journal?terminal_id=${A}&since=${markSeq}`);
    const ents = c.json?.entries || [];
    const httpE = ents.find(e => e.kind === 'http' && e.api === 'payment/confirm');
    check('journal since mark has the confirm request', !!httpE && ents.every(e => e.seq > markSeq), `entries=${ents.length}`);
    check('journal keeps the raw body the terminal sent', httpE && httpE.body_raw === JSON.stringify(pj), httpE ? httpE.body_raw : '');
    check('journal records the reply', httpE?.response?.status === 200 && parseJson(httpE.response.body)?.balance === 0, JSON.stringify(httpE?.response));
    check('journal hides the Authorization value', httpE?.headers?.authorization === '***' && httpE?.auth?.present === true && httpE?.auth?.length === 'selftest-token'.length, JSON.stringify(httpE?.auth));
    const notA = (await ctrl('GET', `/ctrl/test/journal?terminal_id=${B}`)).status;
    check('no journal for a terminal without a session', notA === 404, `status=${notA}`);

    // ── 10b. firmware download under test ────────────────────────────────
    c = await ctrl('POST', '/ctrl/test/mark', { terminal_id: A, label: 'selftest-ota' });
    const otaSeq = c.json?.seq;
    r = await rawGet(base, `/ota/t/${A}/EW7712ACL_9.999.bin`);
    check('ota download under test: 404 without a plan', r.status === 404, `status=${r.status}`);
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'ota_download', status: 200, body: 'not-an-image' } });
    r = await rawGet(base, `/ota/t/${A}/EW7712ACL_9.999.bin`);
    c = await ctrl('GET', `/ctrl/test/journal?terminal_id=${A}&since=${otaSeq}`);
    const otaE = (c.json?.entries || []).filter(e => e.kind === 'http' && e.api === 'ota_download');
    check('ota download under test: journaled and answered from the plan',
      r.status === 200 && otaE.length === 2 && otaE[0].path.endsWith('EW7712ACL_9.999.bin'),
      `status=${r.status} journaled=${otaE.length}`);
    r = await rawGet(base, `/ota/t/${B}/x.bin`);
    c = await ctrl('GET', `/ctrl/test/journal?terminal_id=${A}&since=${otaSeq}`);
    check('ota download for a terminal without a session: 404, not journaled',
      r.status === 404 && (c.json?.entries || []).filter(e => e.api === 'ota_download').length === 2, `status=${r.status}`);

    // ── 10c. raw download responses, through the direct TLS listener ─────
    // Behind nginx a broken response is cleaned up, so the byte-exact checks
    // run only against the direct listener (--direct, or the local one).
    if (direct) {
      const rawHead = 'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n'
        + 'Content-Length: {{body_length+10}}\r\n\r\n';
      await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'ota_download', mode: 'raw', raw_head: rawHead, body: 'abcdef' } });
      r = await rawGet(direct, `/ota/t/${A}/EW7712ACL_9.999.bin`, { absolute: true });
      check('direct: raw response sent byte for byte (Content-Length 10 over the body; absolute-form target)',
        r.raw === rawHead.replace('{{body_length+10}}', '16') + 'abcdef', JSON.stringify(r.raw));

      const second = 'HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\n\r\n{}';
      await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: {
        api: 'ota_download', mode: 'raw', body_b64: Buffer.from('xyz').toString('base64'), body_bytes: 2,
        raw_head: 'HTTP/1.1 200 OK\r\nContent-Length: {{body_length}}\r\n\r\n', raw_tail: second } });
      r = await rawGet(direct, `/ota/t/${A}/EW7712ACL_9.999.bin`);
      check('direct: two responses in one, body cut to body_bytes',
        r.raw === 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nxy' + second, JSON.stringify(r.raw));

      c = await ctrl('GET', `/ctrl/test/journal?terminal_id=${A}&since=${otaSeq}`);
      const rawE = (c.json?.entries || []).filter(e => e.api === 'ota_download' && e.raw);
      check('direct: raw responses journaled with bytes sent',
        rawE.length === 2 && rawE[1].raw.bytes_sent === rawE[1].raw.bytes_planned, JSON.stringify(rawE.map(e => e.raw)));

      await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: {
        api: 'ota_download', mode: 'raw', body_zero_bytes: 3000, raw_head: 'HTTP/1.1 200 OK\r\nContent-Length: {{body_length}}\r\n\r\n' } });
      r = await rawGet(direct, `/ota/t/${A}/EW7712ACL_9.999.bin`);
      check('direct: zero-filled body of body_zero_bytes',
        r.raw === 'HTTP/1.1 200 OK\r\nContent-Length: 3000\r\n\r\n' + '\0'.repeat(3000), `length=${r.raw.length}`);

      r = await rawGet(direct, '/ctrl/version');
      check('direct: only /ota/ is served', r.status === 404, `status=${r.status}`);
    } else {
      console.log('SKIP  raw download responses (no direct TLS listener given; use --direct <url>)');
    }

    // ── 11. faults: all-terminal fault skips the terminal under test ───────
    if (allowGlobalFault) {
      await ctrl('POST', '/ctrl/fault', { route: 'confirm', mode: '500' }, false);
      const sa = (await rawRequest(base, 'payment/confirm', pay(A))).status;
      const sb = (await rawRequest(base, 'payment/confirm', pay(B))).status;
      check('fault for all terminals: terminal under test not affected', sa === 200, `A=${sa}`);
      check('fault for all terminals: other terminal gets it', sb === 500, `B=${sb}`);
      await ctrl('POST', '/ctrl/fault', { route: 'confirm', mode: null }, false);
    } else {
      console.log('SKIP  fault for all terminals (would affect real devices; use --allow-global-fault)');
    }
    await ctrl('POST', '/ctrl/fault', { route: 'notify', mode: '500', imei: B }, false);
    const nb = (await rawRequest(base, 'collation/notify', { terminal_id: B })).status;
    const na = (await rawRequest(base, 'collation/notify', { terminal_id: A })).status;
    const det = (await ctrl('GET', '/ctrl/fault/detail', null, false)).json;
    check('per-terminal fault hits only that terminal', nb === 500 && na === 200 && det?.notify?.imei === B, `B=${nb} A=${na}`);
    await ctrl('POST', '/ctrl/fault', { route: 'notify', mode: null }, false);

    // ── 12. WebSocket ────────────────────────────────────────────────────
    const wsBase = base.replace(/^http/, 'ws');
    const ws = new WebSocket(`${wsBase}/?terminal_id=${A}&token=selftest-secret`);
    const inbox = [];
    let pongs = 0;
    let closeCode = null;
    ws.on('message', d => inbox.push(d.toString()));
    ws.on('pong', () => { pongs += 1; });
    ws.on('close', (code) => { closeCode = code; });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    await new Promise(r => setTimeout(r, 300));
    c = await ctrl('POST', '/ctrl/test/ws', { terminal_id: A, action: 'send', payload: { type: 'payment_confirm_request', payment_id: 'PIDWS' } });
    await new Promise(r => setTimeout(r, 500));
    check('ws send reaches the terminal', c.status === 200 && inbox.some(m => m.includes('PIDWS')), `status=${c.status} inbox=${inbox.length}`);
    ws.send(JSON.stringify({ type: 'log', terminal_id: A, messages: 'selftest' }));
    ws.ping('p1');
    await new Promise(r => setTimeout(r, 500));
    check('ping answered with pong', pongs === 1, `pongs=${pongs}`);
    await ctrl('POST', '/ctrl/test/ws', { terminal_id: A, action: 'pong', paused: true });
    ws.ping('p2');
    await new Promise(r => setTimeout(r, 800));
    check('pong paused: ping not answered', pongs === 1, `pongs=${pongs}`);
    await ctrl('POST', '/ctrl/test/ws', { terminal_id: A, action: 'pong', paused: false });
    ws.ping('p3');
    await new Promise(r => setTimeout(r, 500));
    check('pong resumed', pongs === 2, `pongs=${pongs}`);
    c = await ctrl('GET', `/ctrl/test/journal?terminal_id=${A}&since=${markSeq}`);
    const wsE = (c.json?.entries || []);
    const conn = wsE.find(e => e.kind === 'ws_event' && e.event === 'connect');
    check('journal: ws connect with token masked', conn && conn.url.includes('token=***') && !conn.url.includes('selftest-secret'), conn?.url);
    check('journal: ws recv and send', wsE.some(e => e.kind === 'ws' && e.direction === 'recv' && e.data.includes('"log"'))
      && wsE.some(e => e.kind === 'ws' && e.direction === 'send' && e.data.includes('PIDWS')));
    check('journal: pings with pong_sent', wsE.filter(e => e.event === 'ping').map(e => e.pong_sent).join(',') === 'true,false,true',
      wsE.filter(e => e.event === 'ping').map(e => e.pong_sent).join(','));
    await ctrl('POST', '/ctrl/test/ws', { terminal_id: A, action: 'close', code: 1001 });
    await new Promise(r => setTimeout(r, 800));
    check('server close reaches the terminal', closeCode === 1001, `code=${closeCode}`);

    // ── 13. end session: back to normal ──────────────────────────────────
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: A, plan: { api: 'status', status: 500, body: {} } });
    c = await ctrl('DELETE', '/ctrl/test/session', { terminal_id: A });
    r = await rawRequest(base, 'status', { terminal_id: A, reason: 'selftest' });
    check('end session: plans gone, normal status', c.json?.ok === true && r.status === 200, `status=${r.status}`);

    // ── 14. expiry ───────────────────────────────────────────────────────
    const E = fakeImei();
    await ctrl('POST', '/ctrl/test/session', { terminal_id: E, owner, ttl_s: 10 });
    await ctrl('POST', '/ctrl/test/plan', { terminal_id: E, plan: { api: 'status', status: 500, body: {}, times: -1 } });
    const before = (await rawRequest(base, 'status', { terminal_id: E })).status;
    await new Promise(r => setTimeout(r, 10500));
    const after = (await rawRequest(base, 'status', { terminal_id: E })).status;
    check('expired session releases the terminal', before === 500 && after === 200, `before=${before} after=${after}`);
  } finally {
    // restore faults that were set before the test, clean our sessions
    for (const [route, f] of Object.entries(faultsBefore)) {
      await ctrl('POST', '/ctrl/fault', { route, mode: f ? f.mode : null, imei: f ? f.imei : null }, false).catch(() => {});
    }
    await ctrl('DELETE', '/ctrl/test/session', { terminal_id: A }).catch(() => {});
  }

  const failed = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  return failed;
}

module.exports = { run: main };

if (require.main === module) {
  const base = process.argv[2];
  const token = process.env.CTRL_TEST_TOKEN;
  if (!base || !token) {
    console.error('usage: CTRL_TEST_TOKEN=... node test/selftest.js <base_url> [--allow-global-fault] [--direct <url>]');
    process.exit(2);
  }
  const di = process.argv.indexOf('--direct');
  const direct = di > 0 && process.argv[di + 1] ? process.argv[di + 1].replace(/\/+$/, '') : null;
  main({ base: base.replace(/\/+$/, ''), token, allowGlobalFault: process.argv.includes('--allow-global-fault'), direct })
    .then(f => process.exit(f ? 1 : 0))
    .catch(e => { console.error(e); process.exit(2); });
}
