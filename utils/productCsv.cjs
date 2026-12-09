/**
 * Lossless RFC-4180 CSV Serializer, Parser, and Product/Variant Grouper
 * Covers all product attributes, gallery images, collections, SEO fields,
 * and every product variation row end-to-end.
 */

const PRODUCT_CSV_COLUMNS = [
  'row_type',
  'product_id',
  'product_sku',
  'title',
  'slug',
  'status',
  'description',
  'category_id',
  'category_name',
  'subcategory_id',
  'subcategory_name',
  'vendor',
  'product_type',
  'tags',
  'collection_ids',
  'collection_names',
  'price_inr',
  'price_usd',
  'discount_inr',
  'discount_usd',
  'compare_price_inr',
  'compare_price_usd',
  'cost_per_item_inr',
  'cost_per_item_usd',
  'stock',
  'track_inventory',
  'weight',
  'gst_percent',
  'hs_code',
  'barcode',
  'country_of_origin',
  'is_best_product',
  'primary_image_url',
  'thumbnail_url',
  'gallery_images',
  'seo_title',
  'seo_description',
  'seo_keywords',
  'specs_json',
  'related_mode',
  'frequently_bought_ids',
  'related_collection_ids',
  // Variant fields
  'variant_id',
  'variant_sku',
  'variant_name',
  'variant_price_inr',
  'variant_price_usd',
  'variant_compare_price_inr',
  'variant_compare_price_usd',
  'variant_discount_inr',
  'variant_discount_usd',
  'variant_stock',
  'variant_image_url'
];

const HEADER_ALIASES = {
  type: 'row_type',
  id: 'product_id',
  sku: 'product_sku',
  name: 'title',
  url_handle: 'slug',
  handle: 'slug',
  gst: 'gst_percent',
  gst_rate: 'gst_percent',
  tax_rate: 'gst_percent',
  hsn: 'hs_code',
  hsn_code: 'hs_code',
  image_url: 'primary_image_url',
  thumbnail: 'thumbnail_url',
  images: 'gallery_images',
  collections: 'collection_ids',
  meta_title: 'seo_title',
  meta_description: 'seo_description'
};

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function rowsToCsv(columns, rowObjects, { withBom = true } = {}) {
  const headerLine = columns.map(escapeCsvCell).join(',');
  const dataLines = (rowObjects || []).map(obj =>
    columns.map(col => escapeCsvCell(obj[col])).join(',')
  );
  const body = [headerLine, ...dataLines].join('\r\n');
  return withBom ? `\uFEFF${body}` : body;
}

function formatNumCell(val) {
  if (val === null || val === undefined || val === '') return '';
  return String(val);
}

