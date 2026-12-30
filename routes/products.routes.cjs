const express = require('express');
const router = express.Router();
const { db, executeMySQL } = require('../config/database.cjs');
const { requireAdminAuth } = require('../middleware/auth.cjs');
const { isSkuTaken, generateUniqueSku } = require('../utils/sku.cjs');
const {
  buildProductExportCsv,
  createEmptyTemplateCsv,
  parseCsvText,
  groupCsvRowsToProductPayloads
} = require('../utils/productCsv.cjs');
const {
  getTableColumns,
  createRunner,
  syncProductVariantsList,
  processProductBulkImport
} = require('../utils/productBulkCsv.cjs');
const {
  triggerBackgroundProductSync,
  triggerBackgroundProductDelete,
  getAllExpectedOfferIdsForProduct
} = require('../utils/gmcSync.cjs');

async function lookupVariantProductId(variantId) {
  try {
    const myRows = await executeMySQL('SELECT product_id FROM product_variants WHERE id = ?', [variantId]);
    if (Array.isArray(myRows) && myRows[0]?.product_id) return Number(myRows[0].product_id);
  } catch (e) {}
  try {
    const row = db.prepare('SELECT product_id FROM product_variants WHERE id = ?').get(variantId);
    if (row?.product_id) return Number(row.product_id);
  } catch (e) {}
  return null;
}

async function lookupProductOfferSnapshot(productId) {
  try {
    const myProds = await executeMySQL('SELECT id, sku FROM products WHERE id = ?', [productId]);
    if (Array.isArray(myProds) && myProds[0]) {
      const myVars = await executeMySQL('SELECT id, sku FROM product_variants WHERE product_id = ?', [productId]).catch(() => []);
      return { id: myProds[0].id, sku: myProds[0].sku, variants: myVars || [] };
    }
  } catch (e) {}
  try {
    const pRow = db.prepare('SELECT id, sku FROM products WHERE id = ?').get(productId);
    if (pRow) {
      const vRows = db.prepare('SELECT id, sku FROM product_variants WHERE product_id = ?').all(productId);
      return { id: pRow.id, sku: pRow.sku, variants: vRows || [] };
    }
  } catch (e) {}
  return { id: productId, sku: null, variants: [] };
}

