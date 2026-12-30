/**
 * ValueLife Essentials — Google Merchant Center Direct Sync Engine (Merchant API v1)
 * - Uses RS256 OAuth2 Service Account JWT flow (Node built-in crypto, zero extra deps)
 * - Stores non-env credentials safely in MySQL/SQLite `merchant_center_config`
 * - Sanitizes catalog payloads (ASIN vs numeric GTIN, relative /uploads -> HTTPS,
 *   variant grouping via itemGroupId, INR amountMicros, <=150-char titles)
 * - Supports chunked full-catalog sync, single-product real-time hooks, and RSS 2.0 XML fallback
 */

const crypto = require('crypto');
const { createRunner, getTableColumns } = require('./productBulkCsv.cjs');

const DEFAULT_STOREFRONT_URL = 'https://valuelifeessentials.com';
const DEFAULT_ASSET_BASE_URL = 'https://backend.valuelifeessentials.com';
const DEFAULT_CONTENT_LANGUAGE = 'en';
const DEFAULT_FEED_LABEL = 'IN';
const MERCHANT_API_SCOPE = 'https://www.googleapis.com/auth/content';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MERCHANT_API_BASE = 'https://merchantapi.googleapis.com';

let tokenCache = {
  cacheKey: '',
  accessToken: '',
  expiresAt: 0
};

function clearAccessTokenCache() {
  tokenCache = { cacheKey: '', accessToken: '', expiresAt: 0 };
}

function normalizePrivateKey(raw = '') {
  return String(raw || '').replace(/\\n/g, '\n').trim();
}