function buildProductExportCsv({
  products = [],
  images = [],
  variants = [],
  categories = [],
  subcategories = [],
  collections = [],
  productCollections = []
}) {
  const catMap = new Map(categories.map(c => [Number(c.id), c.name]));
  const subcatMap = new Map(subcategories.map(sc => [Number(sc.id), sc.name]));
  const colMap = new Map(collections.map(col => [Number(col.id), col.name]));

  const imagesByProd = new Map();
  for (const img of images) {
    const pid = Number(img.product_id);
    if (!imagesByProd.has(pid)) imagesByProd.set(pid, []);
    if (img.image_url && String(img.image_url).trim()) {
      imagesByProd.get(pid).push(String(img.image_url).trim());
    }
  }

  const variantsByProd = new Map();
  for (const v of variants) {
    const pid = Number(v.product_id);
    if (!variantsByProd.has(pid)) variantsByProd.set(pid, []);
    variantsByProd.get(pid).push(v);
  }

  const colsByProd = new Map();
  for (const pc of productCollections) {
    const pid = Number(pc.product_id);
    const cid = Number(pc.collection_id);
    if (!colsByProd.has(pid)) colsByProd.set(pid, []);
    colsByProd.get(pid).push(cid);
  }

  const csvRows = [];

  for (const p of products) {
    const pid = Number(p.id);
    const prodImgs = imagesByProd.get(pid) || [];
    const primaryImg = p.image_url || prodImgs[0] || p.thumbnail || '';
    const galleryList = prodImgs.length > 0 ? prodImgs : (primaryImg ? [primaryImg] : []);
    const prodCols = colsByProd.get(pid) || [];
    const effGst = (p.gst_percent !== null && p.gst_percent !== undefined && p.gst_percent !== '')
      ? p.gst_percent
      : (p.gst_rate ?? '');

    csvRows.push({
      row_type: 'PRODUCT',
      product_id: String(pid),
      product_sku: p.sku || '',
      title: p.title || '',
      slug: p.slug || '',
      status: p.status || 'Active',
      description: p.description || '',
      category_id: formatNumCell(p.category_id),
      category_name: p.category_name || catMap.get(Number(p.category_id)) || '',
      subcategory_id: formatNumCell(p.subcategory_id),
      subcategory_name: p.subcategory_name || subcatMap.get(Number(p.subcategory_id)) || '',
      vendor: p.vendor || '',
      product_type: p.product_type || '',
      tags: p.tags || '',
      collection_ids: prodCols.join(' | '),
      collection_names: prodCols.map(cid => colMap.get(cid)).filter(Boolean).join(' | '),
      price_inr: formatNumCell(p.price_inr),
      price_usd: formatNumCell(p.price_usd),
      discount_inr: formatNumCell(p.discount_inr),
      discount_usd: formatNumCell(p.discount_usd),
      compare_price_inr: formatNumCell(p.compare_price_inr),
      compare_price_usd: formatNumCell(p.compare_price_usd),
      cost_per_item_inr: formatNumCell(p.cost_per_item_inr),
      cost_per_item_usd: formatNumCell(p.cost_per_item_usd),
      stock: formatNumCell(p.stock),
      track_inventory: formatNumCell(p.track_inventory ?? 1),
      weight: formatNumCell(p.weight),
      gst_percent: formatNumCell(effGst),
      hs_code: p.hs_code || '',
      barcode: p.barcode || '',
      country_of_origin: p.country_of_origin || 'India',
      is_best_product: formatNumCell(p.is_best_product ?? 0),
      primary_image_url: primaryImg,
      thumbnail_url: p.thumbnail || primaryImg,
      gallery_images: galleryList.join(' | '),
      seo_title: p.seo_title || p.meta_title || '',
      seo_description: p.seo_description || p.meta_description || '',
      seo_keywords: p.seo_keywords || '',
      specs_json: p.specs_json || '',
      related_mode: p.related_mode || 'PRODUCTS',
      frequently_bought_ids: p.frequently_bought_ids || '',
      related_collection_ids: p.related_collection_ids || '',
      variant_id: '',
      variant_sku: '',
      variant_name: '',
      variant_price_inr: '',
      variant_price_usd: '',
      variant_compare_price_inr: '',
      variant_compare_price_usd: '',
      variant_discount_inr: '',
      variant_discount_usd: '',
      variant_stock: '',
      variant_image_url: ''
    });

    const prodVars = variantsByProd.get(pid) || [];
    for (const v of prodVars) {
      csvRows.push({
        row_type: 'VARIANT',
        product_id: String(pid),
        product_sku: p.sku || '',
        title: p.title || '',
        slug: p.slug || '',
        status: '',
        description: '',
        category_id: '',
        category_name: '',
        subcategory_id: '',
        subcategory_name: '',
        vendor: '',
        product_type: '',
        tags: '',
        collection_ids: '',
        collection_names: '',
        price_inr: '',
        price_usd: '',
        discount_inr: '',
        discount_usd: '',
        compare_price_inr: '',
        compare_price_usd: '',
        cost_per_item_inr: '',
        cost_per_item_usd: '',
        stock: '',
        track_inventory: '',
        weight: '',
        gst_percent: '',
        hs_code: '',
        barcode: '',
        country_of_origin: '',
        is_best_product: '',
        primary_image_url: '',
        thumbnail_url: '',
        gallery_images: '',
        seo_title: '',
        seo_description: '',
        seo_keywords: '',
        specs_json: '',
        related_mode: '',
        frequently_bought_ids: '',
        related_collection_ids: '',
        variant_id: formatNumCell(v.id),
        variant_sku: v.sku || '',
        variant_name: v.variant_name || v.title || '',
        variant_price_inr: formatNumCell(v.price_inr),
        variant_price_usd: formatNumCell(v.price_usd),
        variant_compare_price_inr: formatNumCell(v.compare_price_inr),
        variant_compare_price_usd: formatNumCell(v.compare_price_usd),
        variant_discount_inr: formatNumCell(v.discount_inr),
        variant_discount_usd: formatNumCell(v.discount_usd),
        variant_stock: formatNumCell(v.stock),
        variant_image_url: v.image_url || ''
      });
    }
  }

  return rowsToCsv(PRODUCT_CSV_COLUMNS, csvRows, { withBom: true });
}

