/**
 * ValueLife Essentials — Shared Standards-Compliant XML Sitemap Builder
 * Generates clean sitemap.xml per Sitemaps 0.9 & Google Search guidelines:
 * - Zero duplicate URLs
 * - Strict HTTPS canonical routes (maps /pages/blog -> /blog cleanly)
 * - Valid W3C <lastmod> dates (YYYY-MM-DD), no deprecated <changefreq>/<priority> tags
 */

const DEFAULT_STOREFRONT_URL = 'https://valuelifeessentials.com';
// Date of the catalog-wide SEO & URL slug update (floors older 2026-09-12 timestamps)
const CATALOG_SEO_BASELINE_DATE = '2026-12-18';

function escapeXml(unsafe) {
  if (unsafe === null || unsafe === undefined) return '';
  return String(unsafe)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toIsoDate(dateVal, fallbackDate = CATALOG_SEO_BASELINE_DATE) {
  try {
    if (!dateVal) return fallbackDate;
    const d = new Date(dateVal);
    if (Number.isNaN(d.getTime())) return fallbackDate;
    return d.toISOString().split('T')[0];
  } catch {
    return fallbackDate;
  }
}

function maxIsoDate(...dates) {
  let best = '';
  for (const val of dates) {
    if (!val) continue;
    const iso = toIsoDate(val, '');
    if (iso && iso > best) best = iso;
  }
  return best || CATALOG_SEO_BASELINE_DATE;
}

function buildSitemapXml({
  products = [],
  categories = [],
  collections = [],
  blogs = [],
  pages = [],
  storefrontUrl = DEFAULT_STOREFRONT_URL,
  today = new Date().toISOString().split('T')[0],
  productMinDate = CATALOG_SEO_BASELINE_DATE
} = {}) {
  const baseUrl = String(storefrontUrl || DEFAULT_STOREFRONT_URL).replace(/\/+$/, '');
  const seen = new Set();
  const entries = [];

  const addEntry = (pathOrSlug, lastmod) => {
    const cleanPath = String(pathOrSlug || '').startsWith('/') ? String(pathOrSlug) : `/${pathOrSlug || ''}`;
    const loc = `${baseUrl}${cleanPath}`;
    if (seen.has(loc)) return;
    seen.add(loc);
    entries.push({ loc, lastmod: lastmod || today });
  };

  // 1. Core Storefront Entrypoints
  const coreRoutes = ['/', '/products', '/offers', '/bestsellers', '/new-arrivals', '/blog'];
  for (const route of coreRoutes) {
    addEntry(route, today);
  }

  // 2. Categories
  for (const cat of categories || []) {
    if (!cat?.slug) continue;
    addEntry(`/category/${String(cat.slug).trim()}`, today);
  }

  // 3. Additional Collections (top-level offers/bestsellers/new-arrivals already added above)
  const topLevelCollectionSlugs = new Set(['offers', 'bestsellers', 'new-arrivals']);
  for (const coll of collections || []) {
    const slug = String(coll?.slug || '').trim();
    if (!slug || topLevelCollectionSlugs.has(slug.toLowerCase())) continue;
    addEntry(`/collection/${slug}`, today);
  }

  // 4. Active Products (exclude Draft/Archived if present)
  for (const prod of products || []) {
    const status = String(prod?.status || 'Active').trim().toLowerCase();
    if (status && status !== 'active') continue;
    const slug = String(prod?.slug || prod?.id || '').trim();
    if (!slug) continue;
    const prodMod = maxIsoDate(prod.updated_at, prod.created_at, productMinDate);
    addEntry(`/products/${slug}`, prodMod);
  }

  // 5. Published Blog Posts
  for (const blog of blogs || []) {
    if (blog?.is_published !== undefined && Number(blog.is_published) === 0) continue;
    const slug = String(blog?.slug || '').trim();
    if (!slug) continue;
    addEntry(`/blog/${slug}`, maxIsoDate(blog.updated_at, blog.created_at));
  }

  // 6. Published Custom CMS Pages (skip canonical aliases duplicated elsewhere)
  const ignoredPageSlugs = new Set(['blog', 'cancellation-policy', 'returns-refund', 'contact', 'about']);
  for (const pg of pages || []) {
    if (pg?.is_published !== undefined && Number(pg.is_published) === 0) continue;
    const slug = String(pg?.slug || '').trim();
    if (!slug || ignoredPageSlugs.has(slug.toLowerCase())) continue;
    addEntry(`/pages/${slug}`, maxIsoDate(pg.updated_at, pg.created_at));
  }

  // Ensure built-in fallback CMS pages referenced in Footer/navigation are present
  addEntry('/pages/faq', today);
  addEntry('/pages/track-order', today);

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  for (const item of entries) {
    xml += '  <url>\n';
    xml += `    <loc>${escapeXml(item.loc)}</loc>\n`;
    xml += `    <lastmod>${escapeXml(item.lastmod)}</lastmod>\n`;
    xml += '  </url>\n';
  }
  xml += '</urlset>\n';

  return { xml, count: entries.length };
}

module.exports = {
  DEFAULT_STOREFRONT_URL,
  CATALOG_SEO_BASELINE_DATE,
  escapeXml,
  toIsoDate,
  buildSitemapXml
};
