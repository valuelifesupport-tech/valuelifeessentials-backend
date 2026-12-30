/**
 * ValueLife Essentials — Google Merchant Center Routes
 * Mounted before products.routes.cjs so /api/products/google-feed.xml
 * does not collide with /api/products/:slug.
 */

const express = require('express');
const router = express.Router();
const { requireAdminAuth } = require('../middleware/auth.cjs');
const {
  loadMerchantConfig,
  saveMerchantConfig,
  sanitizeConfigForClient,
  probeMerchantConnection,
  registerGcpDeveloper,
  syncSingleProductToMerchant,
  syncCatalogToMerchant,
  buildGoogleShoppingFeedXml
} = require('../utils/gmcSync.cjs');

// Public Google Shopping RSS 2.0 XML Feed (complimentary backup / audit feed)
router.get('/api/products/google-feed.xml', async (req, res) => {
  try {
    const xml = await buildGoogleShoppingFeedXml();
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=1800');
    res.send(xml);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: Get GMC integration status (never returns private_key)
router.get('/api/admin/merchant/status', requireAdminAuth, async (req, res) => {
  try {
    const cfg = await loadMerchantConfig();
    const shouldProbe = String(req.query.probe || '').trim() === '1' || String(req.query.probe || '').toLowerCase() === 'true';
    if (shouldProbe) {
      const probed = await probeMerchantConnection(cfg);
      return res.json(probed);
    }
    res.json(sanitizeConfigForClient(cfg));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: Update GMC config & optionally upload Service Account JSON key
router.post('/api/admin/merchant/config', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body.serviceAccountJson === 'string' && body.serviceAccountJson.trim()) {
      let parsed;
      try {
        parsed = JSON.parse(body.serviceAccountJson);
      } catch {
        return res.status(400).json({ error: 'Invalid Service Account JSON format.' });
      }
      if (!parsed.client_email || !parsed.private_key) {
        return res.status(400).json({ error: 'Service Account JSON must include client_email and private_key.' });
      }
    }

    const updated = await saveMerchantConfig(body);
    res.json({
      success: true,
      config: sanitizeConfigForClient(updated)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: Register GCP Project with Merchant Center Developer Program & test access
router.post('/api/admin/merchant/register', requireAdminAuth, async (req, res) => {
  try {
    const cfg = await loadMerchantConfig();
    const safe = sanitizeConfigForClient(cfg);
    if (!safe.configured) {
      return res.status(400).json({
        success: false,
        issueCode: 'MISSING_CONFIG',
        error: 'Merchant Center credentials are not configured yet.'
      });
    }

    const developerEmail = String(req.body?.developerEmail || cfg.developerEmail || '').trim();
    const probe = await probeMerchantConnection(cfg);
    if (!probe.accountOk) {
      return res.status(400).json({
        success: false,
        probe,
        issueCode: probe.issueCode,
        error: probe.error,
        fixSteps: probe.fixSteps
      });
    }

    const reg = await registerGcpDeveloper(cfg, developerEmail);
    if (!reg.success) {
      return res.status(400).json({
        success: false,
        probe,
        issueCode: reg.issueCode,
        error: reg.error,
        fixSteps: reg.fixSteps
      });
    }

    const freshCfg = await loadMerchantConfig();
    res.json({
      success: true,
      registration: reg.registration,
      probe: {
        ...probe,
        gcpRegistered: true
      },
      config: sanitizeConfigForClient(freshCfg)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Admin: Chunked Catalog Push (supports dryRun=true preview + offset/limit batches)
router.post('/api/admin/merchant/sync-all', requireAdminAuth, async (req, res) => {
  try {
    const offset = Number(req.body?.offset || 0);
    const limit = Number(req.body?.limit || 30);
    const dryRun = Boolean(req.body?.dryRun);
    const result = await syncCatalogToMerchant({ offset, limit, dryRun });
    res.json(result);
  } catch (err) {
    const status = err.status || 500;
    res.status(status).json({ error: err.message });
  }
});

// Admin: On-demand Single Product Push
router.post('/api/admin/merchant/sync-product/:id', requireAdminAuth, async (req, res) => {
  try {
    const productId = Number(req.params.id);
    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: 'Invalid product ID.' });
    }
    const result = await syncSingleProductToMerchant(productId);
    res.json({ success: !result.error, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
