const express = require('express');
const router = express.Router();
const { db, executeMySQL } = require('../config/database.cjs');
const { requireAdminAuth } = require('../middleware/auth.cjs');

// GET All Published Pages
router.get(['/api/pages', '/api/admin/pages'], async (req, res) => {
  try {
    let rows = await executeMySQL('SELECT * FROM custom_pages ORDER BY title ASC');
    if (!rows || rows.length === 0) {
      rows = db.prepare('SELECT * FROM custom_pages ORDER BY title ASC').all() || [];
    }
    // Normalize content field
    rows = rows.map(r => ({
      ...r,
      content: r.content || r.content_html || ''
    }));
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET Page by Slug
router.get('/api/pages/:slug', async (req, res) => {
  try {
    let slug = (req.params.slug || '').trim().toLowerCase();
    if (slug === 'contact') slug = 'contact-us';
    if (slug === 'about') slug = 'about-us';
    if (slug === 'returns-refund' || slug === 'cancellation-policy' || slug === 'cancellation-and-refund' || slug === 'cancellation-and-refund-policy') slug = 'refund-policy';

    let pageData = null;
    let page = await executeMySQL('SELECT * FROM custom_pages WHERE slug = ?', [slug]);
    if (page && page.length > 0) {
      pageData = { ...page[0] };
    } else {
      const row = db.prepare('SELECT * FROM custom_pages WHERE slug = ?').get(slug);
      if (row) pageData = { ...row };
    }

    if (pageData) {
      if (!pageData.content && pageData.content_html) {
        pageData.content = pageData.content_html;
      }
    }

    // Fallback template content for core pages
    const fallbacks = {
      'about-us': {
        title: 'About ValueLife Essentials',
        content: `<h2>Pure Nature, Pure Health: The ValueLife Story</h2>
<p>ValueLife Essentials was founded with a single, clear objective: to bring honest, authentic, and certified natural wellness products into everyday Indian homes.</p>
<p>In a market flooded with artificial fillers, preservatives, and synthetics, we partner directly with certified ethical growers and producers across India. From single-origin cold-pressed oils and wild-harvested herbs to natural essentials, every product is rigorously lab-tested for chemical-free purity.</p>
<h3>Our Guiding Principles</h3>
<ul>
  <li><strong>100% Transparency:</strong> Zero hidden chemicals, heavy metals, or undisclosed synthetic compounds.</li>
  <li><strong>Direct Source Integrity:</strong> Ensuring fair prices for farmers and peak harvest freshness for you.</li>
  <li><strong>Accessible Wellness:</strong> High standard health essentials delivered affordably across all Indian pin codes.</li>
</ul>`
      },
      'contact-us': {
        title: 'Contact Us',
        content: `<h2>Get in Touch with ValueLife Essentials</h2>
<p>Have questions about your order, tracking, or natural wellness products? Our customer support desk is ready to help you every step of the way.</p>
<h3>Customer Support Contacts</h3>
<ul>
  <li><strong>Customer Care Email:</strong> <a href="mailto:valuelifesupport@gmail.com">valuelifesupport@gmail.com</a></li>
  <li><strong>Helpline Numbers:</strong> <a href="tel:${process.env.STORE_PHONE_RAW || '+917893100755'}">${process.env.STORE_PHONE || '+91 78931 00755'}</a></li>
  <li><strong>WhatsApp Support:</strong> <a href="https://wa.me/${process.env.STORE_WHATSAPP || '917893100755'}">${process.env.STORE_PHONE || '+91 78931 00755'}</a> (Mon-Sat, 9:00 AM - 7:00 PM IST)</li>
  <li><strong>Registered Office &amp; Dispatch:</strong> ${process.env.STORE_ADDRESS || 'Hyderabad, Telangana, India'}</li>
</ul>
<p>You can also send us a message using the inquiry form below, and we will get back to you within 24 hours.</p>`
      },
      'privacy-policy': {
        title: 'Privacy Policy',
        content: `<h2>ValueLife Essentials Privacy Commitment</h2>
<p>At ValueLife Essentials, your privacy is strictly respected. We collect your delivery details, contact numbers, and email solely to fulfill your orders and keep you informed about shipment status.</p>
<p>We do not sell, rent, or trade your personal information. All payment processing is handled through RBI-regulated, PCI-DSS Level 1 secure payment gateways with 256-bit encryption.</p>`
      },
      'terms-of-service': {
        title: 'Terms of Service',
        content: `<h2>Terms of Service</h2>
<p>By accessing and placing orders on ValueLife Essentials (valuelifeessentials.com), you agree to our standard terms and conditions.</p>
<p>All products offered on our platform comply with applicable Indian food safety and consumer standards. Prices are listed in INR (₹) inclusive of all taxes unless specified otherwise.</p>`
      },
      'shipping-policy': {
        title: 'Shipping & Delivery Policy',
        content: `<h2>Fast Pan-India Express Delivery</h2>
<p>We ship to 20,000+ pin codes across India with our trusted logistics partners (Bluedart, Delhivery, DTDC, India Post).</p>
<ul>
  <li><strong>Free Express Shipping:</strong> Available on all orders above ₹499.</li>
  <li><strong>Dispatch Time:</strong> Orders are verified and dispatched within 24 hours (Monday to Saturday).</li>
  <li><strong>Delivery Estimates:</strong> 2–4 business days for metro cities, 3–6 business days for rest of India.</li>
  <li><strong>Live Tracking:</strong> Real-time AWB tracking is shared via SMS and Email once your order is dispatched.</li>
</ul>`
      },
      'refund-policy': {
        title: 'Cancellation & Refund Policy',
        content: `<div class="space-y-8">
  <div class="bg-emerald-50 border border-emerald-200/80 rounded-2xl p-5 text-emerald-950 text-sm">
    <p class="font-medium">
      Welcome to <strong>Value Life Essentials</strong>. We take immense pride in delivering pure, authentic, and premium wellness products. Please review our comprehensive <strong>Cancellation, Return, and Refund Policy</strong> outlined below prior to placing orders on our website.
    </p>
  </div>

  <div class="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-4">
    <h2 class="text-xl font-extrabold text-slate-900 flex items-center gap-2 border-b border-slate-100 pb-3 font-['Outfit']">
      <span>📦</span> 1. Cancellation Policy
    </h2>

    <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
      <div class="bg-slate-50 border border-slate-200 p-4 rounded-xl space-y-2">
        <h3 class="text-sm font-bold text-slate-900 flex items-center gap-1.5">
          <span>💵</span> Cash on Delivery (COD) Orders
        </h3>
        <ul class="text-xs text-slate-600 space-y-1.5 list-disc pl-4">
          <li>You can cancel a Cash on Delivery order <strong>before the shipment is generated</strong>.</li>
          <li>Once the shipment has been generated, the order <strong>cannot be cancelled</strong> from your side.</li>
          <li>If the product is not shipped, the order will be <strong>automatically cancelled after 7 days</strong> from the date the order was placed.</li>
        </ul>
      </div>

      <div class="bg-slate-50 border border-slate-200 p-4 rounded-xl space-y-2">
        <h3 class="text-sm font-bold text-slate-900 flex items-center gap-1.5">
          <span>💳</span> Prepaid Orders
        </h3>
        <ul class="text-xs text-slate-600 space-y-1.5 list-disc pl-4">
          <li>Prepaid orders <strong>cannot be cancelled directly</strong> from your side.</li>
          <li>If you wish to cancel a prepaid order, please contact <strong>Value Life Essentials before the shipment is generated</strong>, normally within <strong>48 hours</strong> of placing the order.</li>
          <li>Once the product has been shipped, it <strong>cannot be cancelled</strong>.</li>
        </ul>
      </div>
    </div>

    <div class="bg-emerald-900/5 border border-emerald-600/20 p-3.5 rounded-xl flex flex-wrap items-center justify-between gap-3 text-xs">
      <div class="text-slate-700">
        <span class="font-bold text-slate-900">Need cancellation assistance?</span> Contact our customer support:
      </div>
      <div class="flex items-center gap-3 font-bold text-emerald-800">
        <span>📞 ${process.env.STORE_PHONE || '+91 78931 00755'}</span>
        <span>✉️ valuelifesupport@gmail.com</span>
      </div>
    </div>
  </div>

  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
    <div class="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-3">
      <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2 border-b pb-2 font-['Outfit']">
        <span>🌐</span> International Returns & Exchanges
      </h3>
      <div class="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900">
        <strong>Important Notice:</strong> Any exchange or return shall <strong>not be entertained</strong> for goods delivered outside India.
      </div>
    </div>

    <div class="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-3">
      <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2 border-b pb-2 font-['Outfit']">
        <span>🇮🇳</span> Exchange & Return Policy (Goods Delivered Within India)
      </h3>
      <ul class="text-xs text-slate-600 space-y-2 list-disc pl-4">
        <li>If you wish to request a return or exchange, you must inform us within <strong>3 days from the date of delivery</strong>, along with the reason for the return or exchange.</li>
        <li>Once the return or exchange request is approved, the customer will be required to send the product back to the address provided by Value Life Essentials in its <strong>original condition</strong>.</li>
        <li><strong>Return Shipping:</strong> The return shipping charges and any additional charges required to make the goods available at our location shall be borne by the customer.</li>
      </ul>
    </div>
  </div>

  <div class="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-4">
    <h2 class="text-xl font-extrabold text-slate-900 flex items-center gap-2 border-b border-slate-100 pb-3 font-['Outfit']">
      <span>✅</span> Eligible Reasons for Return or Exchange
    </h2>

    <p class="text-xs text-slate-600">Returns or exchanges will only be entertained in the following cases:</p>

    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
      <div class="p-3.5 bg-emerald-50/60 border border-emerald-200 rounded-xl text-xs space-y-1">
        <span class="font-extrabold text-emerald-950 block">1. Defective Product</span>
        <p class="text-slate-600">The product received is physically defective or damaged.</p>
      </div>
      <div class="p-3.5 bg-emerald-50/60 border border-emerald-200 rounded-xl text-xs space-y-1">
        <span class="font-extrabold text-emerald-950 block">2. Wrong Product Sent</span>
        <p class="text-slate-600">The wrong product was dispatched by our team.</p>
      </div>
      <div class="p-3.5 bg-emerald-50/60 border border-emerald-200 rounded-xl text-xs space-y-1">
        <span class="font-extrabold text-emerald-950 block">3. Mismatched Item</span>
        <p class="text-slate-600">A different product was received than the one ordered.</p>
      </div>
    </div>

    <div class="bg-amber-50 border-2 border-amber-300 rounded-xl p-4 text-xs space-y-2 text-amber-950">
      <div class="flex items-center gap-2 font-bold text-amber-900 text-sm">
        <span>📹</span> Mandatory 360-Degree Unboxing Video Proof Required
      </div>
      <p class="leading-relaxed">
        For any claim related to a defective or wrong product, a <strong>complete 360-degree unboxing video</strong> is strictly required as proof (showing parcel label and opening).
      </p>
      <p class="text-[11px] text-amber-800 italic pt-1 border-t border-amber-200">
        * Please note that minor issues such as loose threads, minor misprints, smudges, or minor stains will not be considered as damage or a manufacturing defect.
      </p>
    </div>
  </div>

  <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
    <div class="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-2">
      <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2 border-b pb-2 font-['Outfit']">
        <span>🔍</span> Return / Refund Approval
      </h3>
      <p class="text-xs text-slate-600 leading-relaxed">
        After receiving and inspecting the returned product, the customer will be notified regarding the approval of the exchange or refund.
      </p>
    </div>

    <div class="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm space-y-2">
      <h3 class="text-sm font-bold text-slate-900 flex items-center gap-2 border-b pb-2 font-['Outfit']">
        <span>💳</span> Refund Policy
      </h3>
      <p class="text-xs text-slate-600 leading-relaxed">
        If a refund is approved, it will be processed through the <strong>online payment mode</strong> within <strong>10-15 working days</strong> from the date of refund approval.
      </p>
    </div>
  </div>

  <div class="bg-slate-900 text-white rounded-2xl p-6 shadow-md flex flex-wrap justify-between items-center gap-4">
    <div>
      <h3 class="font-extrabold text-base font-['Outfit'] flex items-center gap-2">
        <span>🤝</span> Value Life Essentials Customer Support
      </h3>
      <p class="text-xs text-slate-400 mt-1">Dedicated customer satisfaction and assistance.</p>
    </div>
    <div class="text-xs text-left sm:text-right space-y-1">
      <div class="font-bold text-emerald-400">📞 ${process.env.STORE_PHONE || '+91 78931 00755'}</div>
      <div class="text-slate-300">✉️ valuelifesupport@gmail.com</div>
      <div class="text-[10px] text-slate-500">Mon - Sat: 9:00 AM - 7:00 PM IST</div>
    </div>
  </div>
</div>`
      },
      'faq': {
        title: 'Frequently Asked Questions (FAQ)',
        content: `<h2>Frequently Asked Questions</h2>
<p>Find answers to common questions about our products, shipping, and payment options.</p>
<ul>
  <li><strong>Are ValueLife products 100% natural?</strong> Yes, all products are natural, lab-tested, and free of synthetic toxins.</li>
  <li><strong>Do you offer Cash on Delivery (COD)?</strong> Yes, COD is available across most Indian postal pin codes.</li>
  <li><strong>How do I track my order?</strong> Use the <a href="/pages/track-order">Track Order</a> page or contact us on WhatsApp at ${process.env.STORE_PHONE || '+91 78931 00755'} with your Order ID.</li>
</ul>`
      },
      'track-order': {
        title: 'Track Your Order',
        content: `<h2>Real-Time Order &amp; Shipment Tracking</h2>
<p>Every order placed on ValueLife Essentials is dispatched from our central fulfillment hub in Hyderabad with live courier tracking (Delhivery, Bluedart, DTDC, India Post via Shiprocket).</p>
<h3>How to Check Your Order Status</h3>
<ul>
  <li><strong>Registered Account Tracking:</strong> Sign in to <a href="/account">My Account &amp; Orders</a> using your mobile number or email to view live order status, AWB tracking numbers, and tax invoices.</li>
  <li><strong>SMS &amp; WhatsApp Updates:</strong> Tracking links are sent automatically via SMS and WhatsApp as soon as your shipment is picked up.</li>
  <li><strong>Need Help?</strong> Contact support with your Order ID on WhatsApp at <a href="https://wa.me/${process.env.STORE_WHATSAPP || '917893100755'}">${process.env.STORE_PHONE || '+91 78931 00755'}</a> or email <a href="mailto:valuelifesupport@gmail.com">valuelifesupport@gmail.com</a>.</li>
</ul>`
      }
    };

    if (pageData && (pageData.content || pageData.content_html)) {
      return res.json({
        ...pageData,
        content: pageData.content || pageData.content_html
      });
    }

    if (fallbacks[slug]) {
      return res.json({
        id: pageData ? pageData.id : 0,
        slug,
        title: pageData ? pageData.title : fallbacks[slug].title,
        content: fallbacks[slug].content,
        content_html: fallbacks[slug].content,
        is_published: 1,
        seo_title: `${fallbacks[slug].title} - ValueLife Essentials`,
        seo_description: `ValueLife Essentials ${fallbacks[slug].title}. 100% pure, natural essentials in India.`
      });
    }

    if (pageData) return res.json(pageData);
    res.status(404).json({ error: 'Page not found' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST Submit Contact Inquiry
router.post('/api/contact', async (req, res) => {
  try {
    const { name, email, phone, subject, message } = req.body;
    if (!name || !email || !message) {
      return res.status(400).json({ error: 'Name, email, and message are required' });
    }

    // Ensure contact_inquiries table exists
    try {
      await executeMySQL(`
        CREATE TABLE IF NOT EXISTS contact_inquiries (
          id INT AUTO_INCREMENT PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          email VARCHAR(255) NOT NULL,
          phone VARCHAR(50),
          subject VARCHAR(255),
          message TEXT NOT NULL,
          status VARCHAR(50) DEFAULT 'NEW',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
    } catch (e) {}

    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS contact_inquiries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          email TEXT NOT NULL,
          phone TEXT,
          subject TEXT,
          message TEXT NOT NULL,
          status TEXT DEFAULT 'NEW',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
    } catch (e) {}

    let inquiryId = Date.now();
    try {
      const myRes = await executeMySQL(
        'INSERT INTO contact_inquiries (name, email, phone, subject, message, status) VALUES (?, ?, ?, ?, ?, ?)',
        [name, email, phone || '', subject || 'Website Inquiry', message, 'NEW']
      );
      if (myRes && myRes.insertId) inquiryId = myRes.insertId;
    } catch (err) {
      console.warn('MySQL inquiry save warning:', err.message);
    }

    try {
      db.prepare(
        'INSERT INTO contact_inquiries (name, email, phone, subject, message, status) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(name, email, phone || '', subject || 'Website Inquiry', message, 'NEW');
    } catch (err) {
      console.warn('SQLite inquiry save warning:', err.message);
    }

    res.json({
      success: true,
      inquiryId,
      message: 'Thank you! Your message has been received. Our support team will get back to you within 24 hours.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET Admin Inquiries List
router.get('/api/admin/inquiries', requireAdminAuth, async (req, res) => {
  try {
    let rows = await executeMySQL('SELECT * FROM contact_inquiries ORDER BY created_at DESC LIMIT 100');
    if (!rows || rows.length === 0) {
      try {
        rows = db.prepare('SELECT * FROM contact_inquiries ORDER BY created_at DESC LIMIT 100').all() || [];
      } catch (e) {
        rows = [];
      }
    }
    res.json(rows || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function generateSlug(text) {
  return String(text || '').toLowerCase().trim()
    .replace(/^(https?:\/\/[^\/]+)?\/?(pages\/)?/i, '')
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/(^-|-$)+/g, '');
}

// POST Create Custom Page
router.post(['/api/admin/pages', '/api/pages'], requireAdminAuth, async (req, res) => {
  try {
    const { title, slug, content } = req.body;
    if (!title || !slug) return res.status(400).json({ error: 'Title and slug are required' });

    const cleanSlug = generateSlug(slug);
    const is_published = req.body.status !== undefined 
      ? (String(req.body.status).toUpperCase() === 'PUBLISHED' ? 1 : 0)
      : (req.body.is_published !== undefined ? (req.body.is_published ? 1 : 0) : 1);

    const seo_title = req.body.seo_title !== undefined 
      ? String(req.body.seo_title).trim() 
      : (req.body.meta_title !== undefined ? String(req.body.meta_title).trim() : '');

    const seo_description = req.body.seo_description !== undefined 
      ? String(req.body.seo_description).trim() 
      : (req.body.meta_description !== undefined ? String(req.body.meta_description).trim() : '');

    const myRes = await executeMySQL(
      'INSERT INTO custom_pages (title, slug, content_html, is_published, seo_title, seo_description) VALUES (?, ?, ?, ?, ?, ?)',
      [title, cleanSlug, content || '', is_published, seo_title, seo_description]
    );
    const newId = myRes ? myRes.insertId : Date.now();

    try {
      db.prepare('INSERT OR REPLACE INTO custom_pages (id, title, slug, content, is_published, seo_title, seo_description) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(newId, title, cleanSlug, content || '', is_published, seo_title, seo_description);
    } catch (e) {}

    res.json({ id: newId, title, slug: cleanSlug, is_published, seo_title, seo_description });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT Update Custom Page
router.put(['/api/admin/pages/:id', '/api/pages/:id'], requireAdminAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const { title, slug, content } = req.body;

    const is_published = req.body.status !== undefined 
      ? (String(req.body.status).toUpperCase() === 'PUBLISHED' ? 1 : 0)
      : (req.body.is_published !== undefined ? (req.body.is_published ? 1 : 0) : undefined);

    const hasSeoTitle = req.body.seo_title !== undefined || req.body.meta_title !== undefined;
    const seo_title = hasSeoTitle 
      ? (req.body.seo_title !== undefined ? String(req.body.seo_title).trim() : String(req.body.meta_title || '').trim())
      : null;

    const hasSeoDesc = req.body.seo_description !== undefined || req.body.meta_description !== undefined;
    const seo_description = hasSeoDesc 
      ? (req.body.seo_description !== undefined ? String(req.body.seo_description).trim() : String(req.body.meta_description || '').trim())
      : null;

    const cleanSlug = slug !== undefined && slug !== null && String(slug).trim() !== '' ? generateSlug(slug) : undefined;

    await executeMySQL(
      `UPDATE custom_pages SET
        title = COALESCE(?, title),
        slug = COALESCE(?, slug),
        content_html = COALESCE(?, content_html),
        is_published = COALESCE(?, is_published),
        seo_title = CASE WHEN ? = 1 THEN ? ELSE seo_title END,
        seo_description = CASE WHEN ? = 1 THEN ? ELSE seo_description END
      WHERE id = ?`,
      [
        title, cleanSlug, content,
        is_published !== undefined ? is_published : null,
        hasSeoTitle ? 1 : 0, seo_title,
        hasSeoDesc ? 1 : 0, seo_description,
        id
      ]
    );

    try {
      db.prepare(
        `UPDATE custom_pages SET
          title = COALESCE(?, title),
          slug = COALESCE(?, slug),
          content = COALESCE(?, content),
          is_published = COALESCE(?, is_published),
          seo_title = CASE WHEN ? = 1 THEN ? ELSE seo_title END,
          seo_description = CASE WHEN ? = 1 THEN ? ELSE seo_description END
        WHERE id = ?`
      ).run(
        title, cleanSlug, content,
        is_published !== undefined ? is_published : null,
        hasSeoTitle ? 1 : 0, seo_title,
        hasSeoDesc ? 1 : 0, seo_description,
        id
      );
    } catch (e) {}

    res.json({ success: true, id, message: 'Custom page updated successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE Custom Page
router.delete(['/api/admin/pages/:id', '/api/pages/:id'], requireAdminAuth, async (req, res) => {
  try {
    const id = req.params.id;
    await executeMySQL('DELETE FROM custom_pages WHERE id = ?', [id]);
    try {
      db.prepare('DELETE FROM custom_pages WHERE id = ?').run(id);
    } catch (e) {}
    res.json({ success: true, message: 'Page deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
