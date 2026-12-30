/**
 * ValueLife Essentials — Bulk CSV Validation & Transactional Import Engine
 * Handles Dry-Run Diff Previews, A-to-Z Product/Variant/Image/Collection sync,
 * and schema-aware variant upsert across MySQL & SQLite.
 */

const { db, executeMySQL, getMySQLPool } = require('../config/database.cjs');
const { generateUniqueSku } = require('./sku.cjs');
const { splitGalleryUrls } = require('./productCsv.cjs');

const columnCache = {
  mysql: new Map(),
  sqlite: new Map()
};

function generateSlug(text = '') {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+|-+$/g, '') || 'product';
}

function isScientificSku(val) {
  return /^\d+(?:\.\d+)?e\+\d+$/i.test(String(val || '').trim());
}

function parseOptionalNumber(raw, { allowZero = true, min = 0, max = Infinity, field = 'value' } = {}) {
  const str = String(raw ?? '').trim();
  if (str === '') return { empty: true, value: null };
  const num = Number(str);
  if (!Number.isFinite(num)) return { error: `Invalid numeric ${field}: "${str}"` };
  if (num < min || (!allowZero && num === 0) || num > max) {
    return { error: `Out-of-range ${field}: ${num}` };
  }
  return { empty: false, value: num };
}

async function getTableColumns(runner, tableName) {
  const store = runner.isMySQL ? columnCache.mysql : columnCache.sqlite;
  if (store.has(tableName)) return store.get(tableName);

  const cols = new Set();
  try {
    if (runner.isMySQL) {
      const rows = await runner.query(`SHOW COLUMNS FROM ${tableName}`);
      for (const r of (rows || [])) cols.add(String(r.Field).toLowerCase());
    } else {
      const rows = await runner.query(`PRAGMA table_info(${tableName})`);
      for (const r of (rows || [])) cols.add(String(r.name).toLowerCase());
    }
  } catch (e) {
    // fallback empty set handled safely by callers
  }
  if (cols.size > 0) store.set(tableName, cols);
  return cols;
}

function createRunner(mysqlConn = null) {
  if (mysqlConn) {
    return {
      isMySQL: true,
      async query(sql, params = []) {
        const sanitized = params.map(p => (p === undefined ? null : p));
        const [rows] = await mysqlConn.query(sql, sanitized);
        return rows;
      }
    };
  }
  const pool = getMySQLPool();
  if (pool) {
    return {
      isMySQL: true,
      async query(sql, params = []) {
        const rows = await executeMySQL(sql, params);
        return rows || [];
      }
    };
  }
  return {
    isMySQL: false,
    async query(sql, params = []) {
      const cleanSql = sql.trim();
      const sanitized = params.map(p => (p === undefined ? null : p));
      if (/^(SELECT|SHOW|PRAGMA)/i.test(cleanSql)) {
        return db.prepare(cleanSql).all(...sanitized);
      }
      if (/INSERT IGNORE/i.test(cleanSql)) {
        const res = db.prepare(cleanSql.replace(/INSERT IGNORE/i, 'INSERT OR IGNORE')).run(...sanitized);
        return { insertId: Number(res.lastInsertRowid), affectedRows: res.changes };
      }
      const res = db.prepare(cleanSql).run(...sanitized);
      return { insertId: Number(res.lastInsertRowid), affectedRows: res.changes };
    }
  };
}

/**
 * Shared schema-aware variant replace/sync helper usable by single-product PUT & bulk import.
 */
