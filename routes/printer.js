const { Router } = require('express');
const { upsertTerminal, logApi } = require('../db');
const fi = require('../fault-injection');

const router = Router();

// POST /api/v1/terminal/printer/report
//
// Printer report upload (EW-7717ACH acting as the vending machine printer).
// The real API is not specified yet: this is the format Edimax assumed, see
// doc/PRINTER_REPORT_HANDOFF.md section 4 on the firmware branch
// feature/printer-report. The terminal sends one report a day, or reports why
// it could not get one; it does not resend after a failure.
//
// Each element of lines is one line the vending machine printed, Base64 of
// the DC byte followed by the data bytes (half-width katakana etc., not UTF-8).

const MAX_KEEP = 30;
const RESULTS = ['success', 'error'];
const ERROR_REASONS = ['vendor_unknown', 'not_supported', 'report_failed'];
const TRIGGERS = ['schedule', 'boot'];

const reports = [];   // newest first
let nextId = 1;

function decodeLine(b64) {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length ? buf : null;
}

// JIS X 0201 to readable text: ASCII as is, half-width katakana to U+FF61..,
// anything else as \xHH
function lineText(buf) {
  const dc = buf[0];
  const data = buf.subarray(1);
  if (dc !== 0x73 && dc !== 0x02) {
    return `[${dc.toString(16).padStart(2, '0').toUpperCase()}] ` +
      [...data].map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
  }
  let s = '';
  for (const b of data) {
    if (b >= 0x20 && b <= 0x7e) s += String.fromCharCode(b);
    else if (b >= 0xa1 && b <= 0xdf) s += String.fromCharCode(0xff61 + (b - 0xa1));
    else if (b === 0x0d || b === 0x0a) continue;
    else s += `\\x${b.toString(16).padStart(2, '0').toUpperCase()}`;
  }
  return s;
}

// Returns a list of problems; empty when the body follows the assumed format
function validate(body) {
  const errs = [];
  if (typeof body.terminal_id !== 'string' || !body.terminal_id) errs.push('terminal_id missing');
  if (!RESULTS.includes(body.result)) errs.push(`result must be one of ${RESULTS.join('/')}`);
  if (body.trigger !== undefined && !TRIGGERS.includes(body.trigger)) errs.push(`trigger must be one of ${TRIGGERS.join('/')}`);
  if (body.maker_code !== undefined && !/^\d{3}$/.test(String(body.maker_code))) errs.push('maker_code must be 3 digits');
  if (body.result === 'error') {
    if (!ERROR_REASONS.includes(body.error_reason)) errs.push(`error_reason must be one of ${ERROR_REASONS.join('/')}`);
    return errs;
  }
  if (body.result !== 'success') return errs;
  if (!Array.isArray(body.lines) || body.lines.length === 0) {
    errs.push('lines must be a non-empty array');
    return errs;
  }
  let total = 0;
  body.lines.forEach((l, i) => {
    const buf = decodeLine(l);
    if (!buf) { if (errs.length < 10) errs.push(`lines[${i}] is not valid Base64`); return; }
    total += buf.length;
  });
  if (body.line_count !== body.lines.length) errs.push(`line_count ${body.line_count} != lines.length ${body.lines.length}`);
  if (body.total_bytes !== total) errs.push(`total_bytes ${body.total_bytes} != decoded ${total}`);
  if (typeof body.complete !== 'boolean') errs.push('complete must be true/false');
  if (typeof body.time_synced !== 'boolean') errs.push('time_synced must be true/false');
  return errs;
}

router.post('/report', (req, res) => {
  const body = req.body || {};
  const imei = body.terminal_id || 'unknown';
  const bytes = req.rawBody ? req.rawBody.length : 0;

  upsertTerminal(imei);

  if (fi.applyFault(res, 'printer', imei)) return;

  const errs = validate(body);
  // the API log keeps a short body: a report is up to about 11 KB
  const logBody = { ...body };
  if (Array.isArray(logBody.lines)) logBody.lines = `[${logBody.lines.length} lines]`;

  if (errs.length) {
    const response = { result: 1, message: 'bad request', errors: errs };
    logApi(imei, 'printer', req.path, logBody, response, 400);
    console.log(`[HTTPS] printer ${imei}  400 ${errs.join('; ')}`);
    return res.status(400).json(response);
  }

  const lines = (body.lines || []).map(decodeLine);
  // The device's fields first, so its body cannot replace the server's own (id, terminal_id, ...)
  const entry = {
    ...logBody,
    id: nextId++,
    received: new Date().toISOString(),
    terminal_id: imei,
    body_bytes: bytes,
    text: lines.map(lineText),
  };
  reports.unshift(entry);
  if (reports.length > MAX_KEEP) reports.length = MAX_KEEP;

  const response = { result: 0, message: 'report accepted' };
  logApi(imei, 'printer', req.path, logBody, response, 200);
  console.log(`[HTTPS] printer ${imei}  ${body.result}${body.result === 'error' ? ' ' + body.error_reason : ` ${lines.length} lines ${bytes} B`}`);
  if (req.app.locals.sseEmit) {
    req.app.locals.sseEmit('printer_report', { id: entry.id, imei, result: body.result });
  }
  fi.sendResponse(res, 'printer', response, imei);
});

// For the control UI: summaries newest first, optionally of one terminal
function listReports(imei, limit) {
  return reports
    .filter(r => !imei || r.terminal_id === imei)
    .slice(0, limit)
    .map(({ text, ...rest }) => rest);
}

function getReport(id) {
  return reports.find(r => r.id === id) || null;
}

module.exports = router;
module.exports.listReports = listReports;
module.exports.getReport = getReport;