function createEmptyTemplateCsv() {
  const sampleRows = [
    {
      row_type: 'PRODUCT',
      product_id: '',
      product_sku: 'VLE-SAMPLE-001',
      title: 'Organic Turmeric Powder (Lakadong)',
      slug: 'organic-turmeric-powder-lakadong',
      status: 'Active',
      description: '<p>High-curcumin <strong>Lakadong Turmeric</strong> sourced directly from Meghalaya farms.</p><ul><li>100% Pure & Natural</li><li>No added colors or preservatives</li></ul>',
      category_id: '',
      category_name: 'Herbs & Teas',
      subcategory_id: '',
      subcategory_name: '',
      vendor: 'VALUELIFE ESSENTIALS',
      product_type: 'Organic Spices',
      tags: 'turmeric, organic, immunity',
      collection_ids: '',
      collection_names: 'Best Sellers | Offers',
      price_inr: '249',
      price_usd: '2.99',
      discount_inr: '249',
      discount_usd: '2.99',
      compare_price_inr: '299',
      compare_price_usd: '3.59',
      cost_per_item_inr: '140',
      cost_per_item_usd: '1.68',
      stock: '100',
      track_inventory: '1',
      weight: '0.25',
      gst_percent: '5',
      hs_code: '091030',
      barcode: '',
      country_of_origin: 'India',
      is_best_product: '1',
      primary_image_url: 'https://valuelifeessentials.com/uploads/sample-turmeric-1.jpg',
      thumbnail_url: 'https://valuelifeessentials.com/uploads/sample-turmeric-1.jpg',
      gallery_images: 'https://valuelifeessentials.com/uploads/sample-turmeric-1.jpg | https://valuelifeessentials.com/uploads/sample-turmeric-2.jpg',
      seo_title: 'Buy Organic Lakadong Turmeric Powder Online | ValueLife Essentials',
      seo_description: 'Pure high-curcumin Lakadong haldi powder packed fresh for daily wellness.',
      seo_keywords: 'lakadong turmeric, organic haldi powder',
      specs_json: '',
      related_mode: 'PRODUCTS',
      frequently_bought_ids: '',
      related_collection_ids: '',
      variant_id: '',
      variant_sku: '',
      variant_name: '',
      variant_price_inr: '',
      variant_price_usd: '',
      variant_compare_price_inr: '',
      variant_compare_price_usd: '',
      variant_discount_inr: '',
      variant_discount_usd: '',
      variant_stock: '',
      variant_image_url: ''
    },
    {
      row_type: 'VARIANT',
      product_id: '',
      product_sku: 'VLE-SAMPLE-001',
      title: 'Organic Turmeric Powder (Lakadong)',
      slug: 'organic-turmeric-powder-lakadong',
      variant_id: '',
      variant_sku: 'VLE-SAMPLE-001-250G',
      variant_name: '250g Pouch',
      variant_price_inr: '249',
      variant_price_usd: '2.99',
      variant_compare_price_inr: '299',
      variant_compare_price_usd: '3.59',
      variant_discount_inr: '249',
      variant_discount_usd: '2.99',
      variant_stock: '100',
      variant_image_url: 'https://valuelifeessentials.com/uploads/sample-turmeric-1.jpg'
    },
    {
      row_type: 'VARIANT',
      product_id: '',
      product_sku: 'VLE-SAMPLE-001',
      title: 'Organic Turmeric Powder (Lakadong)',
      slug: 'organic-turmeric-powder-lakadong',
      variant_id: '',
      variant_sku: 'VLE-SAMPLE-001-500G',
      variant_name: '500g Family Pack',
      variant_price_inr: '449',
      variant_price_usd: '5.41',
      variant_compare_price_inr: '549',
      variant_compare_price_usd: '6.61',
      variant_discount_inr: '449',
      variant_discount_usd: '5.41',
      variant_stock: '60',
      variant_image_url: 'https://valuelifeessentials.com/uploads/sample-turmeric-2.jpg'
    }
  ];

  return rowsToCsv(PRODUCT_CSV_COLUMNS, sampleRows, { withBom: true });
}

