'use strict';
/**
 * [اسم المنصة] — منصة إدارة المطاعم عبر QR
 * خادم Node.js باستخدام الوحدات المدمجة فقط (لا اعتماديات خارجية).
 * يخدم الملفات الثابتة من public/ ويعمل كوكيل لقاعدة البيانات:
 * كل البيانات (مطاعم، قائمة، إضافات، طلبات) تُقرأ وتُكتب في Supabase
 * عبر Supabase REST API باستخدام fetch المدمج.
 *
 * لا توجد أي بيانات تجريبية أو مخزّنة في الذاكرة: إن لم تكن قاعدة
 * البيانات مُهيأة، ترجع نقاط /api حالة فارغة واضحة (configured:false)
 * وتعرض الواجهة رسالة إعداد بدل أي بيانات وهمية.
 *
 * الروابط نظيفة بدون ‎.html: /admin و /manager و /menu و /kitchen
 * و /waiter (وأي طلب ‎.html يُحوَّل 301 للرابط النظيف).
 * رفع صور المنتجات: POST /api/upload (multipart، ملف image واحد)
 * يُحفظ في public/uploads/ ويُعرض كملف ثابت.
 *
 * التشغيل: node server.js   — المنفذ من PORT أو 3000
 * الإعداد: انسخ .env.example إلى .env واملأ SUPABASE_URL
 * و SUPABASE_ANON_KEY و SUPABASE_SERVICE_ROLE_KEY.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

// قراءة .env إن وجد (بدون مكتبات خارجية)
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
})();

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
// الخادم يستخدم مفتاح الخدمة عند توفره (يتجاوز RLS)، وإلا المفتاح العام.
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const SB_CONFIGURED = Boolean(SUPABASE_URL && SUPABASE_KEY);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// --- رفع الصور (multipart/form-data) بدون مكتبات ---
const UPLOAD_DIR = path.join(PUBLIC_DIR, 'uploads');
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5MB
const ALLOWED_UPLOAD = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflowed = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { overflowed = true; return; } // نتجاهل الباقي دون تدمير الاتصال ليصل الرد للعميل
      chunks.push(c);
    });
    req.on('end', () => {
      if (overflowed) return reject(new Error('الملف أكبر من الحد المسموح (5MB)'));
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'image')).replace(/[^A-Za-z0-9._-]/g, '_').slice(-100) || 'image';
  return base;
}

// يفك multipart/form-data يدويًا ويعيد أول ملف باسم الحقل المطلوب
function parseMultipartFile(buffer, boundary, fieldName) {
  const sep = Buffer.from('--' + boundary);
  const marks = [];
  let start = 0;
  while (true) {
    const idx = buffer.indexOf(sep, start);
    if (idx === -1) break;
    marks.push(idx);
    start = idx + sep.length;
    if (buffer[start] === 45 && buffer[start + 1] === 45) break; // -- النهائية
  }
  for (let i = 0; i + 1 < marks.length; i++) {
    let chunk = buffer.subarray(marks[i] + sep.length, marks[i + 1]);
    if (chunk[0] === 13 && chunk[1] === 10) chunk = chunk.subarray(2); // CRLF بعد الحد
    if (chunk.length >= 2 && chunk[chunk.length - 2] === 13 && chunk[chunk.length - 1] === 10) chunk = chunk.subarray(0, chunk.length - 2);
    const headerEnd = chunk.indexOf(Buffer.from('\r\n\r\n'));
    if (headerEnd === -1) continue;
    const headers = chunk.subarray(0, headerEnd).toString('utf8');
    const data = chunk.subarray(headerEnd + 4);
    const nameMatch = headers.match(/name="([^"]*)"/);
    if (!nameMatch || nameMatch[1] !== fieldName) continue;
    const fileMatch = headers.match(/filename="([^"]*)"/);
    const typeMatch = headers.match(/Content-Type:\s*([^\r\n]+)/i);
    return {
      filename: fileMatch ? fileMatch[1] : '',
      contentType: typeMatch ? typeMatch[1].trim().toLowerCase() : '',
      data,
    };
  }
  return null;
}

// --- Supabase REST ---
// path مثل 'restaurants?select=*&order=created_at.asc'
// تعيد مصفوفة الصفوف، أو ترمي خطأً برسالة واضحة.
async function sb(path, options) {
  if (!SB_CONFIGURED) throw new Error('Supabase غير مُهيأ — املأ SUPABASE_URL والمفاتيح في .env');
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, Object.assign({
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: 'Bearer ' + SUPABASE_KEY,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
  }, options || {}));
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (e) { body = text; }
  if (!res.ok) {
    const msg = (body && (body.message || body.error)) || ('Supabase error ' + res.status);
    throw new Error(String(msg));
  }
  return body;
}
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

// تحويل صفوف Supabase إلى الشكل الذي تستخدمه الواجهات
function mapRestaurant(r, tables) {
  return {
    id: r.id, name: r.name, description: r.description || '',
    phone: r.phone || '', address: r.address || '',
    isActive: r.is_active !== false,
    tables: (tables || []).filter((t) => t.restaurant_id === r.id).map((t) => t.table_number),
    createdAt: r.created_at,
  };
}
function mapMenuItem(it, addons) {
  return {
    id: it.id, category: it.category_id, name: it.name,
    desc: it.description || '', price: num(it.price),
    imageUrl: it.image_url || '',
    addons: (addons || []).filter((a) => a.menu_item_id === it.id && a.is_active !== false)
      .map((a) => ({ id: a.id, name: a.name, price: num(a.price) })),
  };
}
function mapOrder(o, items, itemAddons) {
  return {
    id: o.id, restaurantId: o.restaurant_id, table: o.table_number,
    status: o.status, total: num(o.total), note: o.note || '',
    createdAt: o.created_at, updatedAt: o.updated_at,
    items: (items || []).filter((i) => i.order_id === o.id).map((i) => ({
      id: i.id, menuItemId: i.menu_item_id, name: i.name,
      price: num(i.price), basePrice: num(i.price),
      qty: i.quantity || 1,
      addons: (itemAddons || []).filter((a) => a.order_item_id === i.id)
        .map((a) => ({ id: a.addon_id, name: a.addon_name, price: num(a.price) })),
    })),
  };
}

function serveStatic(req, res, pathname) {
  // روابط نظيفة: /admin -> public/admin.html وهكذا
  const CLEAN = {
    '/': 'index.html', '/admin': 'admin.html', '/manager': 'manager.html',
    '/menu': 'menu.html', '/kitchen': 'kitchen.html', '/waiter': 'waiter.html',
  };
  let rel = CLEAN[pathname] || (pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
  rel = decodeURIComponent(rel);
  const filePath = path.join(PUBLIC_DIR, rel);
  // منع الخروج من مجلد public
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('الصفحة غير موجودة — 404');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    // --- حالة الإعداد والصحة ---
    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, { supabaseConfigured: SB_CONFIGURED });
    }
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'saas-restaurant-platform', supabaseConfigured: SB_CONFIGURED, time: new Date().toISOString() });
    }

    // --- المطاعم ---
    if (pathname === '/api/restaurants') {
      if (req.method === 'GET') {
        if (!SB_CONFIGURED) return sendJson(res, 200, { configured: false, restaurants: [] });
        const rows = await sb('restaurants?select=*&order=created_at.asc');
        const tables = await sb('tables?select=restaurant_id,table_number&order=table_number.asc');
        return sendJson(res, 200, { configured: true, restaurants: rows.map((r) => mapRestaurant(r, tables)) });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (!body.name) return sendJson(res, 400, { error: 'اسم المطعم مطلوب' });
        const rows = await sb('restaurants', {
          method: 'POST',
          body: JSON.stringify({ name: body.name, description: body.description || null, phone: body.phone || null, address: body.address || null }),
        });
        return sendJson(res, 201, mapRestaurant(rows[0], []));
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    const restMatch = pathname.match(/^\/api\/restaurants\/([^/]+)$/);
    if (restMatch && req.method === 'PATCH') {
      const body = await readBody(req);
      const patch = {};
      if (body.is_active !== undefined) patch.is_active = body.is_active;
      if (body.name !== undefined) patch.name = body.name;
      if (body.description !== undefined) patch.description = body.description;
      const rows = await sb(`restaurants?id=eq.${encodeURIComponent(restMatch[1])}`, { method: 'PATCH', body: JSON.stringify(patch) });
      if (!rows.length) return sendJson(res, 404, { error: 'Restaurant not found' });
      return sendJson(res, 200, mapRestaurant(rows[0], []));
    }

    // --- الطاولات ---
    if (pathname === '/api/tables') {
      if (req.method === 'GET') {
        const restaurant = url.searchParams.get('restaurant');
        if (!SB_CONFIGURED) return sendJson(res, 200, { configured: false, tables: [] });
        const q = restaurant ? `tables?select=*&restaurant_id=eq.${encodeURIComponent(restaurant)}&order=table_number.asc` : 'tables?select=*&order=table_number.asc';
        const rows = await sb(q);
        return sendJson(res, 200, { configured: true, tables: rows.map((t) => ({ id: t.id, restaurantId: t.restaurant_id, tableNumber: t.table_number, isActive: t.is_active !== false })) });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const rows = await sb('tables', {
          method: 'POST',
          body: JSON.stringify({ restaurant_id: body.restaurantId, table_number: Number(body.tableNumber) || 1 }),
        });
        return sendJson(res, 201, rows[0]);
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    // --- القائمة (تصنيفات + أصناف + إضافات من menu_item_addons) ---
    if (pathname === '/api/menu' && req.method === 'GET') {
      const restaurant = url.searchParams.get('restaurant');
      if (!SB_CONFIGURED || !restaurant) {
        return sendJson(res, 200, { configured: SB_CONFIGURED, categories: [], items: [] });
      }
      const [cats, items, addons] = await Promise.all([
        sb(`menu_categories?select=*&restaurant_id=eq.${encodeURIComponent(restaurant)}&order=sort_order.asc,created_at.asc`),
        sb(`menu_items?select=*&restaurant_id=eq.${encodeURIComponent(restaurant)}&order=created_at.asc`),
        sb(`menu_item_addons?select=*&restaurant_id=eq.${encodeURIComponent(restaurant)}&order=created_at.asc`),
      ]);
      return sendJson(res, 200, {
        configured: true,
        categories: cats.map((c) => ({ id: c.id, name: c.name })),
        items: items.map((it) => mapMenuItem(it, addons)),
      });
    }
    if (pathname === '/api/menu/categories' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: 'اسم التصنيف مطلوب' });
      const rows = await sb('menu_categories', {
        method: 'POST',
        body: JSON.stringify({ restaurant_id: body.restaurantId, name: body.name }),
      });
      return sendJson(res, 201, { id: rows[0].id, name: rows[0].name });
    }
    if (pathname === '/api/menu/items' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: 'اسم الصنف مطلوب' });
      const rows = await sb('menu_items', {
        method: 'POST',
        body: JSON.stringify({
          restaurant_id: body.restaurantId, category_id: body.categoryId || null,
          name: body.name, description: body.description || null, price: Number(body.price) || 0,
          image_url: (body.imageUrl || body.image_url || '').trim() || null,
        }),
      });
      const item = mapMenuItem(rows[0], []);
      // إضافات الصنف الجديد (إن وُجدت) تُحفظ في menu_item_addons
      if (Array.isArray(body.addons) && body.addons.length) {
        const inserted = await sb('menu_item_addons', {
          method: 'POST',
          body: JSON.stringify(body.addons.map((a) => ({
            menu_item_id: item.id, restaurant_id: body.restaurantId, name: a.name, price: Number(a.price) || 0,
          }))),
        });
        item.addons = inserted.map((a) => ({ id: a.id, name: a.name, price: num(a.price) }));
      }
      return sendJson(res, 201, item);
    }
    const delItemMatch = pathname.match(/^\/api\/menu\/items\/([^/]+)$/);
    if (delItemMatch && req.method === 'DELETE') {
      await sb(`menu_items?id=eq.${encodeURIComponent(delItemMatch[1])}`, { method: 'DELETE' });
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/menu/addons' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: 'اسم الإضافة مطلوب' });
      const rows = await sb('menu_item_addons', {
        method: 'POST',
        body: JSON.stringify({
          menu_item_id: body.menuItemId, restaurant_id: body.restaurantId,
          name: body.name, price: Number(body.price) || 0,
        }),
      });
      return sendJson(res, 201, { id: rows[0].id, name: rows[0].name, price: num(rows[0].price) });
    }
    const delAddonMatch = pathname.match(/^\/api\/menu\/addons\/([^/]+)$/);
    if (delAddonMatch && req.method === 'DELETE') {
      await sb(`menu_item_addons?id=eq.${encodeURIComponent(delAddonMatch[1])}`, { method: 'DELETE' });
      return sendJson(res, 200, { ok: true });
    }

    // --- الطلبات ---
    if (pathname === '/api/orders') {
      if (req.method === 'GET') {
        const restaurant = url.searchParams.get('restaurant');
        const status = url.searchParams.get('status');
        if (!SB_CONFIGURED) return sendJson(res, 200, []);
        let q = 'orders?select=*&order=created_at.desc&limit=200';
        if (restaurant) q += `&restaurant_id=eq.${encodeURIComponent(restaurant)}`;
        if (status) q += `&status=eq.${encodeURIComponent(status)}`;
        const rows = await sb(q);
        if (!rows.length) return sendJson(res, 200, []);
        const ids = rows.map((o) => o.id).join(',');
        const items = await sb(`order_items?select=*&order_id=in.(${ids})`);
        const itemIds = items.map((i) => i.id).join(',');
        const itemAddons = itemIds ? await sb(`order_item_addons?select=*&order_item_id=in.(${itemIds})`) : [];
        return sendJson(res, 200, rows.map((o) => mapOrder(o, items, itemAddons)));
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const items = Array.isArray(body.items) ? body.items : [];
        if (!items.length || items.length > 50) return sendJson(res, 400, { error: 'الطلب فارغ أو أكبر من الحد المسموح — أضف من صنف إلى 50 صنفًا' });
        // لا نثق بأي اسم أو سعر يرسله المتصفح: الخادم يقرأ الأصناف
        // والإضافات من قاعدة البيانات ويحسب الإجمالي من أسعارها الحقيقية،
        // حتى لا يستطيع العميل تعديل السعر قبل إرسال الطلب.
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const restaurantId = String(body.restaurantId || '');
        const tableNumber = Number(body.table);
        if (!UUID_RE.test(restaurantId)) return sendJson(res, 400, { error: 'المطعم غير صحيح' });
        if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 10000) {
          return sendJson(res, 400, { error: 'رقم الطاولة غير صحيح' });
        }
        for (const it of items) {
          const qty = Number(it.qty);
          const addonIds = Array.isArray(it.addons) ? it.addons.map((a) => String((a && a.id) || '')) : [];
          if (!UUID_RE.test(String(it.menuItemId || '')) || !Number.isInteger(qty) || qty < 1 || qty > 99
              || addonIds.length > 20 || addonIds.some((id) => !UUID_RE.test(id))
              || new Set(addonIds).size !== addonIds.length) {
            return sendJson(res, 400, { error: 'بيانات أحد أصناف الطلب غير صحيحة' });
          }
          it._qty = qty;
          it._addonIds = addonIds;
        }
        const restaurants = await sb(`restaurants?select=id,is_active&id=eq.${restaurantId}`);
        if (!restaurants.length || restaurants[0].is_active === false) {
          return sendJson(res, 400, { error: 'المطعم غير موجود أو غير مفعّل' });
        }
        const menuItemIds = [...new Set(items.map((it) => String(it.menuItemId)))];
        const menuRows = await sb(
          `menu_items?select=id,restaurant_id,name,price,is_available&id=in.(${menuItemIds.join(',')})&restaurant_id=eq.${restaurantId}`
        );
        const menuById = new Map(menuRows.map((r) => [r.id, r]));
        const addonIdsAll = [...new Set(items.flatMap((it) => it._addonIds))];
        const addonRowsDb = addonIdsAll.length ? await sb(
          `menu_item_addons?select=id,menu_item_id,restaurant_id,name,price,is_active&id=in.(${addonIdsAll.join(',')})&restaurant_id=eq.${restaurantId}`
        ) : [];
        const addonById = new Map(addonRowsDb.map((r) => [r.id, r]));
        let total = 0;
        for (const it of items) {
          const menuItem = menuById.get(String(it.menuItemId));
          if (!menuItem || menuItem.is_available === false || !(num(menuItem.price) >= 0)) {
            return sendJson(res, 400, { error: 'أحد الأصناف غير متاح في هذا المطعم' });
          }
          it._db = menuItem;
          it._addonsDb = [];
          let unitPrice = num(menuItem.price);
          for (const addonId of it._addonIds) {
            const addon = addonById.get(addonId);
            if (!addon || addon.menu_item_id !== menuItem.id || addon.is_active === false || !(num(addon.price) >= 0)) {
              return sendJson(res, 400, { error: 'إحدى الإضافات غير متاحة لهذا الصنف' });
            }
            it._addonsDb.push(addon);
            unitPrice += num(addon.price);
          }
          it._unitPrice = unitPrice;
          total += unitPrice * it._qty;
        }
        total = Math.round(total * 100) / 100;
        const orderRows = await sb('orders', {
          method: 'POST',
          body: JSON.stringify({
            restaurant_id: restaurantId, table_number: tableNumber,
            status: 'new', total, note: String(body.note || '').trim().slice(0, 500),
          }),
        });
        const order = orderRows[0];
        const itemRows = await sb('order_items', {
          method: 'POST',
          body: JSON.stringify(items.map((it) => ({
            order_id: order.id, restaurant_id: restaurantId,
            menu_item_id: it._db.id, name: it._db.name,
            price: Math.round(it._unitPrice * 100) / 100,
            quantity: it._qty,
          }))),
        });
        // إضافات كل صنف تُحفظ في order_item_addons (نسخة بالاسم والسعر وقت الطلب)
        const addonRows = [];
        for (let k = 0; k < items.length; k++) {
          for (const a of items[k]._addonsDb) {
            addonRows.push({
              order_item_id: itemRows[k].id, addon_id: a.id,
              addon_name: a.name, price: num(a.price),
            });
          }
        }
        if (addonRows.length) await sb('order_item_addons', { method: 'POST', body: JSON.stringify(addonRows) });
        const fresh = await sb(`orders?select=*&id=eq.${order.id}`);
        const freshItems = await sb(`order_items?select=*&order_id=eq.${order.id}`);
        const freshAddons = freshItems.length
          ? await sb(`order_item_addons?select=*&order_item_id=in.(${freshItems.map((i) => i.id).join(',')})`)
          : [];
        return sendJson(res, 201, mapOrder(fresh[0], freshItems, freshAddons));
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
    if (orderMatch && req.method === 'PATCH') {
      const body = await readBody(req);
      const allowed = ['new', 'ready', 'served'];
      if (!body.status || !allowed.includes(body.status)) return sendJson(res, 400, { error: 'Invalid status' });
      const rows = await sb(`orders?id=eq.${encodeURIComponent(orderMatch[1])}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: body.status, updated_at: new Date().toISOString() }),
      });
      if (!rows.length) return sendJson(res, 404, { error: 'Order not found' });
      return sendJson(res, 200, { id: rows[0].id, status: rows[0].status });
    }

    // --- رفع صورة منتج: POST /api/upload (ملف واحد باسم الحقل image) ---
    // يُقبل فقط jpg/jpeg/png/webp/gif وبحد أقصى 5MB، ويُحفظ باسم فريد
    // في public/uploads/، ويُرجع رابطها. الصور المرفوعة بيانات تشغيلية
    // وقت التشغيل فقط، وليست ملفات ريبو (راجع .gitignore).
    if (pathname === '/api/upload' && req.method === 'POST') {
      const ct = req.headers['content-type'] || '';
      const m = ct.match(/multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
      if (!m) return sendJson(res, 400, { error: 'يُقبل فقط multipart/form-data' });
      // رفض سريع للملفات الكبيرة قبل قراءة الجسم (curl يرسل Content-Length)
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > MAX_UPLOAD_BYTES + 1024 * 1024) return sendJson(res, 413, { error: 'الملف أكبر من الحد المسموح (5MB)' });
      const boundary = (m[1] || m[2]).trim();
      let raw;
      try { raw = await readRawBody(req, MAX_UPLOAD_BYTES + 1024 * 1024); }
      catch (e) { return sendJson(res, 413, { error: e.message }); }
      const file = parseMultipartFile(raw, boundary, 'image');
      if (!file || !file.filename) return sendJson(res, 400, { error: 'اختر ملف صورة (حقل image)' });
      if (file.data.length > MAX_UPLOAD_BYTES) return sendJson(res, 413, { error: 'الملف أكبر من الحد المسموح (5MB)' });
      const ext = path.extname(sanitizeFilename(file.filename)).toLowerCase();
      if (!ALLOWED_UPLOAD[ext] || !file.contentType.startsWith('image/')) {
        return sendJson(res, 400, { error: 'نوع الصورة غير مسموح — المسموح: jpg و jpeg و png و webp و gif' });
      }
      const unique = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + ext;
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_DIR, unique), file.data);
      return sendJson(res, 201, { ok: true, url: '/uploads/' + unique, filename: unique, size: file.data.length, contentType: ALLOWED_UPLOAD[ext] });
    }
  } catch (e) {
    return sendJson(res, 502, { error: e.message || 'Supabase error' });
  }

  // --- روابط نظيفة: /admin.html -> 301 إلى /admin (مع الحفاظ على query string) ---
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.endsWith('.html')) {
    const clean = pathname === '/index.html' ? '/' : pathname.slice(0, -5);
    if (['/', '/admin', '/manager', '/menu', '/kitchen', '/waiter'].includes(clean)) {
      res.writeHead(301, { Location: clean + url.search });
      return res.end();
    }
  }

  // --- Static ---
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
  res.writeHead(405); res.end('Method not allowed');
});

server.listen(PORT, () => {
  console.log('[اسم المنصة] يعمل على http://localhost:' + PORT);
  console.log('Supabase: ' + (SB_CONFIGURED ? 'مُهيأ' : 'غير مُهيأ — راجع .env.example و README.md'));
});