async function syncProductVariantsList(runner, productId, variants = [], basePriceInr = 0, { mode = 'upsert', fallbackImage = null } = {}) {
  const varCols = await getTableColumns(runner, 'product_variants');
  const existingVars = await runner.query('SELECT * FROM product_variants WHERE product_id = ? ORDER BY id ASC', [productId]);
  const existingById = new Map((existingVars || []).map(v => [Number(v.id), v]));
  const existingBySku = new Map((existingVars || []).filter(v => v.sku).map(v => [String(v.sku).trim().toUpperCase(), v]));

  if (mode === 'replace') {
    await runner.query('DELETE FROM product_variants WHERE product_id = ?', [productId]);
    existingById.clear();
    existingBySku.clear();
  }

  let created = 0;
  let updated = 0;
  let deleted = 0;
  const keptIds = new Set();

  for (const v of variants) {
    const vName = String(v.variant_name || v.title || v.name || 'Standard Pack').trim();
    let vPriceInr = v.price_inr !== '' && v.price_inr !== undefined && v.price_inr !== null ? Number(v.price_inr) : NaN;
    let existing = null;

    if (v.id && existingById.has(Number(v.id))) {
      existing = existingById.get(Number(v.id));
    } else if (v.sku && existingBySku.has(String(v.sku).trim().toUpperCase())) {
      existing = existingBySku.get(String(v.sku).trim().toUpperCase());
    }

    if (Number.isNaN(vPriceInr)) {
      vPriceInr = existing ? Number(existing.price_inr || basePriceInr || 0) : Number(basePriceInr || 0);
    }

    const vPriceUsd = (v.price_usd !== '' && v.price_usd !== undefined && v.price_usd !== null)
      ? Number(v.price_usd)
      : (existing && existing.price_usd != null && Number(v.price_inr || 0) === Number(existing.price_inr || 0)
        ? Number(existing.price_usd)
        : Number((vPriceInr / 83).toFixed(2)));

    const vDiscInr = (v.discount_inr !== '' && v.discount_inr !== undefined && v.discount_inr !== null)
      ? Number(v.discount_inr)
      : ((existing && existing.discount_inr != null && Number(existing.discount_inr) !== Number(existing.price_inr) && vPriceInr === Number(existing.price_inr))
        ? Number(existing.discount_inr)
        : vPriceInr);

    const vDiscUsd = (v.discount_usd !== '' && v.discount_usd !== undefined && v.discount_usd !== null)
      ? Number(v.discount_usd)
      : ((existing && existing.discount_usd != null && Number(existing.discount_usd) !== Number(existing.price_usd) && vPriceUsd === Number(existing.price_usd))
        ? Number(existing.discount_usd)
        : vPriceUsd);

    const vCompInr = (v.compare_price_inr !== '' && v.compare_price_inr !== undefined && v.compare_price_inr !== null)
      ? Number(v.compare_price_inr)
      : (existing ? existing.compare_price_inr : null);

    const vCompUsd = (v.compare_price_usd !== '' && v.compare_price_usd !== undefined && v.compare_price_usd !== null)
      ? Number(v.compare_price_usd)
      : (vCompInr ? Number((vCompInr / 83).toFixed(2)) : (existing ? existing.compare_price_usd : null));

    const vStock = (v.stock !== '' && v.stock !== undefined && v.stock !== null)
      ? Math.max(0, Number(v.stock))
      : (existing ? Number(existing.stock ?? 50) : 50);

    const vImg = (v.image_url !== undefined && v.image_url !== '')
      ? v.image_url
      : (existing ? existing.image_url : fallbackImage);

    const vSku = (v.sku && String(v.sku).trim())
      ? String(v.sku).trim().toUpperCase()
      : (existing?.sku || await generateUniqueSku('VL-VAR'));

    const record = {
      product_id: productId,
      title: v.title || vName,
      variant_name: vName,
      sku: vSku,
      price_inr: vPriceInr,
      price_usd: vPriceUsd,
      discount_inr: vDiscInr,
      discount_usd: vDiscUsd,
      compare_price_inr: vCompInr,
      compare_price_usd: vCompUsd,
      stock: vStock,
      image_url: vImg
    };

    const allowedCols = Object.keys(record).filter(k => k !== 'product_id' && (varCols.size === 0 || varCols.has(k)));

    if (existing) {
      const setSql = allowedCols.map(c => `${c} = ?`).join(', ');
      await runner.query(
        `UPDATE product_variants SET ${setSql} WHERE id = ? AND product_id = ?`,
        [...allowedCols.map(c => record[c]), existing.id, productId]
      );
      keptIds.add(Number(existing.id));
      updated++;
    } else {
      const insertCols = ['product_id', ...allowedCols];
      const placeholders = insertCols.map(() => '?').join(', ');
      const res = await runner.query(
        `INSERT INTO product_variants (${insertCols.join(', ')}) VALUES (${placeholders})`,
        insertCols.map(c => record[c])
      );
      if (res?.insertId) keptIds.add(Number(res.insertId));
      created++;
    }
  }

  if (mode === 'mirror' && existingVars.length > 0 && variants.length > 0) {
    for (const oldVar of existingVars) {
      if (!keptIds.has(Number(oldVar.id))) {
        await runner.query('DELETE FROM product_variants WHERE id = ? AND product_id = ?', [oldVar.id, productId]);
        deleted++;
      }
    }
  }

  return { created, updated, deleted };
}

async function resolveUniqueProductSlugWithRunner(runner, baseSlug, excludeId = null) {
  const cleanBase = generateSlug(baseSlug || 'product');
  let candidate = cleanBase;
  let counter = 1;
  while (true) {
    const rows = excludeId != null
      ? await runner.query('SELECT id FROM products WHERE slug = ? AND id != ? LIMIT 1', [candidate, excludeId])
      : await runner.query('SELECT id FROM products WHERE slug = ? LIMIT 1', [candidate]);
    if (!rows || rows.length === 0) break;
    candidate = `${cleanBase}-${counter++}`;
  }
  return candidate;
}