function normalizeHeaderName(raw) {
  const clean = String(raw || '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  return HEADER_ALIASES[clean] || clean;
}

/**
 * RFC-4180 compliant state-machine CSV parser supporting multiline quoted HTML fields.
 */
function parseCsvText(rawText = '') {
  const input = String(rawText || '').replace(/^\uFEFF/, '');
  const records = [];
  let currentField = '';
  let currentRow = [];
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        currentRow.push(currentField);
        currentField = '';
      } else if (ch === '\r') {
        if (input[i + 1] === '\n') i++;
        currentRow.push(currentField);
        records.push(currentRow);
        currentRow = [];
        currentField = '';
      } else if (ch === '\n') {
        currentRow.push(currentField);
        records.push(currentRow);
        currentRow = [];
        currentField = '';
      } else {
        currentField += ch;
      }
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    records.push(currentRow);
  }

  const nonEmptyRecords = records.filter(row => row.some(cell => String(cell).trim() !== ''));
  if (nonEmptyRecords.length === 0) {
    return { headers: [], rawHeaders: [], rows: [] };
  }

  const rawHeaders = nonEmptyRecords[0].map(h => String(h || '').trim());
  const headers = rawHeaders.map(normalizeHeaderName);
  const rows = [];

  for (let rIdx = 1; rIdx < nonEmptyRecords.length; rIdx++) {
    const rawCells = nonEmptyRecords[rIdx];
    const obj = { _rowNumber: rIdx + 1 };
    headers.forEach((h, cIdx) => {
      if (!h) return;
      obj[h] = rawCells[cIdx] !== undefined ? String(rawCells[cIdx]) : '';
    });
    rows.push(obj);
  }

  return { headers, rawHeaders, rows };
}

