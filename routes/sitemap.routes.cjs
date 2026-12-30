const express = require('express');
const router = express.Router();
const { executeMySQL, getMySQLPool, db } = require('../config/database.cjs');
const { DEFAULT_STOREFRONT_URL, buildSitemapXml } = require('../utils/sitemapBuilder.cjs');

const STOREFRONT_URL = process.env.STOREFRONT_URL || DEFAULT_STOREFRONT_URL;

async function queryWithFallback(mysqlSql, sqliteSql = mysqlSql) {
  if (getMySQLPool()) {
    try {
      const rows = await executeMySQL(mysqlSql);
      return Array.isArray(rows) ? rows : [];
    } catch {
      if (sqliteSql !== mysqlSql) {
        try {
          const rows = await executeMySQL(sqliteSql);
          return Array.isArray(rows) ? rows : [];
        } catch {}
      }
      return [];
    }
  }
  try {
    const rows = db.prepare(mysqlSql).all();
    return Array.isArray(rows) ? rows : [];
  } catch {
    if (sqliteSql !== mysqlSql) {
      try {
        const rows = db.prepare(sqliteSql).all();
        return Array.isArray(rows) ? rows : [];
      } catch {}
    }
    return [];
  }
}

// Robots.txt Handler
router.get(['/robots.txt', '/api/robots.txt'], (req, res) => {
  res.type('text/plain');
  res.send(`# robots.txt for ValueLife Essentials (${STOREFRONT_URL})
User-agent: *
Allow: /
Disallow: /admin
Disallow: /admin/
Disallow: /api/
Disallow: /seo-pages/

# XML Sitemaps
Sitemap: ${STOREFRONT_URL}/sitemap.xml
`);
});

// Dynamic XML Sitemap Generator
router.get(['/sitemap.xml', '/api/sitemap.xml'], async (req, res) => {
  try {
    const [products, categories, collections, blogs, pages] = await Promise.all([
      queryWithFallback(
        "SELECT id, title, slug, status, created_at FROM products WHERE status = 'Active' OR status IS NULL ORDER BY id DESC",
        "SELECT id, title, slug, status, created_at FROM products WHERE status = 'Active' OR status IS NULL ORDER BY id DESC"
      ),
      queryWithFallback('SELECT id, name, slug FROM categories ORDER BY id ASC'),
      queryWithFallback('SELECT id, name, slug FROM collections ORDER BY id ASC'),
      queryWithFallback(
        'SELECT id, title, slug, is_published, created_at, updated_at FROM blog_posts WHERE is_published = 1 ORDER BY id DESC',
        'SELECT id, title, slug, is_published, created_at FROM blog_posts WHERE is_published = 1 ORDER BY id DESC'
      ),
      queryWithFallback(
        'SELECT id, title, slug, is_published, created_at FROM custom_pages WHERE is_published = 1 OR is_published IS NULL ORDER BY id ASC'
      )
    ]);

    const { xml } = buildSitemapXml({
      products,
      categories,
      collections,
      blogs,
      pages,
      storefrontUrl: STOREFRONT_URL
    });

    res.header('Content-Type', 'application/xml; charset=utf-8');
    res.header('Cache-Control', 'public, max-age=3600');
    res.send(xml);
  } catch (err) {
    console.error('Sitemap error:', err);
    res.status(500).send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>');
  }
});

module.exports = router;