async function loadReferenceLookups(runner) {
  const [categories, subcategories, collections, existingProducts, existingVariants] = await Promise.all([
    runner.query('SELECT id, name, slug FROM categories'),
    runner.query('SELECT id, category_id, name, slug FROM subcategories'),
    runner.query('SELECT id, name, slug FROM collections'),
    runner.query('SELECT id, sku, slug, title, status, price_inr, price_usd, discount_inr, discount_usd, compare_price_inr, compare_price_usd, stock, weight, gst_percent, gst_rate, hs_code, category_id, subcategory_id, image_url, thumbnail FROM products'),
    runner.query('SELECT id, product_id, sku, variant_name, price_inr, stock FROM product_variants')
  ]);

  const catById = new Map((categories || []).map(c => [Number(c.id), c]));
  const catByName = new Map((categories || []).map(c => [String(c.name || '').trim().toLowerCase(), c]));
  const subcatById = new Map((subcategories || []).map(sc => [Number(sc.id), sc]));
  const subcatByKey = new Map();
  for (const sc of (subcategories || [])) {
    const nm = String(sc.name || '').trim().toLowerCase();
    subcatByKey.set(`${Number(sc.category_id)}:${nm}`, sc);
    if (!subcatByKey.has(`ANY:${nm}`)) subcatByKey.set(`ANY:${nm}`, sc);
  }
  const colById = new Map((collections || []).map(col => [Number(col.id), col]));
  const colByName = new Map((collections || []).map(col => [String(col.name || '').trim().toLowerCase(), col]));

  const prodById = new Map((existingProducts || []).map(p => [Number(p.id), p]));
  const prodBySku = new Map((existingProducts || []).filter(p => p.sku).map(p => [String(p.sku).trim().toUpperCase(), p]));
  const prodBySlug = new Map((existingProducts || []).filter(p => p.slug).map(p => [String(p.slug).trim().toLowerCase(), p]));

  const varById = new Map((existingVariants || []).map(v => [Number(v.id), v]));
  const varSkuOwner = new Map((existingVariants || []).filter(v => v.sku).map(v => [String(v.sku).trim().toUpperCase(), Number(v.product_id)]));

  return {
    catById, catByName, subcatById, subcatByKey, colById, colByName,
    prodById, prodBySku, prodBySlug, varById, varSkuOwner
  };
}

function collectSampleDiff(existing, updates) {
  if (!existing) return [];
  const trackKeys = ['title', 'slug', 'status', 'price_inr', 'compare_price_inr', 'stock', 'gst_percent', 'hs_code', 'weight'];
  const diffs = [];
  for (const k of trackKeys) {
    if (!(k in updates) || updates[k] === undefined) continue;
    const oldVal = existing[k] ?? '';
    const newVal = updates[k] ?? '';
    if (String(oldVal) !== String(newVal)) {
      diffs.push({ field: k, from: oldVal, to: newVal });
    }
  }
  return diffs;
}

