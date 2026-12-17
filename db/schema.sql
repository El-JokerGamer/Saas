-- [اسم المنصة] — منصة إدارة المطاعم عبر QR
-- قاعدة بيانات Cloudflare D1 (SQLite) — نفس اللهجة تعمل محليًا عبر node:sqlite
-- كل جدول يحمل restaurant_id لعزل بيانات كل مطعم (Multi-Tenant)،
-- والعزل يُفرض في كود الخادم (لا RLS في SQLite).
--
-- التطبيق على Cloudflare (بعد إنشاء قاعدة D1):
--   npx wrangler d1 execute restaurant-saas-db --remote --file=db/schema.sql
-- محليًا: الخادم يطبّق هذا الملف تلقائيًا عند أول تشغيل (node server.js).
-- الملف آمن للتكرار (CREATE TABLE/INDEX IF NOT EXISTS).
--
-- ملاحظات لهجة SQLite:
-- * المعرفات TEXT بصيغة UUID يولّدها الخادم.
-- * القيم المنطقية INTEGER (1 = نعم، 0 = لا).
-- * التواريخ TEXT بصيغة ISO 8601 يولّدها الخادم.

-- ===================== المطاعم =====================
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  slug TEXT UNIQUE,
  phone TEXT,
  address TEXT,
  logo_url TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL
);

-- ===================== الطاولات =====================
CREATE TABLE IF NOT EXISTS tables (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  table_number INTEGER NOT NULL,
  qr_code TEXT, -- رابط القائمة الخاص بالطاولة، مثل: /menu?restaurant=<id>&table=5
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (restaurant_id, table_number)
);

-- ===================== تصنيفات القائمة =====================
CREATE TABLE IF NOT EXISTS menu_categories (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- ===================== أصناف القائمة =====================
CREATE TABLE IF NOT EXISTS menu_items (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  category_id TEXT REFERENCES menu_categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT,
  price REAL NOT NULL DEFAULT 0,
  image_url TEXT, -- رابط صورة المنتج (اختياري): /uploads/<اسم فريد> للصور المرفوعة، أو رابط خارجي
  is_available INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  created_at TEXT NOT NULL
);

-- ===================== إضافات الأصناف =====================
-- الإضافات التي يحددها مدير المطعم لكل صنف (مثال: جبنة إضافية +15 جنيه).
-- العميل يختار منها عند الطلب؛ السعر 0 يعني إضافة مجانية.
CREATE TABLE IF NOT EXISTS menu_item_addons (
  id TEXT PRIMARY KEY,
  menu_item_id TEXT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL
);

-- ===================== الطلبات =====================
-- الحالة: 'new' جديد، 'ready' جاهز، 'served' تم التقديم
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  table_id TEXT REFERENCES tables(id) ON DELETE SET NULL,
  table_number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'ready', 'served')),
  total REAL NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  menu_item_id TEXT REFERENCES menu_items(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- ===================== إضافات الطلب =====================
-- نسخة من الإضافة وقت الطلب (الاسم والسعر)، حتى لو غيّر المدير الإضافة لاحقًا
-- يبقى سعر الطلب القديم ثابتًا. price هنا سعر الإضافة للوحدة الواحدة.
CREATE TABLE IF NOT EXISTS order_item_addons (
  id TEXT PRIMARY KEY,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  addon_id TEXT REFERENCES menu_item_addons(id) ON DELETE SET NULL,
  addon_name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- ===================== العاملون (حسابات تسجيل الدخول) =====================
-- الدور: 'manager' مدير مطعم، 'kitchen' مطبخ، 'waiter' نادل
-- المشرف العام (Super Admin) ليس له صف هنا: يُهيأ من متغيرات بيئة الخادم
-- (ADMIN_USERNAME و ADMIN_PASSWORD — راجع .env.example و README.md).
-- مدير المطعم ينشئ حسابات المطبخ/النادل لمطعمه فقط، والمشرف العام ينشئ
-- حسابات المديرين. كلمة المرور تُحفظ hash بـ scrypt مع salt في password_hash
-- (يحسبه الخادم)، ولا تُحفظ نصًا صريحًا أبدًا.
CREATE TABLE IF NOT EXISTS staff (
  id TEXT PRIMARY KEY,
  restaurant_id TEXT REFERENCES restaurants(id) ON DELETE CASCADE,
  username TEXT, -- اسم الدخول (فريد على مستوى المنصة كلها)
  password_hash TEXT, -- hash كلمة المرور (scrypt) — لا نص صريح
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('manager', 'kitchen', 'waiter')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL
);

-- اسم الدخول فريد (بدون حساسية لحالة الأحرف) لكل من له اسم دخول
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_username
  ON staff (lower(username)) WHERE username IS NOT NULL;

-- فهارس للاستعلامات الشائعة
CREATE INDEX IF NOT EXISTS idx_tables_restaurant ON tables(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_menu_categories_restaurant ON menu_categories(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_menu_items_restaurant ON menu_items(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_menu_item_addons_item ON menu_item_addons(menu_item_id);
CREATE INDEX IF NOT EXISTS idx_order_item_addons_item ON order_item_addons(order_item_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_status ON orders(restaurant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_staff_restaurant ON staff(restaurant_id);
