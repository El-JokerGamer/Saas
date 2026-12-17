'use strict';
/**
 * [اسم المنصة] — منصة إدارة المطاعم عبر QR
 * خادم Node.js باستخدام الوحدات المدمجة فقط (لا اعتماديات خارجية).
 * يخدم الملفات الثابتة من public/ ويقرأ ويكتب كل البيانات (مطاعم،
 * قائمة، إضافات، طلبات، حسابات طاقم) في قاعدة SQLite:
 * - على Cloudflare Workers: قاعدة D1 عبر الربط DB (env.DB).
 * - محليًا (node server.js): ملف SQLite عبر node:sqlite المدمج
 *   (DATABASE_PATH أو data.db بجانب server.js)، ويُطبَّق db/schema.sql
 *   تلقائيًا عند أول تشغيل.
 * طبقة وصول رفيعة (dbAll/dbRun/dbBatch) تخفي الفرق بين البيئتين.
 *
 * لا توجد أي بيانات تجريبية: قاعدة جديدة فارغة تمامًا حتى يضيف المشرف
 * العام أول مطعم وحساب مديره من صفحة /admin.
 *
 * تسجيل الدخول (Auth):
 * - المشرف العام (Super Admin) من متغيرات البيئة ADMIN_USERNAME
 *   و ADMIN_PASSWORD (لا صف له في قاعدة البيانات).
 * - مدير المطعم والمطبخ والنادل حسابات في جدول staff (username +
 *   password_hash بـ scrypt مع salt)، كل حساب مرتبط بـ restaurant_id
 *   والخادم يفرض العزل بين المطاعم في كل مسار محمي (لا RLS في SQLite).
 * - الجلسة كوكي httpOnly موقعة بـ HMAC (SESSION_SECRET) لمدة 12 ساعة.
 * - صفحات ومسارات الإدارة/المدير/المطبخ/النادل محمية حسب الدور؛
 *   مسارات العميل (عرض القائمة، إنشاء طلب، تتبع طلب طاولته) عامة.
 *
 * الروابط نظيفة بدون ‎.html: /admin و /manager و /menu و /kitchen
 * و /waiter و /login (وأي طلب ‎.html يُحوَّل 301 للرابط النظيف).
 * رفع صور المنتجات: POST /api/upload (multipart، ملف image واحد،
 * للمدير/المشرف فقط) يُحفظ في public/uploads/ محليًا، أو في R2 عند
 * التشغيل على Cloudflare Workers مع ربط UPLOADS (راجع src/worker.mjs).
 *
 * التشغيل محليًا: node server.js   — المنفذ من PORT أو 3000
 * الإعداد: انسخ .env.example إلى .env واملأ القيم — راجع README.md.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// __dirname غير معرف داخل حزمة Cloudflare Workers — هناك لا قرص أصلًا
// والملفات الثابتة تأتي من ربط ASSETS، فتكفي قيمة احتياطية للمسارات.
const BASE_DIR = typeof __dirname !== 'undefined' ? __dirname : '/';

// قراءة .env إن وجد (بدون مكتبات خارجية) — على Cloudflare تأتي
// القيم من secrets/vars في process.env فلا يوجد ملف .env أصلًا.
(function loadEnv() {
  try {
    const envPath = path.join(BASE_DIR, '.env');
    if (!fs.existsSync(envPath)) return;
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch (e) { /* بيئة بلا قرص (Workers): تجاهل */ }
})();

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(BASE_DIR, 'public');
const DATABASE_PATH = process.env.DATABASE_PATH || path.join(BASE_DIR, 'data.db');

// --- إعدادات تسجيل الدخول ---
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 ساعة
const SESSION_COOKIE = 'session';
// سر توقيع الجلسات: SESSION_SECRET هو الاختيار الصحيح (إلزامي عمليًا على
// Cloudflare حتى لا تختلف الجلسات بين الـ isolates). عند غيابه نشتق سرًا
// ثابتًا من كلمة مرور المشرف حتى تبقى الجلسات صالحة بعد إعادة التشغيل،
// وإن غاب الكل نولّد سرًا عشوائيًا لهذه العملية فقط.
let _sessionSecret = process.env.SESSION_SECRET
  || (ADMIN_PASSWORD ? crypto.createHash('sha256').update('session:' + ADMIN_PASSWORD).digest('hex') : '');
function sessionSecret() {
  // توليد عشوائي كسول داخل معالج طلب — ممنوع في النطاق العام على Workers
  if (!_sessionSecret) _sessionSecret = crypto.randomBytes(32).toString('hex');
  return _sessionSecret;
}
if (!process.env.SESSION_SECRET) {
  console.warn('[auth] SESSION_SECRET غير مضبوط — اضبطه في .env (محليًا) أو كـ secret على Cloudflare.');
}
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';

// حقن بيئة التشغيل من ملف دخول Cloudflare Worker (src/worker.mjs):
// db ربط D1، و assets لملفات public/ عبر Workers Static Assets،
// و uploadsBucket لحفظ الصور المرفوعة في R2 بدل القرص.
// محليًا تبقى كلها null فيعمل الخادم من القرص وSQLite المحلي.
const RUNTIME = { assets: null, uploadsBucket: null, db: null };
function setRuntime(rt) {
  if (!rt) return;
  if (rt.assets) RUNTIME.assets = rt.assets;
  if (rt.uploadsBucket) RUNTIME.uploadsBucket = rt.uploadsBucket;
  if (rt.db) RUNTIME.db = rt.db;
}

