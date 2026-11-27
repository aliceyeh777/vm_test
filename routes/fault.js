const { Router } = require('express');
const fi = require('../fault-injection');

const router = Router();

// GET /ctrl/fault — current fault mode for all routes: { route: mode }
router.get('/', (_req, res) => {
  res.json(fi.getFaults());
});

// GET /ctrl/fault/detail — { route: { mode, imei } | null } (imei null = all terminals)
router.get('/detail', (_req, res) => {
  res.json(fi.getFaultDetail());
});

// POST /ctrl/fault — set or clear a fault
// body: { route: 'notify', mode: '500' | 'timeout' | 'bad_json' | 'close' | null, imei?: '<terminal_id>' }
// Without imei the fault applies to all terminals (except those under an automated test).
router.post('/', (req, res) => {
  const { route, mode, imei } = req.body || {};
  if (!route) return res.status(400).json({ error: 'route required' });
  const ok = fi.setFault(route, mode || null, imei || null);
  if (!ok) return res.status(400).json({ error: `unknown route: ${route}` });
  console.log(`[FAULT] set ${route} → ${mode || 'normal'}  target=${imei || 'all'}`);
  res.json({ ok: true, faults: fi.getFaults(), detail: fi.getFaultDetail() });
});

module.exports = router;