async function processProductBulkImport({
  groups = [],
  dryRun = true,
  replaceMissingVariants = false,
  clearBlankImages = false,
  clearBlankCollections = false
} = {}) {
  const pool = (!dryRun && getMySQLPool()) ? getMySQLPool() : null;
  const mysqlConn = pool ? await pool.getConnection() : null;
  const runner = createRunner(mysqlConn);

  const syncedProductIds = [];
  const summary = {
    dryRun: Boolean(dryRun),
    totalGroups: groups.length,
    productsToCreate: 0,
    productsToUpdate: 0,
    variantsToCreate: 0,
    variantsToUpdate: 0,
    variantsDeleted: 0,
    imagesSynced: 0,
    collectionsSynced: 0,
    skippedCount: 0,
    errorCount: 0,
    warningCount: 0,
    errors: [],
    warnings: [],
    previews: []
  };

  try {
    if (mysqlConn) {
      await mysqlConn.beginTransaction();
    }

    const lookups = await loadReferenceLookups(runner);
    const prodCols = await getTableColumns(runner, 'products');
    const imgCols = await getTableColumns(runner, 'product_images');

    for (let idx = 0; idx < groups.length; idx++) {
      const group = groups[idx] || {};
      const rowNum = group.rowNumber || idx + 2;
      const hasProductRow = Boolean(group.hasProductRow && group.product);
      const pInput = group.product || {};
      const variantsInput = Array.isArray(group.variants) ? group.variants : [];
      const fields = new Set(group.providedFields || []);

      // 1. Identify target product
      const rawId = pInput.id || variantsInput[0]?.product_id || null;
      const rawSku = String(pInput.sku || variantsInput[0]?.product_sku || '').trim();
      const rawSlug = String(pInput.slug || '').trim();

      if (rawSku && isScientificSku(rawSku)) {
        summary.errorCount++;
        summary.errors.push({
          rowNumber: rowNum,
          sku: rawSku,
          title: pInput.title || '',
          message: `SKU "${rawSku}" looks corrupted by Excel scientific notation (E+). Format SKU column as Text or remove SKU column and match by product_id.`
        });
        continue;
      }

      let existingProd = null;
      if (rawId) {
        const pidNum = Number(rawId);
        if (!Number.isInteger(pidNum) || pidNum <= 0 || !lookups.prodById.has(pidNum)) {
          summary.errorCount++;
          summary.errors.push({
            rowNumber: rowNum,
            sku: rawSku,
            title: pInput.title || '',
            message: `Product ID "${rawId}" does not exist in database.`
          });
          continue;
        }
        existingProd = lookups.prodById.get(pidNum);
      } else if (rawSku && lookups.prodBySku.has(rawSku.toUpperCase())) {
        existingProd = lookups.prodBySku.get(rawSku.toUpperCase());
      } else if (rawSlug && lookups.prodBySlug.has(rawSlug.toLowerCase())) {
        existingProd = lookups.prodBySlug.get(rawSlug.toLowerCase());
      }

      // Check SKU conflict if changing SKU on update or creating
      if (rawSku) {
        const owner = lookups.prodBySku.get(rawSku.toUpperCase());
        if (owner && (!existingProd || Number(owner.id) !== Number(existingProd.id))) {
          summary.errorCount++;
          summary.errors.push({
            rowNumber: rowNum,
            sku: rawSku,
            title: pInput.title || '',
            message: `Duplicate Product SKU "${rawSku}" already belongs to Product #${owner.id} (${owner.title}).`
          });
          continue;
        }
      }

      // 2. Validate variants before writing
      let rowError = null;
      for (const v of variantsInput) {
        if (v.sku && isScientificSku(v.sku)) {
          rowError = `Row ${v.rowNumber || rowNum}: Variant SKU "${v.sku}" is in Excel scientific notation (E+).`;
          break;
        }
        if (v.id && existingProd && lookups.varById.has(Number(v.id))) {
          const vOwner = lookups.varById.get(Number(v.id));
          if (Number(vOwner.product_id) !== Number(existingProd.id)) {
            rowError = `Row ${v.rowNumber || rowNum}: Variant ID #${v.id} belongs to Product #${vOwner.product_id}, not Product #${existingProd.id}.`;
            break;
          }
        }
        if (v.sku) {
          const skuOwnerProdId = lookups.varSkuOwner.get(v.sku.toUpperCase());
          if (skuOwnerProdId && (!existingProd || skuOwnerProdId !== Number(existingProd.id))) {
            rowError = `Row ${v.rowNumber || rowNum}: Variant SKU "${v.sku}" already belongs to Product #${skuOwnerProdId}.`;
            break;
          }
        }
        for (const numField of ['price_inr', 'price_usd', 'compare_price_inr', 'compare_price_usd', 'discount_inr', 'discount_usd', 'stock']) {
          if (v[numField] !== undefined && String(v[numField]).trim() !== '') {
            const parsed = parseOptionalNumber(v[numField], { min: 0, field: `variant_${numField}` });
            if (parsed.error) {
              rowError = `Row ${v.rowNumber || rowNum}: ${parsed.error}`;
              break;
            }
          }
        }
        if (rowError) break;
      }
      if (rowError) {
        summary.errorCount++;
        summary.errors.push({ rowNumber: rowNum, sku: rawSku, title: pInput.title || existingProd?.title || '', message: rowError });
        continue;
      }

      // 3. Validate & prepare PRODUCT payload if product row exists
      const updates = {};
      let resolvedCatId = existingProd?.category_id || null;
      let resolvedSubcatId = existingProd?.subcategory_id || null;
      let resolvedColIds = null;
      let resolvedImages = null;

      if (hasProductRow) {
        // Required checks when creating new product
        if (!existingProd) {
          if (!String(pInput.title || '').trim()) {
            summary.errorCount++;
            summary.errors.push({ rowNumber: rowNum, sku: rawSku, title: '', message: 'New product is missing required Title.' });
            continue;
          }
          const hasProdPrice = String(pInput.price_inr ?? '').trim() !== '';
          const hasVarPrice = variantsInput.some(v => String(v.price_inr ?? '').trim() !== '');
          if (!hasProdPrice && !hasVarPrice) {
            summary.errorCount++;
            summary.errors.push({ rowNumber: rowNum, sku: rawSku, title: pInput.title, message: 'New product must have price_inr (or a variant_price_inr).' });
            continue;
          }
        }

        if (fields.has('title') && String(pInput.title).trim()) {
          updates.title = String(pInput.title).trim();
        }
        if (fields.has('status') && String(pInput.status).trim()) {
          const stClean = String(pInput.status).trim();
          const matchedStatus = ['Active', 'Draft', 'Archived'].find(s => s.toLowerCase() === stClean.toLowerCase());
          if (!matchedStatus) {
            summary.errorCount++;
            summary.errors.push({ rowNumber: rowNum, sku: rawSku, title: pInput.title, message: `Invalid status "${stClean}". Allowed: Active, Draft, Archived.` });
            continue;
          }
          updates.status = matchedStatus;
        }
        if (fields.has('description') && (pInput.description !== '' || !existingProd)) {
          updates.description = String(pInput.description || '');
        }
        if (fields.has('vendor') && String(pInput.vendor || '').trim()) updates.vendor = String(pInput.vendor).trim();
        if (fields.has('product_type') && String(pInput.product_type || '').trim()) updates.product_type = String(pInput.product_type).trim();
        if (fields.has('tags')) updates.tags = String(pInput.tags || '').trim();
        if (fields.has('barcode')) updates.barcode = String(pInput.barcode || '').trim() || null;
        if (fields.has('hs_code')) updates.hs_code = String(pInput.hs_code || '').trim();
        if (fields.has('country_of_origin') && String(pInput.country_of_origin || '').trim()) updates.country_of_origin = String(pInput.country_of_origin).trim();
        if (fields.has('specs_json')) updates.specs_json = String(pInput.specs_json || '').trim() || null;
        if (fields.has('seo_title')) {
          updates.seo_title = String(pInput.seo_title || '').trim();
          if (prodCols.has('meta_title')) updates.meta_title = updates.seo_title;
        }
        if (fields.has('seo_description')) {
          updates.seo_description = String(pInput.seo_description || '').trim();
          if (prodCols.has('meta_description')) updates.meta_description = updates.seo_description;
        }
        if (fields.has('seo_keywords')) updates.seo_keywords = String(pInput.seo_keywords || '').trim();
        if (fields.has('related_mode') && ['PRODUCTS', 'COLLECTIONS'].includes(pInput.related_mode)) {
          updates.related_mode = pInput.related_mode;
        }
        if (fields.has('frequently_bought_ids')) updates.frequently_bought_ids = String(pInput.frequently_bought_ids || '').trim();
        if (fields.has('related_collection_ids')) updates.related_collection_ids = String(pInput.related_collection_ids || '').trim();
        if (fields.has('product_sku') && rawSku) updates.sku = rawSku.toUpperCase();

        // Category resolution (ID or Name)
        if (fields.has('category_id') || fields.has('category_name')) {
          const cidRaw = String(pInput.category_id || '').trim();
          const cnameRaw = String(pInput.category_name || '').trim();
          if (cidRaw && lookups.catById.has(Number(cidRaw))) {
            resolvedCatId = Number(cidRaw);
            updates.category_id = resolvedCatId;
          } else if (cnameRaw && lookups.catByName.has(cnameRaw.toLowerCase())) {
            resolvedCatId = Number(lookups.catByName.get(cnameRaw.toLowerCase()).id);
            updates.category_id = resolvedCatId;
          } else if (cidRaw || cnameRaw) {
            summary.warningCount++;
            summary.warnings.push({
              rowNumber: rowNum,
              sku: rawSku,
              message: `Category "${cidRaw || cnameRaw}" not found — existing/null category kept.`
            });
          }
        }

        // Subcategory resolution
        if (fields.has('subcategory_id') || fields.has('subcategory_name')) {
          const scidRaw = String(pInput.subcategory_id || '').trim();
          const scnameRaw = String(pInput.subcategory_name || '').trim();
          if (scidRaw && lookups.subcatById.has(Number(scidRaw))) {
            resolvedSubcatId = Number(scidRaw);
            updates.subcategory_id = resolvedSubcatId;
          } else if (scnameRaw) {
            const match = lookups.subcatByKey.get(`${resolvedCatId || 0}:${scnameRaw.toLowerCase()}`) || lookups.subcatByKey.get(`ANY:${scnameRaw.toLowerCase()}`);
            if (match) {
              resolvedSubcatId = Number(match.id);
              updates.subcategory_id = resolvedSubcatId;
            }
          }
        }

        // Collections resolution
        if (fields.has('collection_ids') || fields.has('collection_names')) {
          const rawIds = String(pInput.collection_ids || '').split(/\s*[|,]\s*/).map(s => s.trim()).filter(Boolean);
          const rawNames = String(pInput.collection_names || '').split(/\s*[|,]\s*/).map(s => s.trim()).filter(Boolean);
          const colSet = new Set();
          for (const idStr of rawIds) {
            const num = Number(idStr);
            if (Number.isInteger(num) && lookups.colById.has(num)) colSet.add(num);
          }
          for (const nm of rawNames) {
            if (nm.toUpperCase() === 'NONE') continue;
            const found = lookups.colByName.get(nm.toLowerCase());
            if (found) colSet.add(Number(found.id));
            else {
              summary.warningCount++;
              summary.warnings.push({ rowNumber: rowNum, sku: rawSku, message: `Collection "${nm}" does not exist and was skipped.` });
            }
          }
          if (colSet.size > 0 || clearBlankCollections || rawNames.some(n => n.toUpperCase() === 'NONE')) {
            resolvedColIds = Array.from(colSet);
          }
        }

        // Numeric fields validation & normalization
        const numericSpecs = [
          ['price_inr', { min: 0 }],
          ['price_usd', { min: 0 }],
          ['discount_inr', { min: 0 }],
          ['discount_usd', { min: 0 }],
          ['compare_price_inr', { min: 0 }],
          ['compare_price_usd', { min: 0 }],
          ['cost_per_item_inr', { min: 0 }],
          ['cost_per_item_usd', { min: 0 }],
          ['stock', { min: 0 }],
          ['track_inventory', { min: 0, max: 1 }],
          ['weight', { min: 0 }],
          ['gst_percent', { min: 0, max: 100 }],
          ['is_best_product', { min: 0, max: 1 }]
        ];

        let numFailed = false;
        for (const [key, opts] of numericSpecs) {
          if (!fields.has(key)) continue;
          const res = parseOptionalNumber(pInput[key], { ...opts, field: key });
          if (res.error) {
            summary.errorCount++;
            summary.errors.push({ rowNumber: rowNum, sku: rawSku, title: pInput.title || '', message: res.error });
            numFailed = true;
            break;
          }
          if (!res.empty) {
            updates[key] = res.value;
          } else if (existingProd && ['compare_price_inr', 'compare_price_usd', 'cost_per_item_inr', 'cost_per_item_usd', 'gst_percent'].includes(key)) {
            // Preserve existing unless explicitly cleared? Wait: blank GST or MRP on edited export clears cleanly if column present
            if (key === 'compare_price_inr' || key === 'compare_price_usd') updates[key] = null;
          }
        }
        if (numFailed) continue;

        if ('gst_percent' in updates) {
          updates.gst_rate = updates.gst_percent;
        }

        // Smart fallback / sync for price_inr & discount_inr
        if (updates.price_inr !== undefined) {
          if (updates.price_usd === undefined) {
            updates.price_usd = Number((updates.price_inr / 83).toFixed(2));
          }
          if (existingProd) {
            const oldHadNoSeparateDiscount = existingProd.discount_inr == null || Number(existingProd.discount_inr) === Number(existingProd.price_inr);
            const discMatchesOldPrice = updates.discount_inr === undefined || Number(updates.discount_inr) === Number(existingProd.price_inr);
            if (oldHadNoSeparateDiscount && discMatchesOldPrice) {
              updates.discount_inr = updates.price_inr;
              updates.discount_usd = updates.price_usd;
            }
          } else if (updates.discount_inr === undefined) {
            updates.discount_inr = updates.price_inr;
            updates.discount_usd = updates.price_usd;
          }
        }

        // Fallback base price from first variant if creating product without base price
        if (!existingProd && updates.price_inr === undefined && variantsInput.length > 0) {
          updates.price_inr = Number(variantsInput[0].price_inr || 0);
          updates.price_usd = Number((updates.price_inr / 83).toFixed(2));
          updates.discount_inr = updates.price_inr;
          updates.discount_usd = updates.price_usd;
        }

        // Slug handling
        if (fields.has('slug') && String(pInput.slug || '').trim()) {
          const desiredSlug = generateSlug(pInput.slug);
          updates.slug = await resolveUniqueProductSlugWithRunner(runner, desiredSlug, existingProd?.id || null);
        } else if (!existingProd) {
          updates.slug = await resolveUniqueProductSlugWithRunner(runner, updates.title || rawSku || 'product');
        }

        // Images (primary + gallery in exact order)
        if (fields.has('gallery_images') || fields.has('primary_image_url') || fields.has('thumbnail_url')) {
          const galleryArr = splitGalleryUrls(pInput.gallery_images);
          const mergedImgs = [];
          const seenImgs = new Set();

          // Preserve exact gallery order; prepend primary_image_url only when it is a newly introduced URL
          if (pInput.primary_image_url && !galleryArr.includes(pInput.primary_image_url)) {
            seenImgs.add(pInput.primary_image_url);
            mergedImgs.push(pInput.primary_image_url);
          }
          for (const g of galleryArr) {
            if (!seenImgs.has(g)) {
              seenImgs.add(g);
              mergedImgs.push(g);
            }
          }
          if (mergedImgs.length > 0 || clearBlankImages) {
            resolvedImages = mergedImgs;
            if (mergedImgs.length > 0) {
              updates.image_url = mergedImgs[0];
              if (prodCols.has('thumbnail')) {
                const thumbDiffersFromOld = pInput.thumbnail_url && !galleryArr.includes(pInput.thumbnail_url);
                updates.thumbnail = thumbDiffersFromOld ? pInput.thumbnail_url : mergedImgs[0];
              }
            }
          }
        }
      } else if (!existingProd) {
        // Standalone variant row whose product_id / product_sku doesn't exist yet
        summary.errorCount++;
        summary.errors.push({
          rowNumber: rowNum,
          sku: rawSku,
          title: pInput.title || '',
          message: `Cannot import VARIANT row without a matching existing product (product_id / product_sku "${rawSku || 'blank'}") or a PRODUCT row above it.`
        });
        continue;
      }

      // 4. Stats & preview builder (deferred on live writes until SQL write succeeds)
      const recordSuccessPreview = (pid) => {
        if (existingProd) {
          if (hasProductRow && Object.keys(updates).length > 0) summary.productsToUpdate++;
          for (const v of variantsInput) {
            const matched = (v.id && lookups.varById.has(Number(v.id))) || (v.sku && lookups.varSkuOwner.get(v.sku.toUpperCase()) === Number(existingProd.id));
            if (matched) summary.variantsToUpdate++;
            else summary.variantsToCreate++;
          }
        } else {
          summary.productsToCreate++;
          summary.variantsToCreate += variantsInput.length;
        }
        if (resolvedImages) summary.imagesSynced += resolvedImages.length;
        if (resolvedColIds) summary.collectionsSynced += resolvedColIds.length;

        if (summary.previews.length < 100) {
          summary.previews.push({
            rowNumber: rowNum,
            action: existingProd ? (hasProductRow ? 'UPDATE_PRODUCT' : 'UPDATE_VARIANTS') : 'CREATE_PRODUCT',
            productId: pid || null,
            sku: updates.sku || existingProd?.sku || rawSku,
            title: updates.title || existingProd?.title || pInput.title || '',
            variantCount: variantsInput.length,
            imageCount: resolvedImages ? resolvedImages.length : 0,
            diffs: collectSampleDiff(existingProd, updates)
          });
        }
      };

      if (dryRun) {
        recordSuccessPreview(existingProd?.id);
        continue;
      }

      // 5. Execute Database Write (within transaction + per-product savepoint)
      const savepointName = `sp_prod_${idx}`;
      if (mysqlConn) {
        await runner.query(`SAVEPOINT ${savepointName}`);
      }

      try {
        let targetProductId = existingProd?.id || null;

        if (!existingProd) {
          const finalSku = updates.sku || await generateUniqueSku('VL');
          const insertRecord = {
            title: updates.title,
            slug: updates.slug,
            sku: finalSku,
            barcode: updates.barcode ?? null,
            status: updates.status || 'Active',
            vendor: updates.vendor || 'VALUELIFE ESSENTIALS',
            product_type: updates.product_type || 'Wellness & Essentials',
            tags: updates.tags || '',
            category_id: updates.category_id ?? null,
            subcategory_id: updates.subcategory_id ?? null,
            description: updates.description || '',
            price_inr: updates.price_inr ?? 0,
            price_usd: updates.price_usd ?? 0,
            discount_inr: updates.discount_inr ?? updates.price_inr ?? 0,
            discount_usd: updates.discount_usd ?? updates.price_usd ?? 0,
            compare_price_inr: updates.compare_price_inr ?? null,
            compare_price_usd: updates.compare_price_usd ?? null,
            cost_per_item_inr: updates.cost_per_item_inr ?? null,
            cost_per_item_usd: updates.cost_per_item_usd ?? null,
            stock: updates.stock ?? 100,
            track_inventory: updates.track_inventory ?? 1,
            weight: updates.weight ?? 0.5,
            gst_percent: updates.gst_percent ?? null,
            gst_rate: updates.gst_percent ?? null,
            hs_code: updates.hs_code || '',
            country_of_origin: updates.country_of_origin || 'India',
            is_best_product: updates.is_best_product ?? 0,
            image_url: updates.image_url ?? null,
            thumbnail: updates.thumbnail ?? updates.image_url ?? null,
            seo_title: updates.seo_title ?? null,
            seo_description: updates.seo_description ?? null,
            seo_keywords: updates.seo_keywords ?? null,
            meta_title: updates.seo_title ?? null,
            meta_description: updates.seo_description ?? null,
            specs_json: updates.specs_json ?? null,
            related_mode: updates.related_mode || 'PRODUCTS',
            frequently_bought_ids: updates.frequently_bought_ids ?? '',
            related_collection_ids: updates.related_collection_ids ?? ''
          };

          const colsToInsert = Object.keys(insertRecord).filter(c => prodCols.size === 0 || prodCols.has(c));
          const res = await runner.query(
            `INSERT INTO products (${colsToInsert.join(', ')}) VALUES (${colsToInsert.map(() => '?').join(', ')})`,
            colsToInsert.map(c => insertRecord[c])
          );
          targetProductId = Number(res.insertId);
          lookups.prodById.set(targetProductId, { id: targetProductId, ...insertRecord });
          lookups.prodBySku.set(finalSku.toUpperCase(), { id: targetProductId, ...insertRecord });
          lookups.prodBySlug.set(insertRecord.slug.toLowerCase(), { id: targetProductId, ...insertRecord });
        } else if (hasProductRow && Object.keys(updates).length > 0) {
          const updateCols = Object.keys(updates).filter(c => prodCols.size === 0 || prodCols.has(c));
          if (updateCols.length > 0) {
            await runner.query(
              `UPDATE products SET ${updateCols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`,
              [...updateCols.map(c => updates[c]), targetProductId]
            );
          }
        }

        // Sync gallery images in exact sort_order
        if (resolvedImages && targetProductId) {
          await runner.query('DELETE FROM product_images WHERE product_id = ?', [targetProductId]);
          const orderCol = imgCols.has('sort_order') ? 'sort_order' : (imgCols.has('is_primary') ? 'is_primary' : null);
          for (let i = 0; i < resolvedImages.length; i++) {
            if (orderCol === 'sort_order') {
              await runner.query('INSERT INTO product_images (product_id, image_url, sort_order) VALUES (?, ?, ?)', [targetProductId, resolvedImages[i], i]);
            } else if (orderCol === 'is_primary') {
              await runner.query('INSERT INTO product_images (product_id, image_url, is_primary) VALUES (?, ?, ?)', [targetProductId, resolvedImages[i], i === 0 ? 1 : 0]);
            } else {
              await runner.query('INSERT INTO product_images (product_id, image_url) VALUES (?, ?)', [targetProductId, resolvedImages[i]]);
            }
          }
        }

        // Sync collections
        if (resolvedColIds && targetProductId) {
          await runner.query('DELETE FROM product_collections WHERE product_id = ?', [targetProductId]);
          for (const cid of resolvedColIds) {
            await runner.query('INSERT IGNORE INTO product_collections (product_id, collection_id) VALUES (?, ?)', [targetProductId, cid]);
          }
        }

        // Sync variants cleanly (upsert by id / sku, or mirror if opted in)
        if (variantsInput.length > 0 && targetProductId) {
          const basePrice = updates.price_inr ?? existingProd?.price_inr ?? 0;
          const fallbackImg = (resolvedImages && resolvedImages[0]) || existingProd?.image_url || null;
          const vStats = await syncProductVariantsList(
            runner,
            targetProductId,
            variantsInput,
            basePrice,
            { mode: replaceMissingVariants ? 'mirror' : 'upsert', fallbackImage: fallbackImg }
          );
          summary.variantsDeleted += vStats.deleted;
        }

        if (mysqlConn) {
          await runner.query(`RELEASE SAVEPOINT ${savepointName}`);
        }
        recordSuccessPreview(targetProductId);
        if (!dryRun && targetProductId) {
          syncedProductIds.push(Number(targetProductId));
        }
      } catch (innerErr) {
        if (mysqlConn) {
          try { await runner.query(`ROLLBACK TO SAVEPOINT ${savepointName}`); } catch (_) {}
        }
        summary.errorCount++;
        summary.errors.push({
          rowNumber: rowNum,
          sku: rawSku,
          title: pInput.title || existingProd?.title || '',
          message: innerErr.message || 'Database write error'
        });
      }
    }

    if (mysqlConn) {
      await mysqlConn.commit();
    }

    if (!dryRun && syncedProductIds.length > 0) {
      try {
        const { triggerBackgroundBulkSync } = require('./gmcSync.cjs');
        triggerBackgroundBulkSync(syncedProductIds);
      } catch (e) {
        // Non-blocking GMC background sync hook
      }
    }
  } catch (err) {
    if (mysqlConn) {
      try { await mysqlConn.rollback(); } catch (_) {}
    }
    throw err;
  } finally {
    if (mysqlConn) {
      mysqlConn.release();
    }
  }

  return summary;
}

module.exports = {
  getTableColumns,
  createRunner,
  syncProductVariantsList,
  processProductBulkImport
};