function sanitizeHttpsBase(rawUrl, fallbackUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return fallbackUrl;
  if (/localhost|127\.0\.0\.1/i.test(clean)) return fallbackUrl;
  if (/^http:\/\//i.test(clean)) return clean.replace(/^http:\/\//i, 'https://');
  if (!/^https:\/\//i.test(clean)) return fallbackUrl;
  return clean;
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlEncodeString(str) {
  return base64UrlEncode(Buffer.from(String(str || ''), 'utf8'));
}

async function ensureMerchantConfigTable(runner) {
  const r = runner || createRunner();
  await r.query(`
    CREATE TABLE IF NOT EXISTS merchant_center_config (
      id INT PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL DEFAULT '',
      data_source_id VARCHAR(64) NOT NULL DEFAULT '',
      project_id VARCHAR(128) NOT NULL DEFAULT '',
      client_email VARCHAR(255) NOT NULL DEFAULT '',
      private_key TEXT,
      developer_email VARCHAR(255) NOT NULL DEFAULT '',
      content_language VARCHAR(16) NOT NULL DEFAULT 'en',
      feed_label VARCHAR(16) NOT NULL DEFAULT 'IN',
      storefront_url VARCHAR(255) NOT NULL DEFAULT 'https://valuelifeessentials.com',
      asset_base_url VARCHAR(255) NOT NULL DEFAULT 'https://backend.valuelifeessentials.com',
      auto_sync_enabled TINYINT NOT NULL DEFAULT 1,
      gcp_registered TINYINT NOT NULL DEFAULT 0,
      last_sync_at VARCHAR(64) DEFAULT NULL,
      last_sync_summary TEXT,
      updated_at VARCHAR(64) DEFAULT NULL
    )
  `).catch(() => {});
  return r;
}

function getEnvDefaults() {
  return {
    accountId: String(process.env.GMC_ACCOUNT_ID || '').trim(),
    dataSourceId: String(process.env.GMC_DATA_SOURCE_ID || '').trim(),
    projectId: String(process.env.GMC_PROJECT_ID || '').trim(),
    clientEmail: String(process.env.GMC_CLIENT_EMAIL || '').trim(),
    privateKey: normalizePrivateKey(process.env.GMC_PRIVATE_KEY || ''),
    developerEmail: String(process.env.GMC_DEVELOPER_EMAIL || process.env.SUPPORT_EMAIL || '').trim(),
    contentLanguage: String(process.env.GMC_CONTENT_LANGUAGE || DEFAULT_CONTENT_LANGUAGE).trim() || DEFAULT_CONTENT_LANGUAGE,
    feedLabel: String(process.env.GMC_FEED_LABEL || DEFAULT_FEED_LABEL).trim().toUpperCase() || DEFAULT_FEED_LABEL,
    storefrontUrl: sanitizeHttpsBase(process.env.GMC_STOREFRONT_URL || process.env.FRONTEND_URL, DEFAULT_STOREFRONT_URL),
    assetBaseUrl: sanitizeHttpsBase(process.env.GMC_ASSET_BASE_URL || process.env.BACKEND_URL, DEFAULT_ASSET_BASE_URL)
  };
}

async function loadMerchantConfig({ runner } = {}) {
  const r = await ensureMerchantConfigTable(runner);
  const envCfg = getEnvDefaults();
  let row = null;
  try {
    const rows = await r.query('SELECT * FROM merchant_center_config WHERE id = 1');
    if (Array.isArray(rows) && rows.length > 0) row = rows[0];
  } catch (e) {
    row = null;
  }

  let parsedSummary = null;
  if (row?.last_sync_summary) {
    try {
      parsedSummary = JSON.parse(row.last_sync_summary);
    } catch {
      parsedSummary = null;
    }
  }

  const pick = (dbVal, envVal) => {
    const cleanDb = String(dbVal ?? '').trim();
    return cleanDb !== '' ? cleanDb : String(envVal ?? '').trim();
  };

  const privateKey = normalizePrivateKey(pick(row?.private_key, envCfg.privateKey));
  const accountId = pick(row?.account_id, envCfg.accountId);
  const dataSourceId = pick(row?.data_source_id, envCfg.dataSourceId);
  const projectId = pick(row?.project_id, envCfg.projectId);
  const clientEmail = pick(row?.client_email, envCfg.clientEmail);
  const developerEmail = pick(row?.developer_email, envCfg.developerEmail) || 'valuelifesupport@gmail.com';
  const contentLanguage = (pick(row?.content_language, envCfg.contentLanguage) || DEFAULT_CONTENT_LANGUAGE).toLowerCase();
  const feedLabel = (pick(row?.feed_label, envCfg.feedLabel) || DEFAULT_FEED_LABEL).toUpperCase();
  const storefrontUrl = sanitizeHttpsBase(pick(row?.storefront_url, envCfg.storefrontUrl), DEFAULT_STOREFRONT_URL);
  const assetBaseUrl = sanitizeHttpsBase(pick(row?.asset_base_url, envCfg.assetBaseUrl), DEFAULT_ASSET_BASE_URL);
  const autoSyncEnabled = row && row.auto_sync_enabled !== undefined ? Boolean(Number(row.auto_sync_enabled)) : true;
  const gcpRegistered = row && row.gcp_registered !== undefined ? Boolean(Number(row.gcp_registered)) : false;

  return {
    accountId,
    dataSourceId,
    projectId,
    clientEmail,
    privateKey,
    developerEmail,
    contentLanguage,
    feedLabel,
    storefrontUrl,
    assetBaseUrl,
    autoSyncEnabled,
    gcpRegistered,
    lastSyncAt: row?.last_sync_at || null,
    lastSyncSummary: parsedSummary,
    updatedAt: row?.updated_at || null
  };
}

function sanitizeConfigForClient(cfg = {}) {
  const configured = Boolean(
    cfg.accountId && cfg.dataSourceId && cfg.clientEmail && cfg.privateKey
  );
  return {
    configured,
    hasPrivateKey: Boolean(cfg.privateKey),
    accountId: cfg.accountId || '',
    dataSourceId: cfg.dataSourceId || '',
    projectId: cfg.projectId || '',
    clientEmail: cfg.clientEmail || '',
    developerEmail: cfg.developerEmail || '',
    contentLanguage: cfg.contentLanguage || DEFAULT_CONTENT_LANGUAGE,
    feedLabel: cfg.feedLabel || DEFAULT_FEED_LABEL,
    storefrontUrl: cfg.storefrontUrl || DEFAULT_STOREFRONT_URL,
    assetBaseUrl: cfg.assetBaseUrl || DEFAULT_ASSET_BASE_URL,
    autoSyncEnabled: Boolean(cfg.autoSyncEnabled),
    gcpRegistered: Boolean(cfg.gcpRegistered),
    lastSyncAt: cfg.lastSyncAt || null,
    lastSyncSummary: cfg.lastSyncSummary || null,
    updatedAt: cfg.updatedAt || null
  };
}

function extractServiceAccountFields(input = {}) {
  let parsed = null;
  if (input.serviceAccountJson) {
    if (typeof input.serviceAccountJson === 'string') {
      parsed = JSON.parse(input.serviceAccountJson);
    } else if (typeof input.serviceAccountJson === 'object') {
      parsed = input.serviceAccountJson;
    }
  }
  return {
    projectId: parsed?.project_id || input.projectId || input.project_id,
    clientEmail: parsed?.client_email || input.clientEmail || input.client_email,
    privateKey: parsed?.private_key || input.privateKey || input.private_key
  };
}

async function saveMerchantConfig(input = {}, { runner } = {}) {
  const r = await ensureMerchantConfigTable(runner);
  const current = await loadMerchantConfig({ runner: r });
  const sa = extractServiceAccountFields(input);

  const next = {
    accountId: String(input.accountId ?? input.account_id ?? current.accountId).trim(),
    dataSourceId: String(input.dataSourceId ?? input.data_source_id ?? current.dataSourceId).trim(),
    projectId: String(sa.projectId ?? current.projectId).trim(),
    clientEmail: String(sa.clientEmail ?? current.clientEmail).trim(),
    privateKey: sa.privateKey !== undefined && String(sa.privateKey).trim() !== ''
      ? normalizePrivateKey(sa.privateKey)
      : current.privateKey,
    developerEmail: String(input.developerEmail ?? input.developer_email ?? current.developerEmail).trim(),
    contentLanguage: (String(input.contentLanguage ?? input.content_language ?? current.contentLanguage).trim() || DEFAULT_CONTENT_LANGUAGE).toLowerCase(),
    feedLabel: (String(input.feedLabel ?? input.feed_label ?? current.feedLabel).trim() || DEFAULT_FEED_LABEL).toUpperCase(),
    storefrontUrl: sanitizeHttpsBase(input.storefrontUrl ?? input.storefront_url ?? current.storefrontUrl, DEFAULT_STOREFRONT_URL),
    assetBaseUrl: sanitizeHttpsBase(input.assetBaseUrl ?? input.asset_base_url ?? current.assetBaseUrl, DEFAULT_ASSET_BASE_URL),
    autoSyncEnabled: input.autoSyncEnabled !== undefined
      ? (input.autoSyncEnabled ? 1 : 0)
      : (input.auto_sync_enabled !== undefined ? (input.auto_sync_enabled ? 1 : 0) : (current.autoSyncEnabled ? 1 : 0)),
    gcpRegistered: input.gcpRegistered !== undefined
      ? (input.gcpRegistered ? 1 : 0)
      : (current.gcpRegistered ? 1 : 0),
    lastSyncAt: input.lastSyncAt !== undefined ? input.lastSyncAt : current.lastSyncAt,
    lastSyncSummary: input.lastSyncSummary !== undefined
      ? (typeof input.lastSyncSummary === 'string' ? input.lastSyncSummary : JSON.stringify(input.lastSyncSummary))
      : (current.lastSyncSummary ? JSON.stringify(current.lastSyncSummary) : null),
    updatedAt: new Date().toISOString()
  };

  const existing = await r.query('SELECT id FROM merchant_center_config WHERE id = 1');
  const params = [
    next.accountId,
    next.dataSourceId,
    next.projectId,
    next.clientEmail,
    next.privateKey,
    next.developerEmail,
    next.contentLanguage,
    next.feedLabel,
    next.storefrontUrl,
    next.assetBaseUrl,
    next.autoSyncEnabled,
    next.gcpRegistered,
    next.lastSyncAt,
    next.lastSyncSummary,
    next.updatedAt
  ];

  if (existing && existing.length > 0) {
    await r.query(
      `UPDATE merchant_center_config SET
        account_id = ?, data_source_id = ?, project_id = ?, client_email = ?,
        private_key = ?, developer_email = ?, content_language = ?, feed_label = ?,
        storefront_url = ?, asset_base_url = ?, auto_sync_enabled = ?, gcp_registered = ?,
        last_sync_at = ?, last_sync_summary = ?, updated_at = ?
      WHERE id = 1`,
      params
    );
  } else {
    await r.query(
      `INSERT INTO merchant_center_config (
        id, account_id, data_source_id, project_id, client_email,
        private_key, developer_email, content_language, feed_label,
        storefront_url, asset_base_url, auto_sync_enabled, gcp_registered,
        last_sync_at, last_sync_summary, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params
    );
  }

  clearAccessTokenCache();
  return loadMerchantConfig({ runner: r });
}

function createSignedJwtAssertion(cfg) {
  if (!cfg.clientEmail || !cfg.privateKey) {
    throw new Error('Google Service Account email and private key are required.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncodeString(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncodeString(JSON.stringify({
    iss: cfg.clientEmail,
    scope: MERCHANT_API_SCOPE,
    aud: OAUTH_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600
  }));
  const signingInput = `${header}.${claimSet}`;
  const signature = crypto
    .createSign('RSA-SHA256')
    .update(signingInput)
    .sign(normalizePrivateKey(cfg.privateKey));
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

async function getMerchantAccessToken(cfg, deps = {}) {
  if (typeof deps.tokenProvider === 'function') {
    return deps.tokenProvider(cfg);
  }
  const fetchFn = deps.fetchImpl || fetch;
  const keyFingerprint = crypto
    .createHash('sha256')
    .update(`${cfg.clientEmail}:${normalizePrivateKey(cfg.privateKey).slice(0, 128)}`)
    .digest('hex')
    .slice(0, 16);

  if (tokenCache.cacheKey === keyFingerprint && tokenCache.accessToken && Date.now() < tokenCache.expiresAt - 120000) {
    return tokenCache.accessToken;
  }

  const assertion = createSignedJwtAssertion(cfg);
  const res = await fetchFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    }).toString()
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Google OAuth token exchange failed (${res.status}): ${data.error_description || data.error || 'Unknown error'}`);
  }

  const expiresInMs = Math.max(300, Number(data.expires_in || 3600)) * 1000;
  tokenCache = {
    cacheKey: keyFingerprint,
    accessToken: data.access_token,
    expiresAt: Date.now() + expiresInMs
  };
  return tokenCache.accessToken;
}

function classifyGoogleError(status, payload, cfg = {}) {
  const errObj = payload?.error || {};
  const details = Array.isArray(errObj.details) ? errObj.details : [];
  const infoReason = details.find(d => d?.reason)?.reason || '';
  const metaReason = details.find(d => d?.metadata?.REASON)?.metadata?.REASON || '';
  const msg = String(errObj.message || payload?.message || `HTTP ${status}`);
  const saEmail = cfg.clientEmail || 'your Google service account email';
  const accountId = cfg.accountId || '<Merchant Center ID>';

  if (metaReason === 'GCP_NOT_REGISTERED' || /not registered with the merchant account/i.test(msg)) {
    return {
      issueCode: 'GCP_NOT_REGISTERED',
      message: msg,
      fixSteps: [
        'Click "Test & Register GCP" in this panel so your Google Cloud Project is linked to Merchant Center.',
        'If you just registered it, wait 1-5 minutes for Google backend propagation and click "Refresh Status".'
      ]
    };
  }

  if (status === 401 || status === 403 || infoReason === 'PERMISSION_DENIED_ACCOUNTS' || metaReason === 'PERMISSION_DENIED_ACCOUNTS' || /doesn'?t have access|does not have access|PERMISSION_DENIED/i.test(msg)) {
    return {
      issueCode: 'PERMISSION_DENIED_ACCOUNTS',
      message: msg,
      fixSteps: [
        `Open Google Merchant Center (Account ${accountId}).`,
        'Go to Settings (gear icon) -> People and access -> Under "People" (NOT Email-only access), click "+ Add person".',
        `Paste service account email: ${saEmail}`,
        'Enable Role "Admin" (plus Standard / Performance) so Status becomes "Verified", and click Save.',
        'Return here and click "Test & Register GCP".'
      ]
    };
  }

  if (status === 404) {
    return {
      issueCode: 'RESOURCE_NOT_FOUND',
      message: msg,
      fixSteps: [
        `Verify Merchant Center Account ID (${accountId}) and Data Source ID (${cfg.dataSourceId || 'N/A'}) match your Merchant Center Data Sources page.`
      ]
    };
  }

  return {
    issueCode: infoReason || errObj.status || `HTTP_${status}`,
    message: msg,
    fixSteps: []
  };
}

async function merchantRequest(method, url, accessToken, body = null, deps = {}) {
  const fetchFn = deps.fetchImpl || fetch;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json'
  };
  const opts = { method, headers };
  if (body !== null && body !== undefined) {
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetchFn(url, opts);
  const rawText = await res.text();
  let data = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = { rawText };
  }
  return { ok: res.ok, status: res.status, data };
}

async function probeMerchantConnection(cfg, deps = {}) {
  const safe = sanitizeConfigForClient(cfg);
  if (!safe.configured) {
    return {
      ...safe,
      authOk: false,
      accountOk: false,
      dataSourceOk: false,
      ready: false,
      issueCode: 'MISSING_CONFIG',
      error: 'Merchant Center ID, Data Source ID, Service Account email, or private key is missing.',
      fixSteps: ['Paste your Service Account JSON key and verify Account ID & Data Source ID below.']
    };
  }

  let token = '';
  try {
    token = await getMerchantAccessToken(cfg, deps);
  } catch (err) {
    return {
      ...safe,
      authOk: false,
      accountOk: false,
      dataSourceOk: false,
      ready: false,
      issueCode: 'OAUTH_ERROR',
      error: err.message,
      fixSteps: ['Verify the Service Account JSON key is valid and unmodified.']
    };
  }

  const accRes = await merchantRequest(
    'GET',
    `${MERCHANT_API_BASE}/accounts/v1/accounts/${encodeURIComponent(cfg.accountId)}`,
    token,
    null,
    deps
  );

  if (!accRes.ok) {
    const diag = classifyGoogleError(accRes.status, accRes.data, cfg);
    return {
      ...safe,
      authOk: true,
      accountOk: false,
      dataSourceOk: false,
      ready: false,
      issueCode: diag.issueCode,
      error: diag.message,
      fixSteps: diag.fixSteps
    };
  }

  const dsRes = await merchantRequest(
    'GET',
    `${MERCHANT_API_BASE}/datasources/v1/accounts/${encodeURIComponent(cfg.accountId)}/dataSources/${encodeURIComponent(cfg.dataSourceId)}`,
    token,
    null,
    deps
  );

  if (!dsRes.ok) {
    const diag = classifyGoogleError(dsRes.status, dsRes.data, cfg);
    return {
      ...safe,
      authOk: true,
      accountOk: true,
      accountName: accRes.data?.accountName || '',
      dataSourceOk: false,
      ready: false,
      issueCode: diag.issueCode,
      error: diag.message,
      fixSteps: diag.fixSteps
    };
  }

  return {
    ...safe,
    authOk: true,
    accountOk: true,
    accountName: accRes.data?.accountName || '',
    dataSourceOk: true,
    dataSource: {
      name: dsRes.data?.name || '',
      displayName: dsRes.data?.displayName || '',
      input: dsRes.data?.input || 'API'
    },
    ready: true,
    issueCode: null,
    error: null,
    fixSteps: []
  };
}

async function registerGcpDeveloper(cfg, developerEmail = '', { runner, deps = {} } = {}) {
  const email = String(developerEmail || cfg.developerEmail || 'valuelifesupport@gmail.com').trim();
  const token = await getMerchantAccessToken(cfg, deps);
  const url = `${MERCHANT_API_BASE}/accounts/v1/accounts/${encodeURIComponent(cfg.accountId)}/developerRegistration:registerGcp`;
  const res = await merchantRequest('POST', url, token, { developerEmail: email }, deps);

  if (!res.ok) {
    const rawMsg = String(res.data?.error?.message || res.data?.message || '');
    if (/already registered/i.test(rawMsg)) {
      await saveMerchantConfig({ developerEmail: email, gcpRegistered: true }, { runner });
      return {
        success: true,
        alreadyRegistered: true,
        registration: { alreadyRegistered: true, message: rawMsg }
      };
    }
    const diag = classifyGoogleError(res.status, res.data, cfg);
    return {
      success: false,
      status: res.status,
      issueCode: diag.issueCode,
      error: diag.message,
      fixSteps: diag.fixSteps
    };
  }

  await saveMerchantConfig({ developerEmail: email, gcpRegistered: true }, { runner });
  return {
    success: true,
    registration: res.data
  };
}

// ---------- Catalog Sanitization & Formatting Helpers ----------

function decodeBasicEntities(str = '') {
  return String(str)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripHtmlToText(html = '', maxLen = 4900) {
  const plain = decodeBasicEntities(
    String(html || '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|li|div|h[1-6])>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();

  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen - 3).trim()}...`;
}

function truncateText(text = '', maxLen = 150) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxLen * 0.65)) {
    return `${sliced.slice(0, lastSpace).trim()}…`;
  }
  return `${clean.slice(0, maxLen - 1).trim()}…`;
}

function resolveAbsoluteUrl(rawUrl, assetBaseUrl = DEFAULT_ASSET_BASE_URL) {
  const val = String(rawUrl || '').trim();
  if (!val || /^data:/i.test(val) || /^javascript:/i.test(val)) return null;

  const base = sanitizeHttpsBase(assetBaseUrl, DEFAULT_ASSET_BASE_URL);
  let resolved = '';

  if (/^https?:\/\//i.test(val)) {
    if (/localhost|127\.0\.0\.1/i.test(val)) {
      const idx = val.indexOf('/uploads/');
      if (idx !== -1) resolved = `${base}${val.slice(idx)}`;
      else return null;
    } else {
      resolved = val.replace(/^http:\/\//i, 'https://');
    }
  } else if (val.startsWith('//')) {
    resolved = `https:${val}`;
  } else if (val.startsWith('/')) {
    resolved = `${base}${val}`;
  } else {
    resolved = `${base}/${val}`;
  }

  return resolved.replace(/ /g, '%20');
}

function normalizeOfferId(rawId = '') {
  const clean = String(rawId || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!clean) return 'VL_ITEM';
  return clean.slice(0, 50);
}

function toAmountMicros(priceValue) {
  const num = Number(priceValue);
  if (!Number.isFinite(num) || num <= 0) return null;
  return String(Math.round(num * 1_000_000));
}

function isValidNumericGtin(rawBarcode) {
  const clean = String(rawBarcode || '').replace(/[\s-]/g, '').trim();
  if (!/^\d{8,14}$/.test(clean)) return null;
  if (/^0+$/.test(clean)) return null;
  return clean;
}

function escapeXml(unsafe) {
  if (unsafe === null || unsafe === undefined) return '';
  return String(unsafe)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function collectProductImages(product, variant, assetBaseUrl) {
  const candidates = [];
  if (variant?.image_url) candidates.push(variant.image_url);
  if (product?.image_url) candidates.push(product.image_url);
  if (product?.thumbnail) candidates.push(product.thumbnail);
  if (Array.isArray(product?.images)) {
    for (const img of product.images) {
      candidates.push(typeof img === 'string' ? img : img?.image_url);
    }
  }
  const seen = new Set();
  const urls = [];
  for (const raw of candidates) {
    const abs = resolveAbsoluteUrl(raw, assetBaseUrl);
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    urls.push(abs);
  }
  return urls;
}

function resolveMerchantPricing(product, variant) {
  const prodBase = Number(product?.price_inr || product?.price || product?.discount_inr || 0);
  const rawSell = variant
    ? Number(variant.price_inr || variant.price || variant.discount_inr || prodBase || 0)
    : prodBase;

  const rawCompare = Number(variant?.compare_price_inr || product?.compare_price_inr || product?.compare_at_price_inr || 0);
  if (!Number.isFinite(rawSell) || rawSell <= 0) return null;

  if (Number.isFinite(rawCompare) && rawCompare > rawSell) {
    return {
      sellingInr: rawSell,
      regularInr: rawCompare,
      price: { amountMicros: toAmountMicros(rawCompare), currencyCode: 'INR' },
      salePrice: { amountMicros: toAmountMicros(rawSell), currencyCode: 'INR' }
    };
  }

  return {
    sellingInr: rawSell,
    regularInr: rawSell,
    price: { amountMicros: toAmountMicros(rawSell), currencyCode: 'INR' },
    salePrice: null
  };
}

function buildSingleProductInput({ product, variant = null, itemGroupId = null, cfg }) {
  const storefrontUrl = sanitizeHttpsBase(cfg.storefrontUrl, DEFAULT_STOREFRONT_URL);
  const assetBaseUrl = sanitizeHttpsBase(cfg.assetBaseUrl, DEFAULT_ASSET_BASE_URL);
  const contentLanguage = (cfg.contentLanguage || DEFAULT_CONTENT_LANGUAGE).toLowerCase();
  const feedLabel = (cfg.feedLabel || DEFAULT_FEED_LABEL).toUpperCase();

  const slug = String(product?.slug || product?.id || '').trim();
  if (!slug) {
    return { error: 'Missing product slug and ID' };
  }

  const pricing = resolveMerchantPricing(product, variant);
  if (!pricing) {
    return { error: `Invalid or zero INR price for product #${product.id}` };
  }

  const images = collectProductImages(product, variant, assetBaseUrl);
  if (images.length === 0) {
    return { error: `No valid image URL for product #${product.id} (${product.title})` };
  }

  const baseTitle = String(product.title || product.name || '').trim();
  const variantLabel = String(variant?.variant_name || variant?.title || '').trim();
  const isGenericVariant = !variantLabel || /^(default|default title|standard pack)$/i.test(variantLabel);
  const titleWithVariant = (!isGenericVariant && !baseTitle.toLowerCase().includes(variantLabel.toLowerCase()))
    ? `${baseTitle} (${variantLabel})`
    : baseTitle;

  const finalTitle = truncateText(
    titleWithVariant.length <= 150 ? titleWithVariant : baseTitle,
    150
  );

  const description = stripHtmlToText(product.description || product.seo_description || '', 4900) || finalTitle;
  const brand = truncateText(String(product.vendor || 'ValueLife Essentials').trim() || 'ValueLife Essentials', 70);

  const rawOfferSource = variant
    ? (variant.sku || `VL-${product.id}-V${variant.id}`)
    : (product.sku || `VL-${product.id}`);
  const offerId = normalizeOfferId(rawOfferSource);

  const stockRaw = variant
    ? (variant.stock ?? variant.stock_quantity ?? product.stock ?? 0)
    : (product.stock ?? product.stock_quantity ?? 0);
  const inStock = Number(stockRaw) > 0;

  const numericGtin = isValidNumericGtin(variant?.barcode || product.barcode);
  const mpn = truncateText(String(variant?.sku || product.sku || offerId).trim(), 70);

  const productAttributes = {
    title: finalTitle,
    description,
    link: `${storefrontUrl}/products/${slug}`,
    imageLink: images[0],
    availability: inStock ? 'IN_STOCK' : 'OUT_OF_STOCK',
    condition: 'NEW',
    brand,
    mpn,
    price: pricing.price
  };

  if (images.length > 1) {
    productAttributes.additionalImageLinks = images.slice(1, 11);
  }
  if (pricing.salePrice) {
    productAttributes.salePrice = pricing.salePrice;
  }
  if (numericGtin) {
    productAttributes.gtins = [numericGtin];
  } else {
    productAttributes.identifierExists = false;
  }
  if (itemGroupId) {
    productAttributes.itemGroupId = normalizeOfferId(itemGroupId);
  }
  if (variantLabel && !isGenericVariant) {
    productAttributes.size = truncateText(variantLabel, 100);
  }

  const productTypePath = [product.category_name, product.product_type]
    .map(s => String(s || '').trim())
    .filter(Boolean)
    .join(' > ');
  if (productTypePath) {
    productAttributes.productTypes = [truncateText(productTypePath, 750)];
  }

  return {
    input: {
      offerId,
      contentLanguage,
      feedLabel,
      productAttributes
    },
    pricing,
    images
  };
}

function buildProductInputsForProduct(product, cfg) {
  const status = String(product?.status || 'Active').trim().toLowerCase();
  if (status && status !== 'active') {
    return { inputs: [], skipped: [{ productId: product?.id, reason: `Skipped non-Active status (${product?.status})` }] };
  }

  const variants = Array.isArray(product?.variants) ? product.variants : [];
  const inputs = [];
  const skipped = [];

  if (variants.length > 0) {
    const groupId = variants.length > 1 ? (product.sku || `VL-GRP-${product.id}`) : null;
    const seenOffers = new Set();
    for (const v of variants) {
      const built = buildSingleProductInput({ product, variant: v, itemGroupId: groupId, cfg });
      if (built.error) {
        skipped.push({ productId: product.id, variantId: v.id, reason: built.error });
        continue;
      }
      if (seenOffers.has(built.input.offerId)) {
        const suffix = `_${v.id}`;
        const prefix = built.input.offerId.slice(0, Math.max(1, 50 - suffix.length));
        built.input.offerId = normalizeOfferId(`${prefix}${suffix}`);
      }
      seenOffers.add(built.input.offerId);
      inputs.push(built.input);
    }
  } else {
    const built = buildSingleProductInput({ product, variant: null, itemGroupId: null, cfg });
    if (built.error) {
      skipped.push({ productId: product.id, reason: built.error });
    } else {
      inputs.push(built.input);
    }
  }

  return { inputs, skipped };
}

function getAllExpectedOfferIdsForProduct(product) {
  const ids = new Set();
  if (product?.sku) ids.add(normalizeOfferId(product.sku));
  if (product?.id) ids.add(normalizeOfferId(`VL-${product.id}`));
  if (Array.isArray(product?.variants)) {
    for (const v of product.variants) {
      if (v?.sku) ids.add(normalizeOfferId(v.sku));
      if (product?.id && v?.id) ids.add(normalizeOfferId(`VL-${product.id}-V${v.id}`));
    }
  }
  return Array.from(ids);
}

// ---------- Database Query Loader ----------

async function fetchEnrichedProductsForGmc({
  runner,
  productIds = null,
  activeOnly = false,
  offset = 0,
  limit = null
} = {}) {
  const r = runner || createRunner();
  const whereClauses = [];
  const params = [];

  if (Array.isArray(productIds) && productIds.length > 0) {
    whereClauses.push(`p.id IN (${productIds.map(() => '?').join(',')})`);
    params.push(...productIds.map(Number));
  }
  if (activeOnly) {
    whereClauses.push("(p.status IS NULL OR LOWER(p.status) = 'active')");
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const countRows = await r.query(`SELECT COUNT(*) AS cnt FROM products p ${whereSql}`, params);
  const totalProducts = Number(countRows?.[0]?.cnt || 0);

  let sql = `
    SELECT p.*, c.name AS category_name
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    ${whereSql}
    ORDER BY p.id ASC
  `;
  const listParams = [...params];
  if (Number.isInteger(limit) && limit > 0) {
    sql += ' LIMIT ? OFFSET ?';
    listParams.push(limit, Math.max(0, Number(offset) || 0));
  }

  const prods = await r.query(sql, listParams) || [];
  if (prods.length === 0) return { totalProducts, products: [] };

  const pids = prods.map(p => p.id);
  const inClause = pids.map(() => '?').join(',');
  const imgCols = await getTableColumns(r, 'product_images');
  const imgOrder = imgCols.has('sort_order')
    ? 'ORDER BY sort_order ASC, id ASC'
    : 'ORDER BY id ASC';

  const [images, variants] = await Promise.all([
    r.query(`SELECT * FROM product_images WHERE product_id IN (${inClause}) ${imgOrder}`, pids).catch(() => []),
    r.query(`SELECT * FROM product_variants WHERE product_id IN (${inClause}) ORDER BY id ASC`, pids).catch(() => [])
  ]);

  const enriched = prods.map(p => ({
    ...p,
    images: (images || []).filter(i => i.product_id === p.id).map(i => i.image_url),
    variants: (variants || []).filter(v => v.product_id === p.id)
  }));

  return { totalProducts, products: enriched };
}

// ---------- Live Merchant API Mutations ----------

async function insertProductInput(cfg, accessToken, productInput, deps = {}) {
  const dsName = `accounts/${cfg.accountId}/dataSources/${cfg.dataSourceId}`;
  const url = `${MERCHANT_API_BASE}/products/v1/accounts/${encodeURIComponent(cfg.accountId)}/productInputs:insert?dataSource=${encodeURIComponent(dsName)}`;
  const res = await merchantRequest('POST', url, accessToken, productInput, deps);
  if (!res.ok) {
    const diag = classifyGoogleError(res.status, res.data, cfg);
    const err = new Error(diag.message);
    err.status = res.status;
    err.issueCode = diag.issueCode;
    throw err;
  }
  return res.data;
}

async function deleteProductInput(cfg, accessToken, offerId, deps = {}) {
  const dsName = `accounts/${cfg.accountId}/dataSources/${cfg.dataSourceId}`;
  const rawName = `${cfg.contentLanguage}~${cfg.feedLabel}~${normalizeOfferId(offerId)}`;
  const url = `${MERCHANT_API_BASE}/products/v1/accounts/${encodeURIComponent(cfg.accountId)}/productInputs/${encodeURIComponent(rawName)}?dataSource=${encodeURIComponent(dsName)}`;
  const res = await merchantRequest('DELETE', url, accessToken, null, deps);
  if (!res.ok && res.status !== 404) {
    const diag = classifyGoogleError(res.status, res.data, cfg);
    const err = new Error(diag.message);
    err.status = res.status;
    err.issueCode = diag.issueCode;
    throw err;
  }
  return { deleted: true, status: res.status };
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = [];
  let idx = 0;
  const count = Math.min(Math.max(1, concurrency), items.length || 1);
  const workers = Array.from({ length: count }, async () => {
    while (idx < items.length) {
      const currentIdx = idx++;
      results[currentIdx] = await workerFn(items[currentIdx], currentIdx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function syncSingleProductToMerchant(productId, { runner, deps = {} } = {}) {
  try {
    const cfg = await loadMerchantConfig({ runner });
    const safe = sanitizeConfigForClient(cfg);
    if (!safe.configured || !cfg.autoSyncEnabled) {
      return { skipped: true, reason: !safe.configured ? 'not_configured' : 'auto_sync_disabled' };
    }

    const { products } = await fetchEnrichedProductsForGmc({ runner, productIds: [productId] });
    if (!products || products.length === 0) {
      return { skipped: true, reason: 'product_not_found' };
    }

    const product = products[0];
    const token = await getMerchantAccessToken(cfg, deps);
    const status = String(product.status || 'Active').trim().toLowerCase();

    if (status && status !== 'active') {
      const offerIds = getAllExpectedOfferIdsForProduct(product);
      for (const offerId of offerIds) {
        await deleteProductInput(cfg, token, offerId, deps).catch(() => {});
      }
      return { synced: 0, deleted: offerIds.length, status: 'removed_non_active' };
    }

    const { inputs, skipped } = buildProductInputsForProduct(product, cfg);
    let inserted = 0;
    const errors = [];

    for (const input of inputs) {
      try {
        await insertProductInput(cfg, token, input, deps);
        inserted++;
      } catch (err) {
        errors.push({ offerId: input.offerId, error: err.message });
      }
    }

    return { synced: inserted, skipped: skipped.length, errors };
  } catch (err) {
    console.warn(`[GMC Sync] Single product #${productId} sync skipped/failed:`, err.message);
    return { synced: 0, error: err.message };
  }
}

async function deleteProductFromMerchant(offerIdsOrProduct, { runner, deps = {} } = {}) {
  try {
    const cfg = await loadMerchantConfig({ runner });
    const safe = sanitizeConfigForClient(cfg);
    if (!safe.configured || !cfg.autoSyncEnabled) {
      return { skipped: true };
    }

    const offerIds = Array.isArray(offerIdsOrProduct)
      ? offerIdsOrProduct
      : getAllExpectedOfferIdsForProduct(offerIdsOrProduct);

    if (offerIds.length === 0) return { deleted: 0 };

    const token = await getMerchantAccessToken(cfg, deps);
    let deleted = 0;
    for (const oid of offerIds) {
      try {
        await deleteProductInput(cfg, token, oid, deps);
        deleted++;
      } catch (e) {
        // Ignore best-effort deletion failure
      }
    }
    return { deleted };
  } catch (err) {
    console.warn('[GMC Sync] Product delete sync warning:', err.message);
    return { deleted: 0, error: err.message };
  }
}

async function syncCatalogToMerchant({
  offset = 0,
  limit = 30,
  dryRun = false,
  concurrency = 6,
  runner,
  deps = {}
} = {}) {
  const r = await ensureMerchantConfigTable(runner);
  const cfg = await loadMerchantConfig({ runner: r });
  const safe = sanitizeConfigForClient(cfg);

  if (!dryRun && !safe.configured) {
    const err = new Error('Google Merchant Center credentials are incomplete.');
    err.status = 400;
    throw err;
  }

  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));

  const { totalProducts, products } = await fetchEnrichedProductsForGmc({
    runner: r,
    activeOnly: true,
    offset: safeOffset,
    limit: safeLimit
  });

  const allInputs = [];
  const skippedItems = [];
  for (const prod of products) {
    const { inputs, skipped } = buildProductInputsForProduct(prod, cfg);
    allInputs.push(...inputs);
    skippedItems.push(...skipped);
  }

  let syncedItems = 0;
  let failedItems = 0;
  const errors = [];
  let token = '';

  if (!dryRun && allInputs.length > 0) {
    token = await getMerchantAccessToken(cfg, deps);
    await runWithConcurrency(allInputs, concurrency, async (input) => {
      try {
        await insertProductInput(cfg, token, input, deps);
        syncedItems++;
      } catch (err) {
        failedItems++;
        if (errors.length < 25) {
          errors.push({
            offerId: input.offerId,
            title: input.productAttributes?.title || '',
            issueCode: err.issueCode || 'INSERT_FAILED',
            message: err.message
          });
        }
      }
    });
  } else if (dryRun) {
    syncedItems = allInputs.length;
  }

  const nextOffset = safeOffset + products.length;
  const done = nextOffset >= totalProducts || products.length === 0;

  if (!dryRun && (syncedItems > 0 || done)) {
    const summaryObj = {
      lastChunkProducts: products.length,
      totalActiveProducts: totalProducts,
      syncedItems,
      failedItems,
      skippedItems: skippedItems.length,
      done
    };
    await r.query(
      'UPDATE merchant_center_config SET last_sync_at = ?, last_sync_summary = ?, updated_at = ? WHERE id = 1',
      [new Date().toISOString(), JSON.stringify(summaryObj), new Date().toISOString()]
    ).catch(() => {});
  }

  return {
    dryRun,
    offset: safeOffset,
    limit: safeLimit,
    processedProducts: products.length,
    totalProducts,
    nextOffset,
    done,
    totalPreparedItems: allInputs.length,
    syncedItems,
    failedItems,
    skippedCount: skippedItems.length,
    skippedSample: skippedItems.slice(0, 15),
    errors,
    sampleInputs: dryRun ? allInputs.slice(0, 5) : undefined
  };
}

async function buildGoogleShoppingFeedXml({ runner, storefrontUrl, assetBaseUrl } = {}) {
  const cfg = await loadMerchantConfig({ runner });
  const effectiveCfg = {
    ...cfg,
    storefrontUrl: sanitizeHttpsBase(storefrontUrl || cfg.storefrontUrl, DEFAULT_STOREFRONT_URL),
    assetBaseUrl: sanitizeHttpsBase(assetBaseUrl || cfg.assetBaseUrl, DEFAULT_ASSET_BASE_URL)
  };

  const { products } = await fetchEnrichedProductsForGmc({ runner, activeOnly: true });
  const itemsXml = [];

  for (const prod of products) {
    const { inputs } = buildProductInputsForProduct(prod, effectiveCfg);
    for (const input of inputs) {
      const a = input.productAttributes;
      const regularInr = (Number(a.price.amountMicros) / 1_000_000).toFixed(2);
      const saleInr = a.salePrice ? (Number(a.salePrice.amountMicros) / 1_000_000).toFixed(2) : null;
      const gAvailability = a.availability === 'OUT_OF_STOCK' ? 'out of stock' : 'in stock';

      const parts = [
        '    <item>',
        `      <g:id>${escapeXml(input.offerId)}</g:id>`,
        `      <title>${escapeXml(a.title)}</title>`,
        `      <description>${escapeXml(a.description)}</description>`,
        `      <link>${escapeXml(a.link)}</link>`,
        `      <g:image_link>${escapeXml(a.imageLink)}</g:image_link>`,
        ...(a.additionalImageLinks || []).map(u => `      <g:additional_image_link>${escapeXml(u)}</g:additional_image_link>`),
        `      <g:availability>${gAvailability}</g:availability>`,
        `      <g:condition>new</g:condition>`,
        `      <g:price>${regularInr} INR</g:price>`,
        ...(saleInr ? [`      <g:sale_price>${saleInr} INR</g:sale_price>`] : []),
        `      <g:brand>${escapeXml(a.brand)}</g:brand>`,
        `      <g:mpn>${escapeXml(a.mpn)}</g:mpn>`,
        ...(a.gtins?.length
          ? [`      <g:gtin>${escapeXml(a.gtins[0])}</g:gtin>`]
          : ['      <g:identifier_exists>no</g:identifier_exists>']),
        ...(a.itemGroupId ? [`      <g:item_group_id>${escapeXml(a.itemGroupId)}</g:item_group_id>`] : []),
        ...(a.size ? [`      <g:size>${escapeXml(a.size)}</g:size>`] : []),
        ...(a.productTypes?.length ? [`      <g:product_type>${escapeXml(a.productTypes[0])}</g:product_type>`] : []),
        '    </item>'
      ];
      itemsXml.push(parts.join('\n'));
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">',
    '  <channel>',
    '    <title>ValueLife Essentials — Product Catalog Feed</title>',
    `    <link>${escapeXml(effectiveCfg.storefrontUrl)}</link>`,
    '    <description>Pure organic herbal powders, wellness foods, and natural essentials from ValueLife Essentials.</description>',
    ...itemsXml,
    '  </channel>',
    '</rss>',
    ''
  ].join('\n');
}

function triggerBackgroundProductSync(productId) {
  if (!productId) return;
  setImmediate(() => {
    syncSingleProductToMerchant(Number(productId)).catch(() => {});
  });
}

function triggerBackgroundProductDelete(offerIdsOrProduct) {
  if (!offerIdsOrProduct) return;
  setImmediate(() => {
    deleteProductFromMerchant(offerIdsOrProduct).catch(() => {});
  });
}

function triggerBackgroundBulkSync(productIds = []) {
  const uniqueIds = Array.from(new Set((productIds || []).map(Number).filter(id => Number.isInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return;
  setImmediate(async () => {
    for (const pid of uniqueIds) {
      await syncSingleProductToMerchant(pid).catch(() => {});
    }
  });
}

module.exports = {
  MERCHANT_API_BASE,
  clearAccessTokenCache,
  ensureMerchantConfigTable,
  loadMerchantConfig,
  saveMerchantConfig,
  sanitizeConfigForClient,
  getMerchantAccessToken,
  classifyGoogleError,
  probeMerchantConnection,
  registerGcpDeveloper,
  stripHtmlToText,
  truncateText,
  resolveAbsoluteUrl,
  normalizeOfferId,
  toAmountMicros,
  isValidNumericGtin,
  buildSingleProductInput,
  buildProductInputsForProduct,
  getAllExpectedOfferIdsForProduct,
  fetchEnrichedProductsForGmc,
  insertProductInput,
  deleteProductInput,
  syncSingleProductToMerchant,
  deleteProductFromMerchant,
  syncCatalogToMerchant,
  buildGoogleShoppingFeedXml,
  triggerBackgroundProductSync,
  triggerBackgroundProductDelete,
  triggerBackgroundBulkSync
};