function generateSlug(text) {
  return text.toString().toLowerCase().trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function setNoStoreHeaders(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
}

async function resolveUniqueProductSlug(baseSlug, excludeId = null) {
  const cleanBase = generateSlug(baseSlug || 'product') || 'product';
  let candidate = cleanBase;
  let counter = 1;
  while (true) {
    const sql = excludeId != null
      ? 'SELECT id FROM products WHERE slug = ? AND id != ?'
      : 'SELECT id FROM products WHERE slug = ?';
    const params = excludeId != null ? [candidate, excludeId] : [candidate];
    const existing = await executeMySQL(sql, params);
    if (!existing || existing.length === 0) break;
    candidate = `${cleanBase}-${counter++}`;
  }
  return candidate;
}

// GET Products Catalog with Filters, Search, Variants and Images
router.get('/api/products', async (req, res) => {
  setNoStoreHeaders(res);
  try {
    const { category, collection, search, min_price, max_price, sort } = req.query;

    let query = `
      SELECT p.*,
        p.title as name,
        p.price_inr as price,
        p.stock as stock_quantity,
        c.name as category_name, c.slug as category_slug,
        COALESCE(pr.review_count, 0) as review_count,
        COALESCE(pr.review_count, 0) as total_reviews,
        COALESCE(ROUND(pr.avg_rating, 1), 0.0) as rating,
        COALESCE(ROUND(pr.avg_rating, 1), 0.0) as avg_rating
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN (
        SELECT product_id, COUNT(*) as review_count, AVG(rating) as avg_rating 
        FROM product_reviews 
        WHERE status = 'APPROVED' 
        GROUP BY product_id
      ) pr ON p.id = pr.product_id
      WHERE 1=1
    `;
    const params = [];

    if (category) {
      query += ' AND (c.slug = ? OR c.name = ? OR p.category_id = ?)';
      params.push(category, category, category);
    }

    if (search) {
      query += ' AND (p.title LIKE ? OR p.description LIKE ? OR p.sku LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    if (min_price) {
      query += ' AND p.price_inr >= ?';
      params.push(Number(min_price));
    }
    if (max_price) {
      query += ' AND p.price_inr <= ?';
      params.push(Number(max_price));
    }

    // Sort
    if (sort === 'price_asc') query += ' ORDER BY p.price_inr ASC';
    else if (sort === 'price_desc') query += ' ORDER BY p.price_inr DESC';
    else query += ' ORDER BY p.id DESC';

    let prods = await executeMySQL(query, params);
    if (!prods || prods.length === 0) {
      try {
        prods = db.prepare(query).all(...params) || [];
      } catch (e) {
        prods = [];
      }
    }

    // Filter by collection if specified (handles both collection_id and collection slug/name)
    if (collection && prods.length > 0) {
      const cleanCol = String(collection).trim();
      let pcRows = await executeMySQL(`
        SELECT pc.product_id 
        FROM product_collections pc
        LEFT JOIN collections col ON pc.collection_id = col.id
        WHERE pc.collection_id = ? OR LOWER(col.slug) = ? OR LOWER(col.name) = ?
      `, [cleanCol, cleanCol.toLowerCase(), cleanCol.toLowerCase()]) || [];

      if (!pcRows || pcRows.length === 0) {
        try {
          pcRows = db.prepare(`
            SELECT pc.product_id 
            FROM product_collections pc
            LEFT JOIN collections col ON pc.collection_id = col.id
            WHERE pc.collection_id = ? OR LOWER(col.slug) = ? OR LOWER(col.name) = ?
          `).all(cleanCol, cleanCol.toLowerCase(), cleanCol.toLowerCase()) || [];
        } catch (e) {
          pcRows = [];
        }
      }

      if (pcRows && pcRows.length > 0) {
        const colPids = new Set(pcRows.map(r => r.product_id));
        prods = prods.filter(p => colPids.has(p.id));
      } else {
        prods = [];
      }
    }

    // Honor optional limit/offset pagination cleanly
    const reqOffset = Number(req.query.offset);
    const reqLimit = Number(req.query.limit);
    if (Number.isInteger(reqOffset) && reqOffset > 0) {
      prods = prods.slice(reqOffset);
    }
    if (Number.isInteger(reqLimit) && reqLimit > 0) {
      prods = prods.slice(0, reqLimit);
    }

    if (prods.length === 0) return res.json([]);

    // Fetch images, variants, and collection links in batch
    const pids = prods.map(p => p.id);
    const inClause = pids.map(() => '?').join(',');

    let images = await executeMySQL(`SELECT * FROM product_images WHERE product_id IN (${inClause}) ORDER BY sort_order ASC`, pids) || [];
    let variants = await executeMySQL(`SELECT * FROM product_variants WHERE product_id IN (${inClause}) ORDER BY id ASC`, pids) || [];
    let prodCols = await executeMySQL(`SELECT product_id, collection_id FROM product_collections WHERE product_id IN (${inClause})`, pids) || [];

    if (!images || images.length === 0) {
      try {
        images = db.prepare(`SELECT * FROM product_images WHERE product_id IN (${inClause}) ORDER BY sort_order ASC`).all(...pids) || [];
      } catch (e) { images = []; }
    }
    if (!variants || variants.length === 0) {
      try {
        variants = db.prepare(`SELECT * FROM product_variants WHERE product_id IN (${inClause}) ORDER BY id ASC`).all(...pids) || [];
      } catch (e) { variants = []; }
    }
    if (!prodCols || prodCols.length === 0) {
      try {
        prodCols = db.prepare(`SELECT product_id, collection_id FROM product_collections WHERE product_id IN (${inClause})`).all(...pids) || [];
      } catch (e) { prodCols = []; }
    }

    const enriched = prods.map(p => {
      const pImages = images.filter(img => img.product_id === p.id).map(img => img.image_url);
      const pVariants = variants.filter(v => v.product_id === p.id);
      const pColIds = prodCols.filter(c => c.product_id === p.id).map(c => c.collection_id);
      const primaryImg = p.image_url || (pImages.length > 0 ? pImages[0] : null);
      const effectiveGst = (p.gst_percent !== null && p.gst_percent !== undefined && p.gst_percent !== '')
        ? Number(p.gst_percent)
        : ((p.gst_rate !== null && p.gst_rate !== undefined && p.gst_rate !== '') ? Number(p.gst_rate) : null);
      return {
        ...p,
        gst_percent: effectiveGst,
        gst_rate: effectiveGst,
        images: pImages.length > 0 ? pImages : (primaryImg ? [primaryImg] : []),
        image_url: primaryImg,
        thumbnail: p.thumbnail || primaryImg,
        variants: pVariants,
        collection_ids: pColIds
      };
    });

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper: handle both pre-parsed groups[] payloads and raw CSV text payloads
function extractBulkGroupsFromRequest(body = {}) {
  if (Array.isArray(body.groups)) {
    return body.groups;
  }
  if (typeof body.csvText === 'string' && body.csvText.trim()) {
    const { headers, rows } = parseCsvText(body.csvText);
    if (!headers.length || !rows.length) {
      return [];
    }
    return groupCsvRowsToProductPayloads(headers, rows);
  }
  return null;
}

async function handleBulkCsvAction(req, res, forceDryRun) {
  try {
    const groups = extractBulkGroupsFromRequest(req.body || {});
    if (groups === null) {
      return res.status(400).json({ error: 'Provide either groups[] or non-empty csvText in request body.' });
    }
    if (groups.length === 0) {
      return res.status(400).json({ error: 'CSV contains no product or variant rows to process.' });
    }

    const result = await processProductBulkImport({
      groups,
      dryRun: forceDryRun,
      replaceMissingVariants: Boolean(req.body?.replaceMissingVariants),
      clearBlankImages: Boolean(req.body?.clearBlankImages),
      clearBlankCollections: Boolean(req.body?.clearBlankCollections)
    });
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// GET Complete A-to-Z Catalog Export CSV (Admin Only — must stay BEFORE /api/products/:slug)
router.get('/api/products/export-csv', requireAdminAuth, async (req, res) => {
  setNoStoreHeaders(res);
  try {
    const runner = createRunner();
    const { status, category, category_id, collection, search } = req.query;

    let query = `
      SELECT p.*
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      WHERE 1=1
    `;
    const params = [];

    if (status && String(status).trim().toUpperCase() !== 'ALL') {
      query += ' AND UPPER(COALESCE(p.status, \'\')) = UPPER(?)';
      params.push(String(status).trim());
    }

    const catFilter = category_id || category;
    if (catFilter && String(catFilter).trim().toUpperCase() !== 'ALL') {
      const cleanCat = String(catFilter).trim();
      query += ' AND (p.category_id = ? OR c.slug = ? OR c.name = ?)';
      params.push(cleanCat, cleanCat, cleanCat);
    }

    if (search && String(search).trim()) {
      const term = `%${String(search).trim()}%`;
      query += ' AND (p.title LIKE ? OR p.description LIKE ? OR p.sku LIKE ?)';
      params.push(term, term, term);
    }

    query += ' ORDER BY p.id ASC';

    let products = await runner.query(query, params) || [];

    if (collection && String(collection).trim() && products.length > 0) {
      const cleanCol = String(collection).trim();
      const pcMatches = await runner.query(`
        SELECT pc.product_id
        FROM product_collections pc
        LEFT JOIN collections col ON pc.collection_id = col.id
        WHERE pc.collection_id = ? OR LOWER(col.slug) = ? OR LOWER(col.name) = ?
      `, [cleanCol, cleanCol.toLowerCase(), cleanCol.toLowerCase()]) || [];
      const allowedIds = new Set(pcMatches.map(r => Number(r.product_id)));
      products = products.filter(p => allowedIds.has(Number(p.id)));
    }

    const [categories, subcategories, collections] = await Promise.all([
      runner.query('SELECT * FROM categories ORDER BY id ASC').catch(() => []),
      runner.query('SELECT * FROM subcategories ORDER BY id ASC').catch(() => []),
      runner.query('SELECT * FROM collections ORDER BY id ASC').catch(() => [])
    ]);

    let images = [];
    let variants = [];
    let productCollections = [];

    if (products.length > 0) {
      const pids = products.map(p => p.id);
      const inClause = pids.map(() => '?').join(',');
      const imgCols = await getTableColumns(runner, 'product_images');
      const imgOrder = imgCols.has('sort_order')
        ? 'ORDER BY sort_order ASC, id ASC'
        : (imgCols.has('is_primary') ? 'ORDER BY is_primary DESC, id ASC' : 'ORDER BY id ASC');

      [images, variants, productCollections] = await Promise.all([
        runner.query(`SELECT * FROM product_images WHERE product_id IN (${inClause}) ${imgOrder}`, pids).catch(() => []),
        runner.query(`SELECT * FROM product_variants WHERE product_id IN (${inClause}) ORDER BY id ASC`, pids).catch(() => []),
        runner.query(`SELECT product_id, collection_id FROM product_collections WHERE product_id IN (${inClause})`, pids).catch(() => [])
      ]);
    }

    const csvContent = buildProductExportCsv({
      products,
      images,
      variants,
      categories,
      subcategories,
      collections,
      productCollections
    });

    const dateStamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="valuelife-products-full-${dateStamp}.csv"`);
    res.send(csvContent);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET Blank/Sample Product CSV Import Template (Admin Only)
router.get('/api/products/export-template-csv', requireAdminAuth, async (req, res) => {
  setNoStoreHeaders(res);
  try {
    const csvContent = createEmptyTemplateCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="valuelife-products-import-template.csv"');
    res.send(csvContent);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST Dry-Run Validation & Diff Preview for Bulk CSV (Admin Only)
router.post('/api/products/bulk-validate', requireAdminAuth, async (req, res) => {
  return handleBulkCsvAction(req, res, true);
});

// POST Transactional Bulk Import / Update via CSV (Admin Only)
router.post('/api/products/bulk-import', requireAdminAuth, async (req, res) => {
  return handleBulkCsvAction(req, res, Boolean(req.body?.dryRun));
});

// GET Product by Slug or ID
router.get(['/api/products/slug/:slug', '/api/products/:slug'], async (req, res) => {
  setNoStoreHeaders(res);
  try {
    const param = String(req.params.slug || '').trim();
    const isNumericId = /^\d+$/.test(param);
    let prod = null;

    const baseSelect = 'SELECT p.*, c.name as category_name, c.slug as category_slug FROM products p LEFT JOIN categories c ON p.category_id = c.id';
    let myRows = await executeMySQL(`${baseSelect} WHERE p.slug = ? LIMIT 1`, [param]);
    if ((!myRows || myRows.length === 0) && isNumericId) {
      myRows = await executeMySQL(`${baseSelect} WHERE p.id = ? LIMIT 1`, [Number(param)]);
    }

    if (myRows && myRows.length > 0) {
      prod = myRows[0];
    } else {
      prod = db.prepare(`${baseSelect} WHERE p.slug = ? LIMIT 1`).get(param);
      if (!prod && isNumericId) {
        prod = db.prepare(`${baseSelect} WHERE p.id = ? LIMIT 1`).get(Number(param));
      }
    }

    if (!prod) return res.status(404).json({ error: 'Product not found' });

    // Variants, Images, Reviews
    const variants = await executeMySQL('SELECT * FROM product_variants WHERE product_id = ? ORDER BY id ASC', [prod.id]) || [];
    const images = await executeMySQL('SELECT * FROM product_images WHERE product_id = ? ORDER BY sort_order ASC', [prod.id]) || [];
    const reviews = await executeMySQL("SELECT * FROM product_reviews WHERE product_id = ? AND status = 'APPROVED' ORDER BY created_at DESC", [prod.id]) || [];

    prod.variants = variants;
    prod.images = images.map(i => i.image_url);
    if (!prod.image_url && prod.images.length > 0) prod.image_url = prod.images[0];
    if (!prod.thumbnail) prod.thumbnail = prod.image_url || (prod.images && prod.images[0]) || null;
    const normalizedReviews = (reviews || []).map(r => ({
      ...r,
      user_name: r.user_name || r.customer_name || 'Verified Customer',
      comment: r.comment || r.review_text || '',
      title: r.title || r.review_title || ''
    }));
    prod.reviews = normalizedReviews;
    prod.review_count = normalizedReviews.length;
    prod.total_reviews = normalizedReviews.length;
    prod.avg_rating = normalizedReviews.length > 0 
      ? Number((normalizedReviews.reduce((s, r) => s + (Number(r.rating) || 5), 0) / normalizedReviews.length).toFixed(1)) 
      : 0.0;
    prod.rating = prod.avg_rating;
    prod.ratingStats = { cnt: normalizedReviews.length, total_reviews: normalizedReviews.length, avg_rating: prod.avg_rating };

    const effectiveSlugGst = (prod.gst_percent !== null && prod.gst_percent !== undefined && prod.gst_percent !== '')
      ? Number(prod.gst_percent)
      : ((prod.gst_rate !== null && prod.gst_rate !== undefined && prod.gst_rate !== '') ? Number(prod.gst_rate) : null);
    prod.gst_percent = effectiveSlugGst;
    prod.gst_rate = effectiveSlugGst;

    // Fetch Related / Suggested Products honoring admin-selected products or collections first
    const fetchRelatedSummaryRows = async (whereSql, params = [], limitCount = 10) => {
      const sql = `SELECT p.id, p.title, p.slug, p.price_inr, p.price_usd, p.compare_price_inr, p.compare_price_usd, 
              p.price_inr as price, p.weight, p.gst_percent, p.gst_rate, p.thumbnail, p.image_url, p.category_id,
              c.name as category_name, c.slug as category_slug,
              COALESCE(pr.review_count, 0) as review_count,
              COALESCE(pr.review_count, 0) as total_reviews,
              COALESCE(ROUND(pr.avg_rating, 1), 0.0) as rating,
              COALESCE(ROUND(pr.avg_rating, 1), 0.0) as avg_rating
       FROM products p 
       LEFT JOIN categories c ON p.category_id = c.id 
       LEFT JOIN (
         SELECT product_id, COUNT(*) as review_count, AVG(rating) as avg_rating 
         FROM product_reviews 
         WHERE status = 'APPROVED' 
         GROUP BY product_id
       ) pr ON p.id = pr.product_id
       WHERE ${whereSql} AND (LOWER(p.status) = 'active' OR p.status IS NULL)
       ORDER BY p.id DESC 
       LIMIT ?`;
      const myRowsRel = await executeMySQL(sql, [...params, limitCount]);
      if (Array.isArray(myRowsRel) && myRowsRel.length > 0) return myRowsRel;
      try {
        return db.prepare(sql).all(...params, limitCount) || [];
      } catch (e) {
        return [];
      }
    };

    const mergeUniqueRelated = (currentList, additions, limitCount = 10) => {
      const seen = new Set(currentList.map(item => Number(item.id)));
      const merged = [...currentList];
      for (const item of (additions || [])) {
        if (!item || Number(item.id) === Number(prod.id) || seen.has(Number(item.id))) continue;
        seen.add(Number(item.id));
        merged.push(item);
        if (merged.length >= limitCount) break;
      }
      return merged;
    };

    let related = [];
    try {
      const parseIdList = (raw) => String(raw || '')
        .split(',')
        .map(v => Number(v.trim()))
        .filter(n => Number.isInteger(n) && n > 0 && n !== Number(prod.id));

      if ((prod.related_mode || 'PRODUCTS') === 'COLLECTIONS') {
        const colIds = parseIdList(prod.related_collection_ids);
        if (colIds.length > 0) {
          const colPlaceholders = colIds.map(() => '?').join(',');
          const colRows = await fetchRelatedSummaryRows(
            `p.id != ? AND p.id IN (SELECT product_id FROM product_collections WHERE collection_id IN (${colPlaceholders}))`,
            [prod.id, ...colIds],
            10
          );
          related = mergeUniqueRelated(related, colRows, 10);
        }
      } else {
        const selectedIds = parseIdList(prod.frequently_bought_ids);
        if (selectedIds.length > 0) {
          const idPlaceholders = selectedIds.map(() => '?').join(',');
          const manualRows = await fetchRelatedSummaryRows(`p.id IN (${idPlaceholders})`, selectedIds, 10);
          const orderMap = new Map(selectedIds.map((idVal, idx) => [idVal, idx]));
          manualRows.sort((a, b) => (orderMap.get(Number(a.id)) ?? 999) - (orderMap.get(Number(b.id)) ?? 999));
          related = mergeUniqueRelated(related, manualRows, 10);
        }
      }

      if (related.length < 4 && prod.category_id) {
        const excludeIds = [prod.id, ...related.map(r => r.id)];
        const exPlaceholders = excludeIds.map(() => '?').join(',');
        const catRows = await fetchRelatedSummaryRows(
          `p.id NOT IN (${exPlaceholders}) AND p.category_id = ?`,
          [...excludeIds, prod.category_id],
          10 - related.length
        );
        related = mergeUniqueRelated(related, catRows, 10);
      }

      if (related.length < 4) {
        const excludeIds = [prod.id, ...related.map(r => r.id)];
        const exPlaceholders = excludeIds.map(() => '?').join(',');
        const more = await fetchRelatedSummaryRows(
          `p.id NOT IN (${exPlaceholders})`,
          excludeIds,
          10 - related.length
        );
        related = mergeUniqueRelated(related, more, 10);
      }
    } catch (e) {
      console.error('Related products fetch error:', e.message);
    }

    if (Array.isArray(related) && related.length > 0) {
      try {
        const relIds = related.map(r => r.id);
        const relIn = relIds.map(() => '?').join(',');
        const relVariants = await executeMySQL(`SELECT * FROM product_variants WHERE product_id IN (${relIn}) ORDER BY id ASC`, relIds) || [];
        related = related.map(r => {
          const effGst = (r.gst_percent !== null && r.gst_percent !== undefined && r.gst_percent !== '')
            ? Number(r.gst_percent)
            : ((r.gst_rate !== null && r.gst_rate !== undefined && r.gst_rate !== '') ? Number(r.gst_rate) : null);
          return {
            ...r,
            gst_percent: effGst,
            gst_rate: effGst,
            variants: relVariants.filter(v => v.product_id === r.id)
          };
        });
      } catch (e) {}
    }

    prod.related_products = related || [];
    prod.frequently_bought_products = related || [];

    res.json(prod);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET Check SKU
router.get('/api/check-sku', async (req, res) => {
  try {
    const { sku, excludeId } = req.query;
    const taken = await isSkuTaken(sku, excludeId);
    res.json({ available: !taken });
  } catch (err) {
    res.json({ available: true }); // Fail open — don't block product creation
  }
});

// POST Create Product
router.post('/api/products', requireAdminAuth, async (req, res) => {
  try {
    const {
      description, sku, category_id, subcategory_id,
      images = [], variants = [], collections = [], is_best_product = 0,
      vendor, product_type, tags, weight, country_of_origin, barcode,
      status: rawStatus
    } = req.body;

    // Accept both naming conventions for backward compatibility
    const title = req.body.title || req.body.name;
    const status = ['Active', 'Draft', 'Archived'].includes(rawStatus) ? rawStatus : 'Active';
    const price_inr = req.body.price_inr != null ? Number(req.body.price_inr) : (req.body.price != null ? Number(req.body.price) : undefined);
    const price_usd = req.body.price_usd != null ? Number(req.body.price_usd) : (price_inr != null ? Math.round(price_inr / 83 * 100) / 100 : undefined);
    const discount_inr = req.body.discount_inr != null && req.body.discount_inr !== '' ? Number(req.body.discount_inr) : price_inr;
    const discount_usd = req.body.discount_usd != null && req.body.discount_usd !== '' ? Number(req.body.discount_usd) : price_usd;
    const compare_price_inr = req.body.compare_price_inr != null && req.body.compare_price_inr !== '' ? Number(req.body.compare_price_inr) : (req.body.compare_price != null ? Number(req.body.compare_price) : null);
    const compare_price_usd = req.body.compare_price_usd != null && req.body.compare_price_usd !== '' ? Number(req.body.compare_price_usd) : (compare_price_inr ? Math.round(compare_price_inr / 83 * 100) / 100 : null);
    const cost_per_item_inr = req.body.cost_per_item_inr != null && req.body.cost_per_item_inr !== '' ? Number(req.body.cost_per_item_inr) : (req.body.cost_price != null ? Number(req.body.cost_price) : null);
    const cost_per_item_usd = req.body.cost_per_item_usd != null && req.body.cost_per_item_usd !== '' ? Number(req.body.cost_per_item_usd) : (cost_per_item_inr ? Math.round(cost_per_item_inr / 83 * 100) / 100 : null);
    const stock = req.body.stock != null ? Number(req.body.stock) : (req.body.stock_quantity != null ? Number(req.body.stock_quantity) : 100);
    const rawGst = req.body.gst_percent !== undefined ? req.body.gst_percent : req.body.tax_rate;
    const gst_percent = (rawGst !== undefined && rawGst !== null && rawGst !== '' && !isNaN(Number(rawGst))) ? Number(rawGst) : null;
    const hs_code = req.body.hs_code || req.body.hsn_code || '';

    // SEO Metadata & Clean Slug Handle
    const seo_title = req.body.seo_title !== undefined ? String(req.body.seo_title).trim() : null;
    const seo_description = req.body.seo_description !== undefined ? String(req.body.seo_description).trim() : null;
    const seo_keywords = req.body.seo_keywords !== undefined ? String(req.body.seo_keywords).trim() : null;

    if (!title || price_inr === undefined) {
      return res.status(400).json({ error: 'Title/name and price are required' });
    }

    let productSku = sku ? String(sku).trim().toUpperCase() : await generateUniqueSku('VL');
    const rawSlugInput = req.body.slug !== undefined ? req.body.slug : req.body.url_handle;
    const cleanSlugInput = rawSlugInput ? String(rawSlugInput).replace(/^(https?:\/\/[^\/]+)?\/?(products\/)?/i, '').trim() : '';
    const finalSlug = await resolveUniqueProductSlug(cleanSlugInput || title);

    const primaryImage = images.length > 0 ? images[0] : (req.body.image_url || null);

    // Insert Product into MySQL (including SEO & status fields)
    const myRes = await executeMySQL(
      `INSERT INTO products (
        title, slug, description, price_inr, price_usd, discount_inr, discount_usd,
        compare_price_inr, compare_price_usd, cost_per_item_inr, cost_per_item_usd,
        sku, category_id, subcategory_id, stock, image_url,
        is_best_product, gst_percent, gst_rate, hs_code,
        vendor, product_type, tags, weight, country_of_origin, barcode, status,
        seo_title, seo_description, seo_keywords
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        title, finalSlug, description || '', price_inr, price_usd, discount_inr, discount_usd,
        compare_price_inr, compare_price_usd, cost_per_item_inr, cost_per_item_usd,
        productSku, category_id || null, subcategory_id || null, stock, primaryImage,
        is_best_product ? 1 : 0, gst_percent, gst_percent, hs_code,
        vendor || 'VALUELIFE ESSENTIALS', product_type || '', tags || '', Number(weight) || 0.5, country_of_origin || 'India', barcode || null, status,
        seo_title, seo_description, seo_keywords
      ]
    );
    const newId = myRes ? myRes.insertId : Date.now();

    // Insert into SQLite
    try {
      db.prepare(`INSERT OR REPLACE INTO products (
        id, title, slug, description, price_inr, price_usd, discount_inr, discount_usd,
        compare_price_inr, compare_price_usd, cost_per_item_inr, cost_per_item_usd,
        sku, category_id, subcategory_id, stock, image_url,
        is_best_product, gst_percent, gst_rate, hs_code,
        vendor, product_type, tags, weight, country_of_origin, barcode, status,
        seo_title, seo_description, seo_keywords
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        newId, title, finalSlug, description || '', price_inr, price_usd, discount_inr, discount_usd,
        compare_price_inr, compare_price_usd, cost_per_item_inr, cost_per_item_usd,
        productSku, category_id || null, subcategory_id || null, stock, primaryImage,
        is_best_product ? 1 : 0, gst_percent, gst_percent, hs_code,
        vendor || 'VALUELIFE ESSENTIALS', product_type || '', tags || '', Number(weight) || 0.5, country_of_origin || 'India', barcode || null, status,
        seo_title, seo_description, seo_keywords
      );
    } catch (e) {}

    // Images
    if (Array.isArray(images)) {
      for (let i = 0; i < images.length; i++) {
        await executeMySQL('INSERT INTO product_images (product_id, image_url, sort_order) VALUES (?, ?, ?)', [newId, images[i], i]);
        try {
          db.prepare('INSERT INTO product_images (product_id, image_url, sort_order) VALUES (?, ?, ?)').run(newId, images[i], i);
        } catch (e) {}
      }
    }

    // Variants
    if (Array.isArray(variants)) {
      for (const v of variants) {
        const vSku = v.sku ? String(v.sku).trim().toUpperCase() : await generateUniqueSku(productSku);
        const vPriceInr = Number(v.price_inr || v.price || price_inr);
        const vPriceUsd = Number(v.price_usd || (Math.round(vPriceInr / 83 * 100) / 100));
        await executeMySQL(
          'INSERT INTO product_variants (product_id, title, variant_name, price_inr, price_usd, sku, stock) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [newId, v.title || v.name || v.variant_name || '', v.variant_name || v.name || v.title || '', vPriceInr, vPriceUsd, vSku, Number(v.stock || v.stock_quantity || 100)]
        );
      }
    }

    // Collections (accept both collections and collection_ids)
    const resolvedCollections = Array.isArray(collections) && collections.length > 0
      ? collections
      : (Array.isArray(req.body.collection_ids) ? req.body.collection_ids : []);
    if (resolvedCollections.length > 0) {
      for (const colId of resolvedCollections) {
        await executeMySQL('INSERT IGNORE INTO product_collections (product_id, collection_id) VALUES (?, ?)', [newId, colId]);
      }
    }

    triggerBackgroundProductSync(newId);

    res.json({
      id: newId,
      title,
      name: title,
      slug: finalSlug,
      sku: productSku,
      status,
      price_inr,
      price: price_inr,
      seo_title,
      seo_description
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT Update Product
router.put('/api/products/:id', requireAdminAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const {
      description, sku, category_id, subcategory_id,
      images, variants, is_best_product,
      vendor, product_type, tags, weight, country_of_origin, barcode,
      status: rawStatus, specs_json, frequently_bought_ids, related_collection_ids, related_mode
    } = req.body;
    const collections = Array.isArray(req.body.collections)
      ? req.body.collections
      : (Array.isArray(req.body.collection_ids) ? req.body.collection_ids : undefined);

    // Accept both naming conventions
    const title = req.body.title || req.body.name || undefined;
    const status = ['Active', 'Draft', 'Archived'].includes(rawStatus) ? rawStatus : undefined;
    const price_inr = req.body.price_inr != null && req.body.price_inr !== '' ? Number(req.body.price_inr) : (req.body.price != null && req.body.price !== '' ? Number(req.body.price) : undefined);
    const price_usd = req.body.price_usd != null && req.body.price_usd !== '' ? Number(req.body.price_usd) : (price_inr != null ? Math.round(price_inr / 83 * 100) / 100 : undefined);
    const discount_inr = req.body.discount_inr != null && req.body.discount_inr !== '' ? Number(req.body.discount_inr) : price_inr;
    const discount_usd = req.body.discount_usd != null && req.body.discount_usd !== '' ? Number(req.body.discount_usd) : price_usd;

    const hasCompareInr = req.body.compare_price_inr !== undefined || req.body.compare_price !== undefined;
    const rawCompInr = req.body.compare_price_inr !== undefined ? req.body.compare_price_inr : req.body.compare_price;
    const compare_price_inr = (hasCompareInr && rawCompInr !== null && rawCompInr !== '' && !isNaN(Number(rawCompInr))) ? Number(rawCompInr) : null;

    const hasCompareUsd = req.body.compare_price_usd !== undefined || hasCompareInr;
    const rawCompUsd = req.body.compare_price_usd;
    const compare_price_usd = (rawCompUsd !== undefined && rawCompUsd !== null && rawCompUsd !== '' && !isNaN(Number(rawCompUsd)))
      ? Number(rawCompUsd)
      : (compare_price_inr ? Math.round(compare_price_inr / 83 * 100) / 100 : null);

    const cost_per_item_inr = req.body.cost_per_item_inr != null && req.body.cost_per_item_inr !== '' ? Number(req.body.cost_per_item_inr) : (req.body.cost_price != null && req.body.cost_price !== '' ? Number(req.body.cost_price) : undefined);
    const cost_per_item_usd = req.body.cost_per_item_usd != null && req.body.cost_per_item_usd !== '' ? Number(req.body.cost_per_item_usd) : (cost_per_item_inr != null ? Math.round(cost_per_item_inr / 83 * 100) / 100 : undefined);
    const stock = req.body.stock != null && req.body.stock !== '' ? Number(req.body.stock) : (req.body.stock_quantity != null && req.body.stock_quantity !== '' ? Number(req.body.stock_quantity) : undefined);
    const hasGstField = (req.body.gst_percent !== undefined) || (req.body.tax_rate !== undefined);
    let resolvedGst = null;
    if (hasGstField) {
      const gVal = req.body.gst_percent !== undefined ? req.body.gst_percent : req.body.tax_rate;
      resolvedGst = (gVal !== null && gVal !== '' && !isNaN(Number(gVal))) ? Number(gVal) : null;
    }
    const hs_code = req.body.hs_code || req.body.hsn_code || undefined;

    const primaryImage = (images && images.length > 0) ? images[0] : (req.body.image_url || undefined);

    // SEO Metadata & Presence flags
    const hasSeoTitle = req.body.seo_title !== undefined;
    const seo_title = hasSeoTitle ? (req.body.seo_title ? String(req.body.seo_title).trim() : '') : null;

    const hasSeoDesc = req.body.seo_description !== undefined;
    const seo_description = hasSeoDesc ? (req.body.seo_description ? String(req.body.seo_description).trim() : '') : null;

    const hasSeoKeywords = req.body.seo_keywords !== undefined;
    const seo_keywords = hasSeoKeywords ? (req.body.seo_keywords ? String(req.body.seo_keywords).trim() : '') : null;

    // Build collision-free slug from custom slug/url_handle or title
    let slug = undefined;
    const rawSlugInput = req.body.slug !== undefined ? req.body.slug : req.body.url_handle;
    if (rawSlugInput !== undefined && rawSlugInput !== null && String(rawSlugInput).trim() !== '') {
      const cleanSlugInput = String(rawSlugInput).replace(/^(https?:\/\/[^\/]+)?\/?(products\/)?/i, '').trim();
      slug = await resolveUniqueProductSlug(cleanSlugInput, id);
    } else if (title) {
      slug = await resolveUniqueProductSlug(title, id);
    }

    await executeMySQL(
      `UPDATE products SET
        title = COALESCE(?, title), slug = COALESCE(?, slug), description = COALESCE(?, description),
        status = COALESCE(?, status), barcode = COALESCE(?, barcode),
        price_inr = COALESCE(?, price_inr), price_usd = COALESCE(?, price_usd),
        discount_inr = COALESCE(?, discount_inr), discount_usd = COALESCE(?, discount_usd),
        compare_price_inr = CASE WHEN ? = 1 THEN ? ELSE compare_price_inr END,
        compare_price_usd = CASE WHEN ? = 1 THEN ? ELSE compare_price_usd END,
        cost_per_item_inr = COALESCE(?, cost_per_item_inr), cost_per_item_usd = COALESCE(?, cost_per_item_usd),
        sku = COALESCE(?, sku), category_id = COALESCE(?, category_id), subcategory_id = COALESCE(?, subcategory_id),
        stock = COALESCE(?, stock), image_url = COALESCE(?, image_url),
        is_best_product = COALESCE(?, is_best_product),
        gst_percent = CASE WHEN ? = 1 THEN ? ELSE gst_percent END,
        gst_rate = CASE WHEN ? = 1 THEN ? ELSE gst_rate END,
        hs_code = COALESCE(?, hs_code),
        vendor = COALESCE(?, vendor), product_type = COALESCE(?, product_type), tags = COALESCE(?, tags),
        weight = COALESCE(?, weight), country_of_origin = COALESCE(?, country_of_origin),
        specs_json = COALESCE(?, specs_json),
        frequently_bought_ids = COALESCE(?, frequently_bought_ids),
        related_collection_ids = COALESCE(?, related_collection_ids),
        related_mode = COALESCE(?, related_mode),
        seo_title = CASE WHEN ? = 1 THEN ? ELSE seo_title END,
        seo_description = CASE WHEN ? = 1 THEN ? ELSE seo_description END,
        seo_keywords = CASE WHEN ? = 1 THEN ? ELSE seo_keywords END
      WHERE id = ?`,
      [
        title, slug, description,
        status, barcode,
        price_inr, price_usd,
        discount_inr, discount_usd,
        hasCompareInr ? 1 : 0, compare_price_inr,
        hasCompareUsd ? 1 : 0, compare_price_usd,
        cost_per_item_inr, cost_per_item_usd,
        sku, category_id, subcategory_id,
        stock, primaryImage,
        is_best_product !== undefined ? (is_best_product ? 1 : 0) : null,
        hasGstField ? 1 : 0, resolvedGst,
        hasGstField ? 1 : 0, resolvedGst,
        hs_code,
        vendor, product_type, tags,
        weight ? Number(weight) : null, country_of_origin,
        specs_json, frequently_bought_ids, related_collection_ids, related_mode,
        hasSeoTitle ? 1 : 0, seo_title,
        hasSeoDesc ? 1 : 0, seo_description,
        hasSeoKeywords ? 1 : 0, seo_keywords,
        id
      ]
    );

    // Sync to SQLite fallback
    try {
      db.prepare(
        `UPDATE products SET
          title = COALESCE(?, title), slug = COALESCE(?, slug), description = COALESCE(?, description),
          status = COALESCE(?, status), barcode = COALESCE(?, barcode),
          price_inr = COALESCE(?, price_inr), price_usd = COALESCE(?, price_usd),
          discount_inr = COALESCE(?, discount_inr), discount_usd = COALESCE(?, discount_usd),
          compare_price_inr = CASE WHEN ? = 1 THEN ? ELSE compare_price_inr END,
          compare_price_usd = CASE WHEN ? = 1 THEN ? ELSE compare_price_usd END,
          cost_per_item_inr = COALESCE(?, cost_per_item_inr), cost_per_item_usd = COALESCE(?, cost_per_item_usd),
          sku = COALESCE(?, sku), category_id = COALESCE(?, category_id), subcategory_id = COALESCE(?, subcategory_id),
          stock = COALESCE(?, stock), image_url = COALESCE(?, image_url),
          is_best_product = COALESCE(?, is_best_product),
          hs_code = COALESCE(?, hs_code),
          vendor = COALESCE(?, vendor), product_type = COALESCE(?, product_type), tags = COALESCE(?, tags),
          weight = COALESCE(?, weight), country_of_origin = COALESCE(?, country_of_origin),
          specs_json = COALESCE(?, specs_json),
          frequently_bought_ids = COALESCE(?, frequently_bought_ids),
          related_collection_ids = COALESCE(?, related_collection_ids),
          related_mode = COALESCE(?, related_mode),
          seo_title = CASE WHEN ? = 1 THEN ? ELSE seo_title END,
          seo_description = CASE WHEN ? = 1 THEN ? ELSE seo_description END,
          seo_keywords = CASE WHEN ? = 1 THEN ? ELSE seo_keywords END
        WHERE id = ?`
      ).run(
        title, slug, description,
        status, barcode,
        price_inr, price_usd,
        discount_inr, discount_usd,
        hasCompareInr ? 1 : 0, compare_price_inr,
        hasCompareUsd ? 1 : 0, compare_price_usd,
        cost_per_item_inr, cost_per_item_usd,
        sku, category_id, subcategory_id,
        stock, primaryImage,
        is_best_product !== undefined ? (is_best_product ? 1 : 0) : null,
        hs_code,
        vendor, product_type, tags,
        weight ? Number(weight) : null, country_of_origin,
        specs_json, frequently_bought_ids, related_collection_ids, related_mode,
        hasSeoTitle ? 1 : 0, seo_title,
        hasSeoDesc ? 1 : 0, seo_description,
        hasSeoKeywords ? 1 : 0, seo_keywords,
        id
      );
    } catch (e) {}

    // Sync Images if provided
    if (Array.isArray(images)) {
      await executeMySQL('DELETE FROM product_images WHERE product_id = ?', [id]);
      for (let i = 0; i < images.length; i++) {
        await executeMySQL('INSERT INTO product_images (product_id, image_url, sort_order) VALUES (?, ?, ?)', [id, images[i], i]);
      }
    }

    // Sync Variants if provided (schema-aware across MySQL & SQLite, preserving discount/compare/image fields)
    if (Array.isArray(variants)) {
      await syncProductVariantsList(createRunner(), id, variants, price_inr || 0, {
        mode: 'replace',
        fallbackImage: primaryImage
      });
    }

    // Sync Collections if provided
    if (Array.isArray(collections)) {
      await executeMySQL('DELETE FROM product_collections WHERE product_id = ?', [id]);
      for (const colId of collections) {
        await executeMySQL('INSERT IGNORE INTO product_collections (product_id, collection_id) VALUES (?, ?)', [id, colId]);
      }
    }

    let resolvedSlug = slug;
    if (!resolvedSlug) {
      const row = await executeMySQL('SELECT slug FROM products WHERE id = ? LIMIT 1', [id]);
      if (row && row.length > 0 && row[0].slug) resolvedSlug = row[0].slug;
      else {
        try {
          const sqRow = db.prepare('SELECT slug FROM products WHERE id = ? LIMIT 1').get(id);
          resolvedSlug = sqRow?.slug || String(id);
        } catch (e) {
          resolvedSlug = String(id);
        }
      }
    }

    triggerBackgroundProductSync(id);

    res.json({
      success: true,
      id: Number(id),
      slug: resolvedSlug,
      seo_title: hasSeoTitle ? seo_title : undefined,
      seo_description: hasSeoDesc ? seo_description : undefined,
      status: status || undefined,
      message: 'Product updated successfully'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT / PATCH Product Stock Update
router.all(['/api/products/:id/stock'], requireAdminAuth, async (req, res) => {
  if (req.method !== 'PUT' && req.method !== 'PATCH') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const rawStock = req.body.stock !== undefined ? req.body.stock : req.body.stock_quantity;
    const newStock = Math.max(0, Number(rawStock) || 0);
    const productId = req.params.id;

    await executeMySQL('UPDATE products SET stock = ? WHERE id = ?', [newStock, productId]);
    try {
      db.prepare('UPDATE products SET stock = ? WHERE id = ?').run(newStock, productId);
    } catch (e) {}

    triggerBackgroundProductSync(productId);

    res.json({ success: true, product_id: productId, stock: newStock, message: 'Product stock updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT / PATCH Variant Stock Update (Handles both /api/variants/:id/stock and /api/products/variants/:id/stock)
router.all(['/api/variants/:id/stock', '/api/products/variants/:id/stock'], requireAdminAuth, async (req, res) => {
  if (req.method !== 'PUT' && req.method !== 'PATCH') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const rawStock = req.body.stock !== undefined ? req.body.stock : req.body.stock_quantity;
    const newStock = Math.max(0, Number(rawStock) || 0);
    const variantId = req.params.id;

    await executeMySQL('UPDATE product_variants SET stock = ? WHERE id = ?', [newStock, variantId]);
    try {
      db.prepare('UPDATE product_variants SET stock = ? WHERE id = ?').run(newStock, variantId);
    } catch (e) {}

    const parentProdId = await lookupVariantProductId(variantId);
    if (parentProdId) triggerBackgroundProductSync(parentProdId);

    res.json({ success: true, variant_id: variantId, stock: newStock, message: 'Variant stock updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST Create Variant for Product
router.post(['/api/products/:id/variants', '/api/variants'], requireAdminAuth, async (req, res) => {
  try {
    const productId = req.params.id || req.body.product_id;
    if (!productId) return res.status(400).json({ error: 'Product ID is required' });

    const {
      variant_name,
      title,
      sku,
      price_inr,
      price_usd,
      discount_inr,
      discount_usd,
      stock,
      image_url,
      compare_price_inr,
      compare_price_usd
    } = req.body;

    const vName = variant_name || title || 'Standard';
    const vSku = sku ? String(sku).trim().toUpperCase() : await generateUniqueSku('VL-VAR');
    const vPriceInr = Number(price_inr || discount_inr || 149);
    const vPriceUsd = Number(price_usd || (Math.round(vPriceInr / 83 * 100) / 100));
    const vStock = Math.max(0, Number(stock !== undefined ? stock : 50));
    const vImg = image_url || null;

    const myRes = await executeMySQL(
      `INSERT INTO product_variants (
        product_id, title, variant_name, sku, price_inr, price_usd,
        discount_inr, discount_usd, stock, image_url, compare_price_inr, compare_price_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        productId, vName, vName, vSku, vPriceInr, vPriceUsd,
        discount_inr ? Number(discount_inr) : null, discount_usd ? Number(discount_usd) : null,
        vStock, vImg, compare_price_inr ? Number(compare_price_inr) : null, compare_price_usd ? Number(compare_price_usd) : null
      ]
    );

    const newVariantId = myRes ? myRes.insertId : Date.now();
    try {
      db.prepare(`
        INSERT OR REPLACE INTO product_variants (
          id, product_id, title, variant_name, sku, price_inr, price_usd, stock
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(newVariantId, productId, vName, vName, vSku, vPriceInr, vPriceUsd, vStock);
    } catch (e) {}

    triggerBackgroundProductSync(productId);

    res.json({
      success: true,
      variant: {
        id: newVariantId,
        product_id: productId,
        variant_name: vName,
        sku: vSku,
        price_inr: vPriceInr,
        price_usd: vPriceUsd,
        stock: vStock,
        image_url: vImg
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE Variant
router.delete(['/api/variants/:id', '/api/products/variants/:id', '/api/admin/variants/:id'], requireAdminAuth, async (req, res) => {
  try {
    const variantId = req.params.id;
    const parentProdId = await lookupVariantProductId(variantId);
    await executeMySQL('DELETE FROM product_variants WHERE id = ?', [variantId]);
    try {
      db.prepare('DELETE FROM product_variants WHERE id = ?').run(variantId);
    } catch (e) {}
    if (parentProdId) triggerBackgroundProductSync(parentProdId);
    res.json({ success: true, message: 'Variant deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT Update Product Stock Inline
router.put(['/api/products/:id/stock', '/api/admin/products/:id/stock'], requireAdminAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const stock = Math.max(0, Number(req.body?.stock) || 0);
    await executeMySQL('UPDATE products SET stock = ? WHERE id = ?', [stock, id]);
    try {
      db.prepare('UPDATE products SET stock = ? WHERE id = ?').run(stock, id);
    } catch (e) {}
    triggerBackgroundProductSync(id);
    res.json({ success: true, id: Number(id), stock });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT Update Variant Stock Inline
router.put(['/api/variants/:id/stock', '/api/products/variants/:id/stock', '/api/admin/variants/:id/stock'], requireAdminAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const stock = Math.max(0, Number(req.body?.stock) || 0);
    await executeMySQL('UPDATE product_variants SET stock = ? WHERE id = ?', [stock, id]);
    try {
      db.prepare('UPDATE product_variants SET stock = ? WHERE id = ?').run(stock, id);
    } catch (e) {}
    const parentProdId = await lookupVariantProductId(id);
    if (parentProdId) triggerBackgroundProductSync(parentProdId);
    res.json({ success: true, id: Number(id), stock });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE Purge All Products (MUST be above :id to avoid param match)
router.delete('/api/products/purge-all', requireAdminAuth, async (req, res) => {
  try {
    await executeMySQL('DELETE FROM product_collections');
    await executeMySQL('DELETE FROM product_images');
    await executeMySQL('DELETE FROM product_variants');
    await executeMySQL('DELETE FROM product_reviews');
    await executeMySQL('DELETE FROM products');
    await executeMySQL('ALTER TABLE products AUTO_INCREMENT = 1');

    try {
      db.prepare('DELETE FROM product_collections').run();
      db.prepare('DELETE FROM product_images').run();
      db.prepare('DELETE FROM product_variants').run();
      db.prepare('DELETE FROM product_reviews').run();
      db.prepare('DELETE FROM products').run();
    } catch (e) {}

    res.json({ success: true, message: 'All products purged' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE Single Product
router.delete('/api/products/:id', requireAdminAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const snapshot = await lookupProductOfferSnapshot(id);
    const offerIdsToDelete = getAllExpectedOfferIdsForProduct(snapshot);

    await executeMySQL('DELETE FROM product_variants WHERE product_id = ?', [id]);
    await executeMySQL('DELETE FROM product_images WHERE product_id = ?', [id]);
    await executeMySQL('DELETE FROM product_collections WHERE product_id = ?', [id]);
    await executeMySQL('DELETE FROM product_reviews WHERE product_id = ?', [id]);
    await executeMySQL('DELETE FROM products WHERE id = ?', [id]);

    try {
      db.prepare('DELETE FROM product_variants WHERE product_id = ?').run(id);
      db.prepare('DELETE FROM product_images WHERE product_id = ?').run(id);
      db.prepare('DELETE FROM product_collections WHERE product_id = ?').run(id);
      db.prepare('DELETE FROM product_reviews WHERE product_id = ?').run(id);
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
    } catch (e) {}

    triggerBackgroundProductDelete(offerIdsToDelete);

    res.json({ success: true, message: 'Product deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
