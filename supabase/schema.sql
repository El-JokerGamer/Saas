-- [اسم المنصة] — منصة إدارة المطاعم عبر QR
-- Supabase (PostgreSQL) — نفّذ هذا الملف في SQL Editor في Supabase
-- كل جدول يحمل restaurant_id لعزل بيانات كل مطعم (Multi-Tenant)

-- ===================== المطاعم =====================
create table if not exists restaurants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text,
  slug text unique,
  phone text,
  address text,
  logo_url text,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ===================== الطاولات =====================
create table if not exists tables (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references restaurants(id) on delete cascade,
  table_number int not null,
  qr_code text, -- رابط القائمة الخاص بالطاولة، مثل: /menu?restaurant=<id>&table=5
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (restaurant_id, table_number)
);

-- ===================== تصنيفات القائمة =====================
create table if not exists menu_categories (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references restaurants(id) on delete cascade,
  name text not null,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

-- ===================== أصناف القائمة =====================
create table if not exists menu_items (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references restaurants(id) on delete cascade,
  category_id uuid references menu_categories(id) on delete set null,
  name text not null,
  description text,
  price numeric(10,2) not null default 0,
  image_url text, -- رابط صورة المنتج (اختياري): تُرفع الصورة على Supabase Storage أو أي استضافة صور ويُلصق رابطها هنا؛ لا صور جاهزة في قاعدة البيانات
  is_available boolean not null default true,
  created_at timestamptz not null default now()
);

-- ===================== الطلبات =====================
-- الحالة: 'new' جديد، 'ready' جاهز، 'served' تم التقديم
create table if not exists orders (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references restaurants(id) on delete cascade,
  table_id uuid references tables(id) on delete set null,
  table_number int not null,
  status text not null default 'new'
    check (status in ('new', 'ready', 'served')),
  total numeric(10,2) not null default 0,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references orders(id) on delete cascade,
  restaurant_id uuid not null references restaurants(id) on delete cascade,
  menu_item_id uuid references menu_items(id) on delete set null,
  name text not null,
  price numeric(10,2) not null default 0,
  quantity int not null default 1,
  created_at timestamptz not null default now()
);

-- ===================== إضافات الأصناف =====================
-- الإضافات التي يحددها مدير المطعم لكل صنف (مثال: جبنة إضافية +15 جنيه).
-- العميل يختار منها عند الطلب؛ السعر 0 يعني إضافة مجانية.
create table if not exists menu_item_addons (
  id uuid primary key default gen_random_uuid(),
  menu_item_id uuid not null references menu_items(id) on delete cascade,
  restaurant_id uuid not null references restaurants(id) on delete cascade,
  name text not null,
  price numeric(10,2) not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ===================== إضافات الطلب =====================
-- نسخة من الإضافة وقت الطلب (الاسم والسعر)، حتى لو غيّر المدير الإضافة لاحقًا
-- يبقى سعر الطلب القديم ثابتًا. price هنا سعر الإضافة للوحدة الواحدة.
create table if not exists order_item_addons (
  id uuid primary key default gen_random_uuid(),
  order_item_id uuid not null references order_items(id) on delete cascade,
  addon_id uuid references menu_item_addons(id) on delete set null,
  addon_name text not null,
  price numeric(10,2) not null default 0,
  created_at timestamptz not null default now()
);

-- ===================== العاملون =====================
-- الدور: 'manager' مدير مطعم، 'kitchen' مطبخ، 'waiter' نادل
create table if not exists staff (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid references restaurants(id) on delete cascade,
  user_id uuid, -- يربط بـ auth.users في Supabase عند تفعيل تسجيل الدخول
  name text not null,
  role text not null check (role in ('manager', 'kitchen', 'waiter')),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- فهارس للاستعلامات الشائعة
create index if not exists idx_tables_restaurant on tables(restaurant_id);
create index if not exists idx_menu_categories_restaurant on menu_categories(restaurant_id);
create index if not exists idx_menu_items_restaurant on menu_items(restaurant_id);
create index if not exists idx_menu_item_addons_item on menu_item_addons(menu_item_id);
create index if not exists idx_order_item_addons_item on order_item_addons(order_item_id);
create index if not exists idx_orders_restaurant_status on orders(restaurant_id, status, created_at);
create index if not exists idx_order_items_order on order_items(order_id);

-- ============================================================
-- تفعيل Row Level Security (RLS) على كل الجداول
-- الخادم (server.js) يستخدم SUPABASE_SERVICE_ROLE_KEY فيتخطى RLS،
-- أما الوصول المباشر من المتصفح فيخضع للسياسات أدناه.
-- ============================================================
alter table restaurants enable row level security;
alter table tables enable row level security;
alter table menu_categories enable row level security;
alter table menu_items enable row level security;
alter table menu_item_addons enable row level security;
alter table orders enable row level security;
alter table order_items enable row level security;
alter table order_item_addons enable row level security;
alter table staff enable row level security;

-- ============================================================
-- سياسات RLS جاهزة (أمثلة — فعّل منها ما يناسب إعدادك):
-- الفكرة: كل مستخدم مسجّل يحمل restaurant_id في app_metadata
-- (auth.jwt() -> 'app_metadata' ->> 'restaurant_id').
--
-- 1) قراءة عامة لقائمة مطعم مفعّل (للعميل بدون تسجيل):
-- create policy "public_menu_read" on menu_categories for select
--   using (exists (select 1 from restaurants r
--                  where r.id = menu_categories.restaurant_id and r.is_active));
-- create policy "public_menu_items_read" on menu_items for select
--   using (exists (select 1 from restaurants r
--                  where r.id = menu_items.restaurant_id and r.is_active));
-- create policy "public_addons_read" on menu_item_addons for select
--   using (exists (select 1 from restaurants r
--                  where r.id = menu_item_addons.restaurant_id and r.is_active));
-- 2) إنشاء الطلبات للعميل (إدراج فقط، دون قراءة طلبات الآخرين):
-- create policy "public_orders_insert" on orders for insert with check (true);
-- create policy "public_order_items_insert" on order_items for insert with check (true);
-- create policy "public_order_item_addons_insert" on order_item_addons for insert with check (true);
-- 3) طاقم المطعم (مدير/مطبخ/نادل) — قراءة وتحديث طلبات مطعمه فقط:
-- create policy "staff_orders" on orders for all
--   using (restaurant_id = (auth.jwt() -> 'app_metadata' ->> 'restaurant_id')::uuid);
-- 4) المشرف العام (Super Admin) — إدارة كل المطاعم:
-- create policy "super_admin_all" on restaurants for all
--   using ((auth.jwt() -> 'app_metadata' ->> 'role') = 'super_admin');
-- ============================================================