// ============================================================
// طبقة البيانات: SQL واحد، بيئتان (D1 / node:sqlite)
// ============================================================
let localDb = null;
let localDbError = null;
function getLocalDb() {
  if (localDb) return localDb;
  if (localDbError) throw localDbError;
  try {
    const { DatabaseSync } = require('node:sqlite');
    localDb = new DatabaseSync(DATABASE_PATH);
    localDb.exec('PRAGMA foreign_keys = ON;');
    // إنشاء الجداول إن لم توجد (db/schema.sql آمن للتكرار)
    const schemaPath = path.join(BASE_DIR, 'db', 'schema.sql');
    localDb.exec(fs.readFileSync(schemaPath, 'utf8'));
    return localDb;
  } catch (e) {
    localDbError = e;
    throw e;
  }
}
function dbConfigured() {
  if (RUNTIME.db) return true;
  try { getLocalDb(); return true; } catch (e) { return false; }
}
async function dbAll(sql, params) {
  const p = params || [];
  if (RUNTIME.db) {
    const r = await RUNTIME.db.prepare(sql).bind(...p).all();
    return (r && r.results) || [];
  }
  return getLocalDb().prepare(sql).all(...p).map((row) => Object.assign({}, row));
}
async function dbFirst(sql, params) {
  const rows = await dbAll(sql, params);
  return rows[0] || null;
}
async function dbRun(sql, params) {
  const p = params || [];
  if (RUNTIME.db) return RUNTIME.db.prepare(sql).bind(...p).run();
  return getLocalDb().prepare(sql).run(...p);
}
// تنفيذ مجموعة عبارات ذريًا: D1 batch، ومحليًا معاملة SQLite
async function dbBatch(statements) {
  if (RUNTIME.db) {
    return RUNTIME.db.batch(statements.map((s) => RUNTIME.db.prepare(s.sql).bind(...(s.params || []))));
  }
  const db = getLocalDb();
  db.exec('BEGIN');
  try {
    for (const s of statements) db.prepare(s.sql).run(...(s.params || []));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* لا معاملة مفتوحة */ }
    throw e;
  }
  return null;
}
const nowIso = () => new Date().toISOString();
const newId = () => crypto.randomUUID();
const bool = (v) => v === true || v === 1 || v === '1';
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const placeholders = (arr) => arr.map(() => '?').join(', ');