function splitGalleryUrls(raw = '') {
  return String(raw || '')
    .split(/\s*\|\s*|\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
}

function groupCsvRowsToProductPayloads(headers, rows) {
  const headerSet = new Set((headers || []).map(normalizeHeaderName));
  const groups = [];
  const groupByKey = new Map();
  let lastProductKey = null;

  const ensureGroup = (key, initialRowNum) => {
    if (!groupByKey.has(key)) {
      const created = {
        _groupKey: key,
        rowNumber: initialRowNum,
        hasProductRow: false,
        providedFields: [],
        product: null,
        variants: []
      };
      groupByKey.set(key, created);
      groups.push(created);
    }
    return groupByKey.get(key);
  };

  for (const row of rows) {
    const explicitType = String(row.row_type || '').trim().toUpperCase();
    const hasVariantSignals = Boolean(
      (row.variant_id && row.variant_id.trim()) ||
      (row.variant_name && row.variant_name.trim()) ||
      (row.variant_sku && row.variant_sku.trim()) ||
      (row.variant_price_inr && row.variant_price_inr.trim()) ||
      (row.variant_stock && row.variant_stock.trim())
    );
    const hasProductTitleOrPrice = Boolean(
      (row.title && row.title.trim()) ||
      (row.price_inr && row.price_inr.trim()) ||
      (row.description && row.description.trim())
    );

    const isVariantRow = explicitType === 'VARIANT' || (explicitType !== 'PRODUCT' && hasVariantSignals && !hasProductTitleOrPrice);

    const pidClean = String(row.product_id || '').trim();
    const pSkuClean = String(row.product_sku || '').trim();
    const slugClean = String(row.slug || '').trim();

    let key = pidClean
      ? `ID:${pidClean}`
      : (pSkuClean
        ? `SKU:${pSkuClean.toUpperCase()}`
        : (slugClean ? `SLUG:${slugClean.toLowerCase()}` : null));

    if (!key && isVariantRow && lastProductKey) {
      key = lastProductKey;
    }
    if (!key) {
      key = `ROW:${row._rowNumber}`;
    }

    if (!isVariantRow) {
      lastProductKey = key;
    }

    const group = ensureGroup(key, row._rowNumber);

    if (!isVariantRow) {
      group.rowNumber = row._rowNumber;
      group.hasProductRow = true;
      group.providedFields = Array.from(headerSet);
      group.product = {
        rowNumber: row._rowNumber,
        id: pidClean || null,
        sku: pSkuClean,
        title: row.title ?? '',
        slug: slugClean,
        status: String(row.status || '').trim(),
        description: row.description ?? '',
        category_id: String(row.category_id || '').trim(),
        category_name: String(row.category_name || '').trim(),
        subcategory_id: String(row.subcategory_id || '').trim(),
        subcategory_name: String(row.subcategory_name || '').trim(),
        vendor: row.vendor ?? '',
        product_type: row.product_type ?? '',
        tags: row.tags ?? '',
        collection_ids: row.collection_ids ?? '',
        collection_names: row.collection_names ?? '',
        price_inr: row.price_inr ?? '',
        price_usd: row.price_usd ?? '',
        discount_inr: row.discount_inr ?? '',
        discount_usd: row.discount_usd ?? '',
        compare_price_inr: row.compare_price_inr ?? '',
        compare_price_usd: row.compare_price_usd ?? '',
        cost_per_item_inr: row.cost_per_item_inr ?? '',
        cost_per_item_usd: row.cost_per_item_usd ?? '',
        stock: row.stock ?? '',
        track_inventory: row.track_inventory ?? '',
        weight: row.weight ?? '',
        gst_percent: row.gst_percent ?? '',
        hs_code: row.hs_code ?? '',
        barcode: row.barcode ?? '',
        country_of_origin: row.country_of_origin ?? '',
        is_best_product: row.is_best_product ?? '',
        primary_image_url: String(row.primary_image_url || '').trim(),
        thumbnail_url: String(row.thumbnail_url || '').trim(),
        gallery_images: row.gallery_images ?? '',
        seo_title: row.seo_title ?? '',
        seo_description: row.seo_description ?? '',
        seo_keywords: row.seo_keywords ?? '',
        specs_json: row.specs_json ?? '',
        related_mode: String(row.related_mode || '').trim().toUpperCase(),
        frequently_bought_ids: row.frequently_bought_ids ?? '',
        related_collection_ids: row.related_collection_ids ?? ''
      };
    }

    if (hasVariantSignals) {
      if (!group.providedFields.length) {
        group.providedFields = Array.from(headerSet);
      }
      group.variants.push({
        rowNumber: row._rowNumber,
        providedFields: Array.from(headerSet),
        product_id: pidClean || null,
        product_sku: pSkuClean,
        id: String(row.variant_id || '').trim() || null,
        sku: String(row.variant_sku || '').trim(),
        variant_name: String(row.variant_name || '').trim(),
        price_inr: row.variant_price_inr ?? '',
        price_usd: row.variant_price_usd ?? '',
        compare_price_inr: row.variant_compare_price_inr ?? '',
        compare_price_usd: row.variant_compare_price_usd ?? '',
        discount_inr: row.variant_discount_inr ?? '',
        discount_usd: row.variant_discount_usd ?? '',
        stock: row.variant_stock ?? '',
        image_url: String(row.variant_image_url || '').trim()
      });
    }
  }

  return groups;
}

module.exports = {
  PRODUCT_CSV_COLUMNS,
  escapeCsvCell,
  rowsToCsv,
  buildProductExportCsv,
  createEmptyTemplateCsv,
  parseCsvText,
  splitGalleryUrls,
  groupCsvRowsToProductPayloads
};