-- ============================================================
-- مثال توضيحي فقط — معطّل ولا يُنفَّذ
-- هذا القسم كله تعليقات. إن أردت إدخال أول مطعم وقائمة يدويًا
-- للتجربة بعد إنشاء الجداول، انسخ هذه الأسطر وأزل علامة -- من
-- بدايتها، واستبدل القيم بأسماء وأسعار مطعمك الحقيقية، ثم نفّذها
-- مرة واحدة في SQL Editor. لا توجد أي بيانات جاهزة في هذا الملف.
-- ============================================================
-- insert into restaurants (name, description, phone, address) values
--   ('اسم مطعمك هنا', 'وصف مختصر للمطعم', '01xxxxxxxxx', 'عنوان المطعم');
-- -- بعد الإدخال، خذ id المطعم من جدول restaurants واستخدمه أدناه:
-- -- insert into menu_categories (restaurant_id, name, sort_order)
-- --   values ('<restaurant_id>', 'التصنيف الأول', 1);
-- -- insert into menu_items (restaurant_id, category_id, name, description, price)
-- --   values ('<restaurant_id>', '<category_id>', 'اسم الصنف', 'وصف الصنف', 100);
-- -- insert into menu_item_addons (menu_item_id, restaurant_id, name, price)
-- --   values ('<menu_item_id>', '<restaurant_id>', 'إضافة مثال', 15);