// إدراج صف من كائن — أسماء الجدول والأعمدة من الكود فقط، لا من المستخدم
async function insertRow(table, row) {
  const cols = Object.keys(row);
  await dbRun(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders(cols)})`,
    cols.map((c) => row[c]));
  return row;
}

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

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
};

function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign(
    { 'Content-Type': 'application/json; charset=utf-8' }, SECURITY_HEADERS, extraHeaders || {}));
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

// ============================================================
// تسجيل الدخول: كلمات المرور (scrypt) والجلسات (HMAC)
// ============================================================
const SCRYPT_N = Number(process.env.SCRYPT_N || 16384);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

function scryptAsync(password, salt, keylen, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, Object.assign({ maxmem: 64 * 1024 * 1024 }, params),
      (err, derived) => (err ? reject(err) : resolve(derived)));
  });
}

// الصيغة المخزنة: scrypt$N$r$p$<salt base64>$<hash base64>
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(String(password), salt, SCRYPT_KEYLEN,
    { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P,
    salt.toString('base64'), derived.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]); const r = Number(parts[2]); const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!N || !r || !p || !salt.length || !expected.length) return false;
    const derived = await scryptAsync(String(password), salt, expected.length, { N, r, p });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch (e) { return false; }
}

// hash وهمي بصيغة صحيحة: نتحقق ضده عند غياب الحساب حتى لا يكشف زمن
// الرد وحده ما إذا كان اسم الدخول موجودًا.
const DUMMY_HASH = 'scrypt$' + SCRYPT_N + '$8$1$'
  + Buffer.alloc(16, 7).toString('base64') + '$' + Buffer.alloc(64, 9).toString('base64');

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  return Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// جلسة موقعة: base64url(JSON).base64url(HMAC-SHA256)
function signSession(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', sessionSecret()).update(body).digest();
  return body + '.' + b64url(sig);
}
function verifySession(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const expected = crypto.createHmac('sha256', sessionSecret()).update(parts[0]).digest();
    const given = b64urlDecode(parts[1]);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const payload = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    if (!payload || !payload.role || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (e) { return null; }
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}
function getSession(req) {
  return verifySession(parseCookies(req)[SESSION_COOKIE]);
}
function isHttps(req) {
  return COOKIE_SECURE
    || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
    || Boolean(req.socket && req.socket.encrypted);
}
function sessionCookieHeader(req, token) {
  const attrs = [SESSION_COOKIE + '=' + encodeURIComponent(token),
    'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + SESSION_TTL_SECONDS];
  if (isHttps(req)) attrs.push('Secure');
  return attrs.join('; ');
}
function clearCookieHeader(req) {
  const attrs = [SESSION_COOKIE + '=', 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) attrs.push('Secure');
  return attrs.join('; ');
}

const ROLE_HOME = { super_admin: '/admin', manager: '/manager', kitchen: '/kitchen', waiter: '/waiter' };
const ROLE_LABEL = { super_admin: 'المشرف العام', manager: 'مدير المطعم', kitchen: 'المطبخ', waiter: 'النادل' };

// يرجع الجلسة إن كانت صالحة والدور مسموحًا، وإلا يرسل 401/403 ويرجع null
function requireRole(req, res, roles) {
  const session = getSession(req);
  if (!session) {
    sendJson(res, 401, { error: 'يلزم تسجيل الدخول أولًا', code: 'unauthorized' });
    return null;
  }
  if (roles && !roles.includes(session.role)) {
    sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا الإجراء', code: 'forbidden' });
    return null;
  }
  return session;
}

// عزل المطاعم: موظف المطعم لا يرى ولا يعدّل إلا مطعمه مهما عدّل الطلب.
// يرجع { ok, restaurantId } — restaurantId قد يكون null للمشرف العام
// فقط (يعني: كل المطاعم). عند محاولة الوصول لمطعم آخر: ok=false.
function scopeRestaurant(session, requestedId) {
  if (session.role === 'super_admin') return { ok: true, restaurantId: requestedId || null };
  if (requestedId && String(requestedId) !== String(session.restaurantId)) return { ok: false };
  return { ok: true, restaurantId: session.restaurantId };
}

// حد بسيط لمحاولات الدخول الفاشلة (ذاكرة العملية — على Cloudflare
// أفضل جهد لكل isolate، وليس بديلًا عن كلمة مرور قوية)
const loginFailures = new Map(); // key -> { count, firstAt }
const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
function loginRateLimited(key) {
  const rec = loginFailures.get(key);
  if (!rec) return false;
  if (Date.now() - rec.firstAt > LOGIN_WINDOW_MS) { loginFailures.delete(key); return false; }
  return rec.count >= LOGIN_MAX_FAILURES;
}
function recordLoginFailure(key) {
  const rec = loginFailures.get(key);
  if (!rec || Date.now() - rec.firstAt > LOGIN_WINDOW_MS) {
    loginFailures.set(key, { count: 1, firstAt: Date.now() });
  } else rec.count += 1;
  if (loginFailures.size > 5000) loginFailures.clear(); // حماية ذاكرة بسيطة
}

const USERNAME_RE = /^[a-z0-9_.\-]{3,40}$/;
function normalizeUsername(u) { return String(u || '').trim().toLowerCase(); }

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

// تحويل صفوف قاعدة البيانات إلى الشكل الذي تستخدمه الواجهات
function mapRestaurant(r, tables) {
  return {
    id: r.id, name: r.name, description: r.description || '',
    phone: r.phone || '', address: r.address || '',
    isActive: bool(r.is_active),
    tables: (tables || []).filter((t) => t.restaurant_id === r.id).map((t) => t.table_number),
    createdAt: r.created_at,
  };
}
function mapMenuItem(it, addons) {
  return {
    id: it.id, category: it.category_id, name: it.name,
    desc: it.description || '', price: num(it.price),
    imageUrl: it.image_url || '',
    addons: (addons || []).filter((a) => a.menu_item_id === it.id && bool(a.is_active))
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
// لا نرسل password_hash إلى الواجهة أبدًا
function mapStaff(s) {
  return {
    id: s.id, restaurantId: s.restaurant_id, username: s.username || '',
    name: s.name, role: s.role, isActive: bool(s.is_active),
    createdAt: s.created_at,
  };
}

// طلبات مع أصنافها وإضافاتها (3 استعلامات)
async function fetchOrders(whereSql, params) {
  const rows = await dbAll(
    `SELECT * FROM orders ${whereSql} ORDER BY created_at DESC LIMIT 200`, params);
  if (!rows.length) return [];
  const ids = rows.map((o) => o.id);
  const items = await dbAll(
    `SELECT * FROM order_items WHERE order_id IN (${placeholders(ids)})`, ids);
  const itemIds = items.map((i) => i.id);
  const itemAddons = itemIds.length
    ? await dbAll(`SELECT * FROM order_item_addons WHERE order_item_id IN (${placeholders(itemIds)})`, itemIds)
    : [];
  return rows.map((o) => mapOrder(o, items, itemAddons));
}

const CLEAN_PAGES = {
  '/': 'index.html', '/admin': 'admin.html', '/manager': 'manager.html',
  '/menu': 'menu.html', '/kitchen': 'kitchen.html', '/waiter': 'waiter.html',
  '/login': 'login.html',
};
// الصفحات المحمية والأدوار المسموحة لكل منها
const PROTECTED_PAGES = {
  '/admin': ['super_admin'],
  '/manager': ['manager', 'super_admin'],
  '/kitchen': ['kitchen', 'manager', 'super_admin'],
  '/waiter': ['waiter', 'manager', 'super_admin'],
};

async function serveStatic(req, res, pathname) {
  // روابط نظيفة: /admin -> public/admin.html وهكذا
  let rel = CLEAN_PAGES[pathname] || pathname.replace(/^\/+/, '');
  rel = decodeURIComponent(rel);

  // على Cloudflare: الملفات الثابتة من Workers Static Assets
  if (RUNTIME.assets) {
    const assetUrl = 'https://assets.local/' + rel.split('/').map(encodeURIComponent).join('/');
    const assetRes = await RUNTIME.assets.fetch(new Request(assetUrl, { method: 'GET' }));
    if (!assetRes || assetRes.status === 404) {
      res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, SECURITY_HEADERS));
      return res.end('الصفحة غير موجودة — 404');
    }
    const buf = Buffer.from(await assetRes.arrayBuffer());
    res.writeHead(assetRes.status, Object.assign({
      'Content-Type': MIME[path.extname(rel)] || assetRes.headers.get('content-type') || 'application/octet-stream',
    }, SECURITY_HEADERS));
    return res.end(req.method === 'HEAD' ? undefined : buf);
  }

  const filePath = path.join(PUBLIC_DIR, rel);
  // منع الخروج من مجلد public
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, SECURITY_HEADERS); return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, SECURITY_HEADERS));
      return res.end('الصفحة غير موجودة — 404');
    }
    res.writeHead(200, Object.assign(
      { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' }, SECURITY_HEADERS));
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

// عرض صورة مرفوعة: من R2 عند وجود الربط، وإلا من القرص (ملف ثابت)
async function serveUpload(req, res, pathname) {
  const name = decodeURIComponent(pathname.slice('/uploads/'.length));
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) {
    res.writeHead(404, SECURITY_HEADERS); return res.end('Not found');
  }
  if (RUNTIME.uploadsBucket) {
    const obj = await RUNTIME.uploadsBucket.get(name);
    if (!obj) {
      res.writeHead(404, SECURITY_HEADERS); return res.end('Not found');
    }
    const buf = Buffer.from(await obj.arrayBuffer());
    const type = (obj.httpMetadata && obj.httpMetadata.contentType)
      || MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, Object.assign({
      'Content-Type': type,
      'Cache-Control': 'public, max-age=31536000, immutable',
    }, SECURITY_HEADERS));
    return res.end(req.method === 'HEAD' ? undefined : buf);
  }
  return serveStatic(req, res, pathname);
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  // حماية CSRF بسيطة: طلبات API المعدِّلة من أصل (Origin) مختلف تُرفض.
  // الكوكي SameSite=Lax يمنع إرسالها أصلًا في POST عبر المواقع، وهذا خط دفاع ثانٍ.
  if (pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin) {
      let originHost = '';
      try { originHost = new URL(origin).host; } catch (e) { originHost = ''; }
      if (originHost && req.headers.host && originHost !== req.headers.host) {
        return sendJson(res, 403, { error: 'طلب من أصل غير مسموح', code: 'bad_origin' });
      }
    }
  }

  try {
    // --- حالة الإعداد والصحة (عامة) ---
    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, { dbConfigured: dbConfigured() });
    }
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'saas-restaurant-platform', dbConfigured: dbConfigured(), time: nowIso() });
    }

    // ============================================================
    // تسجيل الدخول والخروج والجلسة
    // ============================================================
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const body = await readBody(req);
      const username = normalizeUsername(body.username);
      const password = String(body.password || '');
      if (!username || !password) return sendJson(res, 400, { error: 'أدخل اسم الدخول وكلمة المرور' });
      const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
      const rateKey = ip + '|' + username;
      if (loginRateLimited(rateKey)) {
        return sendJson(res, 429, { error: 'محاولات دخول فاشلة كثيرة — انتظر 15 دقيقة وحاول مجددًا' });
      }

      let sessionPayload = null;
      // 1) المشرف العام من متغيرات البيئة
      if (ADMIN_USERNAME && ADMIN_PASSWORD && username === ADMIN_USERNAME) {
        const given = crypto.createHash('sha256').update(password).digest();
        const expected = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
        if (crypto.timingSafeEqual(given, expected)) {
          sessionPayload = { sub: 'super_admin', username, name: 'المشرف العام', role: 'super_admin', restaurantId: null };
        }
      }
      // 2) حسابات الطاقم من جدول staff
      if (!sessionPayload && dbConfigured()) {
        const staff = await dbFirst('SELECT * FROM staff WHERE username = ? LIMIT 1', [username]);
        const ok = await verifyPassword(password, staff ? staff.password_hash : DUMMY_HASH);
        if (staff && ok && bool(staff.is_active) && staff.password_hash) {
          // مطعم موقوف من المشرف العام = لا دخول لطاقمه
          const rest = await dbFirst('SELECT id, is_active FROM restaurants WHERE id = ?', [staff.restaurant_id]);
          if (!rest) return sendJson(res, 401, { error: 'بيانات الدخول غير صحيحة' });
          if (!bool(rest.is_active)) {
            return sendJson(res, 403, { error: 'حساب هذا المطعم موقوف حاليًا — تواصل مع إدارة المنصة' });
          }
          sessionPayload = {
            sub: staff.id, username: staff.username, name: staff.name,
            role: staff.role, restaurantId: staff.restaurant_id,
          };
        }
      }
      if (!sessionPayload) {
        recordLoginFailure(rateKey);
        return sendJson(res, 401, { error: 'بيانات الدخول غير صحيحة' });
      }
      loginFailures.delete(rateKey);
      sessionPayload.exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
      const token = signSession(sessionPayload);
      return sendJson(res, 200, {
        ok: true, username: sessionPayload.username, name: sessionPayload.name,
        role: sessionPayload.role, roleLabel: ROLE_LABEL[sessionPayload.role],
        restaurantId: sessionPayload.restaurantId,
        redirect: ROLE_HOME[sessionPayload.role] || '/',
      }, { 'Set-Cookie': sessionCookieHeader(req, token) });
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookieHeader(req) });
    }

    if (pathname === '/api/auth/me' && req.method === 'GET') {
      const session = getSession(req);
      if (!session) return sendJson(res, 401, { error: 'غير مسجل الدخول', code: 'unauthorized' });
      return sendJson(res, 200, {
        username: session.username, name: session.name, role: session.role,
        roleLabel: ROLE_LABEL[session.role], restaurantId: session.restaurantId,
        home: ROLE_HOME[session.role] || '/',
      });
    }

    if (pathname === '/api/auth/change-password' && req.method === 'POST') {
      const session = requireRole(req, res, ['manager', 'kitchen', 'waiter']);
      if (!session) return;
      const body = await readBody(req);
      const current = String(body.currentPassword || '');
      const next = String(body.newPassword || '');
      if (next.length < 8) return sendJson(res, 400, { error: 'كلمة المرور الجديدة 8 أحرف على الأقل' });
      const staff = await dbFirst('SELECT * FROM staff WHERE id = ? LIMIT 1', [session.sub]);
      if (!staff || !(await verifyPassword(current, staff.password_hash))) {
        return sendJson(res, 401, { error: 'كلمة المرور الحالية غير صحيحة' });
      }
      await dbRun('UPDATE staff SET password_hash = ? WHERE id = ?',
        [await hashPassword(next), staff.id]);
      return sendJson(res, 200, { ok: true });
    }

    // ============================================================
    // إدارة حسابات الطاقم
    // المشرف العام: كل الحسابات (وينشئ المديرين). مدير المطعم: حسابات
    // المطبخ/النادل لمطعمه فقط — لا يستطيع إنشاء مدير ولا لمس مطعم آخر.
    // ============================================================
    if (pathname === '/api/staff') {
      if (req.method === 'GET') {
        const session = requireRole(req, res, ['super_admin', 'manager']);
        if (!session) return;
        const scope = scopeRestaurant(session, url.searchParams.get('restaurant'));
        if (!scope.ok) return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
        const rows = scope.restaurantId
          ? await dbAll('SELECT id, restaurant_id, username, name, role, is_active, created_at FROM staff WHERE restaurant_id = ? ORDER BY created_at ASC', [scope.restaurantId])
          : await dbAll('SELECT id, restaurant_id, username, name, role, is_active, created_at FROM staff ORDER BY created_at ASC');
        return sendJson(res, 200, { staff: rows.map(mapStaff) });
      }
      if (req.method === 'POST') {
        const session = requireRole(req, res, ['super_admin', 'manager']);
        if (!session) return;
        const body = await readBody(req);
        const username = normalizeUsername(body.username);
        const password = String(body.password || '');
        const name = String(body.name || '').trim();
        const role = String(body.role || '');
        if (!USERNAME_RE.test(username)) {
          return sendJson(res, 400, { error: 'اسم الدخول: 3–40 حرفًا إنجليزيًا صغيرًا أو أرقامًا أو _ . -' });
        }
        if (username === ADMIN_USERNAME) return sendJson(res, 400, { error: 'اسم الدخول هذا محجوز' });
        if (password.length < 8) return sendJson(res, 400, { error: 'كلمة المرور 8 أحرف على الأقل' });
        if (!name) return sendJson(res, 400, { error: 'الاسم مطلوب' });
        if (!['manager', 'kitchen', 'waiter'].includes(role)) return sendJson(res, 400, { error: 'الدور غير صحيح' });
        if (session.role === 'manager' && role === 'manager') {
          return sendJson(res, 403, { error: 'مدير المطعم ينشئ حسابات المطبخ والنادل فقط', code: 'forbidden' });
        }
        const scope = scopeRestaurant(session, body.restaurantId);
        if (!scope.ok) return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
        if (!scope.restaurantId || !UUID_RE.test(String(scope.restaurantId))) {
          return sendJson(res, 400, { error: 'حدد المطعم أولًا' });
        }
        const rest = await dbFirst('SELECT id FROM restaurants WHERE id = ?', [scope.restaurantId]);
        if (!rest) return sendJson(res, 400, { error: 'المطعم غير موجود' });
        const existing = await dbFirst('SELECT id FROM staff WHERE username = ? LIMIT 1', [username]);
        if (existing) return sendJson(res, 409, { error: 'اسم الدخول مستخدم من قبل — اختر اسمًا آخر' });
        const row = await insertRow('staff', {
          id: newId(), restaurant_id: scope.restaurantId, username,
          password_hash: await hashPassword(password),
          name, role, is_active: 1, created_at: nowIso(),
        });
        return sendJson(res, 201, mapStaff(row));
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    const staffMatch = pathname.match(/^\/api\/staff\/([^/]+)$/);
    if (staffMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const session = requireRole(req, res, ['super_admin', 'manager']);
      if (!session) return;
      const target = await dbFirst('SELECT * FROM staff WHERE id = ? LIMIT 1', [staffMatch[1]]);
      if (!target) return sendJson(res, 404, { error: 'الحساب غير موجود' });
      if (session.role === 'manager') {
        // المدير يدير طاقم مطعمه فقط، ولا يدير حسابات مديرين
        if (String(target.restaurant_id) !== String(session.restaurantId) || target.role === 'manager') {
          return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا الحساب', code: 'forbidden' });
        }
      }
      if (req.method === 'DELETE') {
        await dbRun('DELETE FROM staff WHERE id = ?', [target.id]);
        return sendJson(res, 200, { ok: true });
      }
      const body = await readBody(req);
      const sets = [];
      const params = [];
      if (body.is_active !== undefined) { sets.push('is_active = ?'); params.push(body.is_active ? 1 : 0); }
      if (body.name !== undefined && String(body.name).trim()) { sets.push('name = ?'); params.push(String(body.name).trim()); }
      if (body.password !== undefined) {
        if (String(body.password).length < 8) return sendJson(res, 400, { error: 'كلمة المرور 8 أحرف على الأقل' });
        sets.push('password_hash = ?'); params.push(await hashPassword(String(body.password)));
      }
      if (!sets.length) return sendJson(res, 400, { error: 'لا توجد تعديلات' });
      params.push(target.id);
      await dbRun(`UPDATE staff SET ${sets.join(', ')} WHERE id = ?`, params);
      const updated = await dbFirst('SELECT * FROM staff WHERE id = ?', [target.id]);
      return sendJson(res, 200, mapStaff(updated));
    }

    // --- المطاعم ---
    if (pathname === '/api/restaurants') {
      if (req.method === 'GET') {
        // عامة للعميل (اختيار مطعم من القائمة) لكن مقيدة: غير المسجل يرى
        // المطاعم المفعّلة فقط، والموظف يرى مطعمه فقط، والمشرف يرى الكل.
        if (!dbConfigured()) return sendJson(res, 200, { configured: false, restaurants: [] });
        const session = getSession(req);
        let rows;
        if (!session) {
          rows = await dbAll('SELECT * FROM restaurants WHERE is_active = 1 ORDER BY created_at ASC');
        } else if (session.role === 'super_admin') {
          rows = await dbAll('SELECT * FROM restaurants ORDER BY created_at ASC');
        } else {
          rows = await dbAll('SELECT * FROM restaurants WHERE id = ? ORDER BY created_at ASC', [session.restaurantId]);
        }
        const tables = await dbAll('SELECT restaurant_id, table_number FROM tables ORDER BY table_number ASC');
        return sendJson(res, 200, { configured: true, restaurants: rows.map((r) => mapRestaurant(r, tables)) });
      }
      if (req.method === 'POST') {
        const session = requireRole(req, res, ['super_admin']);
        if (!session) return;
        const body = await readBody(req);
        if (!body.name) return sendJson(res, 400, { error: 'اسم المطعم مطلوب' });
        const row = await insertRow('restaurants', {
          id: newId(), name: body.name, description: body.description || null,
          phone: body.phone || null, address: body.address || null,
          is_active: 1, created_at: nowIso(),
        });
        return sendJson(res, 201, mapRestaurant(row, []));
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    const restMatch = pathname.match(/^\/api\/restaurants\/([^/]+)$/);
    if (restMatch && req.method === 'PATCH') {
      const session = requireRole(req, res, ['super_admin']);
      if (!session) return;
      const body = await readBody(req);
      const sets = [];
      const params = [];
      if (body.is_active !== undefined) { sets.push('is_active = ?'); params.push(body.is_active ? 1 : 0); }
      if (body.name !== undefined) { sets.push('name = ?'); params.push(body.name); }
      if (body.description !== undefined) { sets.push('description = ?'); params.push(body.description); }
      if (!sets.length) return sendJson(res, 400, { error: 'لا توجد تعديلات' });
      params.push(restMatch[1]);
      await dbRun(`UPDATE restaurants SET ${sets.join(', ')} WHERE id = ?`, params);
      const row = await dbFirst('SELECT * FROM restaurants WHERE id = ?', [restMatch[1]]);
      if (!row) return sendJson(res, 404, { error: 'Restaurant not found' });
      return sendJson(res, 200, mapRestaurant(row, []));
    }

    // --- الطاولات (للمدير/المشرف فقط — العميل لا يحتاجها) ---
    if (pathname === '/api/tables') {
      const session = requireRole(req, res, ['manager', 'super_admin']);
      if (!session) return;
      if (req.method === 'GET') {
        if (!dbConfigured()) return sendJson(res, 200, { configured: false, tables: [] });
        const scope = scopeRestaurant(session, url.searchParams.get('restaurant'));
        if (!scope.ok) return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
        const rows = scope.restaurantId
          ? await dbAll('SELECT * FROM tables WHERE restaurant_id = ? ORDER BY table_number ASC', [scope.restaurantId])
          : await dbAll('SELECT * FROM tables ORDER BY table_number ASC');
        return sendJson(res, 200, { configured: true, tables: rows.map((t) => ({ id: t.id, restaurantId: t.restaurant_id, tableNumber: t.table_number, isActive: bool(t.is_active) })) });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const scope = scopeRestaurant(session, body.restaurantId);
        if (!scope.ok) return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
        if (!scope.restaurantId) return sendJson(res, 400, { error: 'حدد المطعم أولًا' });
        const row = await insertRow('tables', {
          id: newId(), restaurant_id: scope.restaurantId,
          table_number: Number(body.tableNumber) || 1, is_active: 1, created_at: nowIso(),
        });
        return sendJson(res, 201, row);
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    // --- القائمة (تصنيفات + أصناف + إضافات) ---
    // القراءة عامة للعميل؛ الكتابة للمدير (مطعمه فقط) أو المشرف العام.
    if (pathname === '/api/menu' && req.method === 'GET') {
      const restaurant = url.searchParams.get('restaurant');
      if (!dbConfigured() || !restaurant) {
        return sendJson(res, 200, { configured: dbConfigured(), categories: [], items: [] });
      }
      const [cats, items, addons] = await Promise.all([
        dbAll('SELECT * FROM menu_categories WHERE restaurant_id = ? ORDER BY sort_order ASC, created_at ASC', [restaurant]),
        dbAll('SELECT * FROM menu_items WHERE restaurant_id = ? ORDER BY created_at ASC', [restaurant]),
        dbAll('SELECT * FROM menu_item_addons WHERE restaurant_id = ? ORDER BY created_at ASC', [restaurant]),
      ]);
      return sendJson(res, 200, {
        configured: true,
        categories: cats.map((c) => ({ id: c.id, name: c.name })),
        items: items.map((it) => mapMenuItem(it, addons)),
      });
    }
    if (pathname === '/api/menu/categories' && req.method === 'POST') {
      const session = requireRole(req, res, ['manager', 'super_admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: 'اسم التصنيف مطلوب' });
      const scope = scopeRestaurant(session, body.restaurantId);
      if (!scope.ok) return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
      if (!scope.restaurantId) return sendJson(res, 400, { error: 'حدد المطعم أولًا' });
      const row = await insertRow('menu_categories', {
        id: newId(), restaurant_id: scope.restaurantId, name: body.name,
        sort_order: 0, created_at: nowIso(),
      });
      return sendJson(res, 201, { id: row.id, name: row.name });
    }
    if (pathname === '/api/menu/items' && req.method === 'POST') {
      const session = requireRole(req, res, ['manager', 'super_admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: 'اسم الصنف مطلوب' });
      const scope = scopeRestaurant(session, body.restaurantId);
      if (!scope.ok) return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
      if (!scope.restaurantId) return sendJson(res, 400, { error: 'حدد المطعم أولًا' });
      // التصنيف (إن حُدد) يجب أن يكون من نفس المطعم
      const categoryId = body.categoryId || null;
      if (categoryId) {
        const cat = await dbFirst('SELECT id, restaurant_id FROM menu_categories WHERE id = ?', [categoryId]);
        if (!cat || String(cat.restaurant_id) !== String(scope.restaurantId)) {
          return sendJson(res, 400, { error: 'التصنيف غير موجود في هذا المطعم' });
        }
      }
      const itemRow = {
        id: newId(), restaurant_id: scope.restaurantId, category_id: categoryId,
        name: body.name, description: body.description || null,
        price: Number(body.price) || 0,
        image_url: (body.imageUrl || body.image_url || '').trim() || null,
        is_available: 1, created_at: nowIso(),
      };
      const addonRows = (Array.isArray(body.addons) ? body.addons : []).map((a) => ({
        id: newId(), menu_item_id: itemRow.id, restaurant_id: scope.restaurantId,
        name: a.name, price: Number(a.price) || 0, is_active: 1, created_at: nowIso(),
      }));
      const statements = [{
        sql: 'INSERT INTO menu_items (id, restaurant_id, category_id, name, description, price, image_url, is_available, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        params: [itemRow.id, itemRow.restaurant_id, itemRow.category_id, itemRow.name, itemRow.description, itemRow.price, itemRow.image_url, 1, itemRow.created_at],
      }];
      for (const a of addonRows) {
        statements.push({
          sql: 'INSERT INTO menu_item_addons (id, menu_item_id, restaurant_id, name, price, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          params: [a.id, a.menu_item_id, a.restaurant_id, a.name, a.price, 1, a.created_at],
        });
      }
      await dbBatch(statements);
      return sendJson(res, 201, mapMenuItem(itemRow, addonRows));
    }
    const delItemMatch = pathname.match(/^\/api\/menu\/items\/([^/]+)$/);
    if (delItemMatch && req.method === 'DELETE') {
      const session = requireRole(req, res, ['manager', 'super_admin']);
      if (!session) return;
      const item = await dbFirst('SELECT id, restaurant_id FROM menu_items WHERE id = ?', [delItemMatch[1]]);
      if (!item) return sendJson(res, 404, { error: 'الصنف غير موجود' });
      if (!scopeRestaurant(session, item.restaurant_id).ok) {
        return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
      }
      await dbRun('DELETE FROM menu_items WHERE id = ?', [item.id]);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/menu/addons' && req.method === 'POST') {
      const session = requireRole(req, res, ['manager', 'super_admin']);
      if (!session) return;
      const body = await readBody(req);
      if (!body.name) return sendJson(res, 400, { error: 'اسم الإضافة مطلوب' });
      // الصنف يحدد المطعم — لا نثق بـ restaurantId المرسل من المتصفح
      const item = await dbFirst('SELECT id, restaurant_id FROM menu_items WHERE id = ?', [body.menuItemId || '']);
      if (!item) return sendJson(res, 404, { error: 'الصنف غير موجود' });
      if (!scopeRestaurant(session, item.restaurant_id).ok) {
        return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
      }
      const row = await insertRow('menu_item_addons', {
        id: newId(), menu_item_id: item.id, restaurant_id: item.restaurant_id,
        name: body.name, price: Number(body.price) || 0, is_active: 1, created_at: nowIso(),
      });
      return sendJson(res, 201, { id: row.id, name: row.name, price: num(row.price) });
    }
    const delAddonMatch = pathname.match(/^\/api\/menu\/addons\/([^/]+)$/);
    if (delAddonMatch && req.method === 'DELETE') {
      const session = requireRole(req, res, ['manager', 'super_admin']);
      if (!session) return;
      const addon = await dbFirst('SELECT id, restaurant_id FROM menu_item_addons WHERE id = ?', [delAddonMatch[1]]);
      if (!addon) return sendJson(res, 404, { error: 'الإضافة غير موجودة' });
      if (!scopeRestaurant(session, addon.restaurant_id).ok) {
        return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
      }
      await dbRun('DELETE FROM menu_item_addons WHERE id = ?', [addon.id]);
      return sendJson(res, 200, { ok: true });
    }

    // --- تتبع العميل لطلبات طاولته (عام، محدود بالمطعم + رقم الطاولة) ---
    if (pathname === '/api/orders/track' && req.method === 'GET') {
      const restaurant = url.searchParams.get('restaurant') || '';
      const table = Number(url.searchParams.get('table'));
      if (!dbConfigured() || !UUID_RE.test(restaurant) || !Number.isInteger(table) || table < 1) {
        return sendJson(res, 200, []);
      }
      const orders = await fetchOrders(
        'WHERE restaurant_id = ? AND table_number = ?', [restaurant, table]);
      return sendJson(res, 200, orders.slice(0, 20));
    }

    // --- الطلبات ---
    // القراءة وتغيير الحالة للطاقم (كلٌّ في مطعمه)؛ الإنشاء عام للعميل.
    if (pathname === '/api/orders') {
      if (req.method === 'GET') {
        const session = requireRole(req, res, ['super_admin', 'manager', 'kitchen', 'waiter']);
        if (!session) return;
        if (!dbConfigured()) return sendJson(res, 200, []);
        const scope = scopeRestaurant(session, url.searchParams.get('restaurant'));
        if (!scope.ok) return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
        const status = url.searchParams.get('status');
        const clauses = [];
        const params = [];
        if (scope.restaurantId) { clauses.push('restaurant_id = ?'); params.push(scope.restaurantId); }
        if (status) { clauses.push('status = ?'); params.push(status); }
        const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
        return sendJson(res, 200, await fetchOrders(where, params));
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const items = Array.isArray(body.items) ? body.items : [];
        if (!items.length || items.length > 50) return sendJson(res, 400, { error: 'الطلب فارغ أو أكبر من الحد المسموح — أضف من صنف إلى 50 صنفًا' });
        // لا نثق بأي اسم أو سعر يرسله المتصفح: الخادم يقرأ الأصناف
        // والإضافات من قاعدة البيانات ويحسب الإجمالي من أسعارها الحقيقية،
        // حتى لا يستطيع العميل تعديل السعر قبل إرسال الطلب.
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
        const rest = await dbFirst('SELECT id, is_active FROM restaurants WHERE id = ?', [restaurantId]);
        if (!rest || !bool(rest.is_active)) {
          return sendJson(res, 400, { error: 'المطعم غير موجود أو غير مفعّل' });
        }
        const menuItemIds = [...new Set(items.map((it) => String(it.menuItemId)))];
        const menuRows = await dbAll(
          `SELECT id, restaurant_id, name, price, is_available FROM menu_items
           WHERE id IN (${placeholders(menuItemIds)}) AND restaurant_id = ?`,
          [...menuItemIds, restaurantId]);
        const menuById = new Map(menuRows.map((r) => [r.id, r]));
        const addonIdsAll = [...new Set(items.flatMap((it) => it._addonIds))];
        const addonRowsDb = addonIdsAll.length ? await dbAll(
          `SELECT id, menu_item_id, restaurant_id, name, price, is_active FROM menu_item_addons
           WHERE id IN (${placeholders(addonIdsAll)}) AND restaurant_id = ?`,
          [...addonIdsAll, restaurantId]) : [];
        const addonById = new Map(addonRowsDb.map((r) => [r.id, r]));
        let total = 0;
        for (const it of items) {
          const menuItem = menuById.get(String(it.menuItemId));
          if (!menuItem || !bool(menuItem.is_available) || !(num(menuItem.price) >= 0)) {
            return sendJson(res, 400, { error: 'أحد الأصناف غير متاح في هذا المطعم' });
          }
          it._db = menuItem;
          it._addonsDb = [];
          let unitPrice = num(menuItem.price);
          for (const addonId of it._addonIds) {
            const addon = addonById.get(addonId);
            if (!addon || addon.menu_item_id !== menuItem.id || !bool(addon.is_active) || !(num(addon.price) >= 0)) {
              return sendJson(res, 400, { error: 'إحدى الإضافات غير متاحة لهذا الصنف' });
            }
            it._addonsDb.push(addon);
            unitPrice += num(addon.price);
          }
          it._unitPrice = unitPrice;
          total += unitPrice * it._qty;
        }
        total = Math.round(total * 100) / 100;
        const ts = nowIso();
        const order = {
          id: newId(), restaurant_id: restaurantId, table_id: null,
          table_number: tableNumber, status: 'new', total,
          note: String(body.note || '').trim().slice(0, 500),
          created_at: ts, updated_at: ts,
        };
        const orderItems = items.map((it) => ({
          id: newId(), order_id: order.id, restaurant_id: restaurantId,
          menu_item_id: it._db.id, name: it._db.name,
          price: Math.round(it._unitPrice * 100) / 100,
          quantity: it._qty, created_at: ts,
        }));
        const orderAddons = [];
        items.forEach((it, k) => {
          for (const a of it._addonsDb) {
            orderAddons.push({
              id: newId(), order_item_id: orderItems[k].id, addon_id: a.id,
              addon_name: a.name, price: num(a.price), created_at: ts,
            });
          }
        });
        // إدراج ذري: الطلب وأصنافه وإضافاته في معاملة واحدة
        const statements = [{
          sql: 'INSERT INTO orders (id, restaurant_id, table_id, table_number, status, total, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          params: [order.id, order.restaurant_id, null, order.table_number, order.status, order.total, order.note, ts, ts],
        }];
        for (const i of orderItems) {
          statements.push({
            sql: 'INSERT INTO order_items (id, order_id, restaurant_id, menu_item_id, name, price, quantity, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [i.id, i.order_id, i.restaurant_id, i.menu_item_id, i.name, i.price, i.quantity, ts],
          });
        }
        for (const a of orderAddons) {
          statements.push({
            sql: 'INSERT INTO order_item_addons (id, order_item_id, addon_id, addon_name, price, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            params: [a.id, a.order_item_id, a.addon_id, a.addon_name, a.price, ts],
          });
        }
        await dbBatch(statements);
        return sendJson(res, 201, mapOrder(order, orderItems, orderAddons));
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
    if (orderMatch && req.method === 'PATCH') {
      const session = requireRole(req, res, ['super_admin', 'manager', 'kitchen', 'waiter']);
      if (!session) return;
      const body = await readBody(req);
      const allowed = ['new', 'ready', 'served'];
      if (!body.status || !allowed.includes(body.status)) return sendJson(res, 400, { error: 'Invalid status' });
      const order = await dbFirst(
        'SELECT id, restaurant_id, status FROM orders WHERE id = ?', [orderMatch[1]]);
      if (!order) return sendJson(res, 404, { error: 'Order not found' });
      if (!scopeRestaurant(session, order.restaurant_id).ok) {
        return sendJson(res, 403, { error: 'ليست لديك صلاحية لهذا المطعم', code: 'forbidden' });
      }
      // انتقالات الحالة حسب الدور: المطبخ يجهّز، النادل يقدّم،
      // والمدير/المشرف يستطيعان أي انتقال مسموح.
      if (session.role === 'kitchen' && !(order.status === 'new' && body.status === 'ready')) {
        return sendJson(res, 403, { error: 'المطبخ يستطيع تحويل الطلب الجديد إلى جاهز فقط', code: 'forbidden' });
      }
      if (session.role === 'waiter' && !(order.status === 'ready' && body.status === 'served')) {
        return sendJson(res, 403, { error: 'النادل يستطيع تحويل الطلب الجاهز إلى تم التقديم فقط', code: 'forbidden' });
      }
      await dbRun('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?',
        [body.status, nowIso(), order.id]);
      return sendJson(res, 200, { id: order.id, status: body.status });
    }

    // --- رفع صورة منتج: POST /api/upload (ملف واحد باسم الحقل image) ---
    // للمدير/المشرف فقط. يُقبل فقط jpg/jpeg/png/webp/gif وبحد أقصى 5MB،
    // ويُحفظ باسم فريد في public/uploads/ محليًا أو في R2 على Cloudflare،
    // ويُرجع رابطها /uploads/<اسم فريد>.
    if (pathname === '/api/upload' && req.method === 'POST') {
      const session = requireRole(req, res, ['manager', 'super_admin']);
      if (!session) return;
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
      const unique = Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex') + ext;
      if (RUNTIME.uploadsBucket) {
        await RUNTIME.uploadsBucket.put(unique, file.data, {
          httpMetadata: { contentType: ALLOWED_UPLOAD[ext] },
        });
      } else {
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        fs.writeFileSync(path.join(UPLOAD_DIR, unique), file.data);
      }
      return sendJson(res, 201, { ok: true, url: '/uploads/' + unique, filename: unique, size: file.data.length, contentType: ALLOWED_UPLOAD[ext] });
    }
  } catch (e) {
    return sendJson(res, 502, { error: e.message || 'خطأ في قاعدة البيانات' });
  }

  // --- روابط نظيفة: /admin.html -> 301 إلى /admin (مع الحفاظ على query string) ---
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.endsWith('.html')) {
    const clean = pathname === '/index.html' ? '/' : pathname.slice(0, -5);
    if (Object.prototype.hasOwnProperty.call(CLEAN_PAGES, clean)) {
      res.writeHead(301, Object.assign({ Location: clean + url.search }, SECURITY_HEADERS));
      return res.end();
    }
  }

  // --- الصفحات المحمية: غير المسجل إلى /login، والدور الخاطئ لصفحته ---
  if ((req.method === 'GET' || req.method === 'HEAD') && PROTECTED_PAGES[pathname]) {
    const session = getSession(req);
    if (!session) {
      res.writeHead(302, Object.assign(
        { Location: '/login?next=' + encodeURIComponent(pathname) }, SECURITY_HEADERS));
      return res.end();
    }
    if (!PROTECTED_PAGES[pathname].includes(session.role)) {
      res.writeHead(302, Object.assign(
        { Location: ROLE_HOME[session.role] || '/' }, SECURITY_HEADERS));
      return res.end();
    }
  }
  // مسجل الدخول لا يحتاج صفحة الدخول
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/login') {
    const session = getSession(req);
    if (session) {
      res.writeHead(302, Object.assign(
        { Location: ROLE_HOME[session.role] || '/' }, SECURITY_HEADERS));
      return res.end();
    }
  }

  // --- الصور المرفوعة ---
  if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/uploads/')) {
    return serveUpload(req, res, pathname);
  }

  // --- Static ---
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
  res.writeHead(405, SECURITY_HEADERS); res.end('Method not allowed');
}

function createAppServer() {
  return http.createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
      try { sendJson(res, 500, { error: 'خطأ داخلي في الخادم' }); } catch (_) { /* الرد أُرسل */ }
      console.error(e);
    });
  });
}

if (typeof require !== 'undefined' && require.main === module) {
  const server = createAppServer();
  server.listen(PORT, () => {
    console.log('[اسم المنصة] يعمل على http://localhost:' + PORT);
    console.log('قاعدة البيانات (SQLite محلي): ' + (dbConfigured() ? DATABASE_PATH : 'غير متاحة — تحقق من node:sqlite'));
    console.log('المشرف العام: ' + (ADMIN_USERNAME && ADMIN_PASSWORD
      ? 'مُهيأ من متغيرات البيئة (سجّل الدخول من /login)'
      : 'غير مُهيأ — اضبط ADMIN_USERNAME و ADMIN_PASSWORD في .env'));
  });
}

module.exports = { createAppServer, setRuntime, handleRequest };
