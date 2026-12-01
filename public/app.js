// [اسم المنصة] — منطق مشترك
// مصدر البيانات الوحيد هو قاعدة البيانات (Supabase) عبر خادم Node.js
// ونقاط /api/*. لا توجد بيانات تجريبية، ولا تُحفظ أي بيانات في المتصفح.
(function () {
  'use strict';

  async function api(path, options) {
    const res = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, options || {}));
    let body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    if (!res.ok) {
      const msg = (body && (body.error || body.message)) || ('خطأ في الخادم: ' + res.status);
      throw new Error(msg);
    }
    return body;
  }

  let configCache = null;
  async function getConfig() {
    if (configCache) return configCache;
    try { configCache = await api('/api/config'); } catch (e) { configCache = { supabaseConfigured: false }; }
    return configCache;
  }
  async function isConfigured() { return (await getConfig()).supabaseConfigured; }

  // --- قراءة من قاعدة البيانات ---
  async function getRestaurants() {
    try {
      const data = await api('/api/restaurants');
      return { configured: data.configured !== false, restaurants: data.restaurants || [] };
    } catch (e) { return { configured: false, restaurants: [] }; }
  }
  async function getMenu(restaurantId) {
    try {
      const data = await api('/api/menu?restaurant=' + encodeURIComponent(restaurantId));
      return { configured: data.configured !== false, categories: data.categories || [], items: data.items || [] };
    } catch (e) { return { configured: false, categories: [], items: [] }; }
  }
  async function getTables(restaurantId) {
    try {
      const data = await api('/api/tables?restaurant=' + encodeURIComponent(restaurantId));
      return data.tables || [];
    } catch (e) { return []; }
  }
  async function getOrders(restaurantId, status) {
    try {
      let path = '/api/orders';
      const q = new URLSearchParams();
      if (restaurantId) q.set('restaurant', restaurantId);
      if (status) q.set('status', status);
      if (String(q)) path += '?' + q.toString();
      const data = await api(path);
      return Array.isArray(data) ? data : (data.orders || []);
    } catch (e) { return []; }
  }

  // --- كتابة في قاعدة البيانات ---
  async function createOrder(restaurantId, table, items, note) {
    const payload = {
      restaurantId, table: Number(table) || 1, note: note || '',
      items: items.map((it) => ({
        menuItemId: it.itemId || null,
        name: it.name, price: itemUnitPrice(it), basePrice: Number(it.price) || 0,
        qty: it.qty,
        addons: (it.addons || []).map((a) => ({ id: a.id || null, name: a.name, price: Number(a.price) || 0 })),
      })),
    };
    return api('/api/orders', { method: 'POST', body: JSON.stringify(payload) });
  }
  async function setOrderStatus(id, status) {
    return api('/api/orders/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ status }) });
  }
  async function addRestaurant(data) {
    return api('/api/restaurants', { method: 'POST', body: JSON.stringify(data) });
  }
  async function setRestaurantActive(id, isActive) {
    return api('/api/restaurants/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ is_active: isActive }) });
  }
  async function addCategory(restaurantId, name) {
    return api('/api/menu/categories', { method: 'POST', body: JSON.stringify({ restaurantId, name }) });
  }
  async function addMenuItem(item) {
    return api('/api/menu/items', { method: 'POST', body: JSON.stringify(item) });
  }
  async function deleteMenuItem(id) {
    return api('/api/menu/items/' + encodeURIComponent(id), { method: 'DELETE' });
  }
  async function addMenuItemAddon(itemId, restaurantId, name, price) {
    return api('/api/menu/addons', { method: 'POST', body: JSON.stringify({ menuItemId: itemId, restaurantId, name, price }) });
  }
  async function deleteMenuItemAddon(id) {
    return api('/api/menu/addons/' + encodeURIComponent(id), { method: 'DELETE' });
  }
  async function addTable(restaurantId, tableNumber) {
    return api('/api/tables', { method: 'POST', body: JSON.stringify({ restaurantId, tableNumber }) });
  }

  // --- الإضافات (add-ons) ---
  // سعر الإضافة الواحدة يضاف لسعر الصنف الأساسي، لكل وحدة.
  function addonsTotal(addons) {
    return (addons || []).reduce((s, a) => s + (Number(a.price) || 0), 0);
  }
  // سعر الوحدة الواحدة = السعر الأساسي + مجموع الإضافات المختارة
  function itemUnitPrice(item) {
    return (Number(item.price) || 0) + addonsTotal(item.addons);
  }
  // نص الإضافات للعرض، مثل: "جبنة إضافية (+15 جنيه)، صوص خاص (+10 جنيه)"
  // الإضافة المجانية (سعر 0) تظهر بدون سعر: "ثلج إضافي (مجاني)"
  function formatAddons(item) {
    const list = item && item.addons ? item.addons : [];
    if (!list.length) return '';
    return list.map((a) => {
      const p = Number(a.price) || 0;
      return p > 0 ? a.name + ' (+' + p + ' جنيه)' : a.name + ' (مجاني)';
    }).join('، ');
  }

  function statusLabel(s) {
    return s === 'new' ? 'جديد' : s === 'ready' ? 'جاهز' : s === 'served' ? 'تم التقديم' : s;
  }
  function fmt(n) { return Number(n).toLocaleString('ar-EG') + ' جنيه'; }
  function timeOf(iso) {
    try { return new Date(iso).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
  }
  function param(name) { return new URLSearchParams(location.search).get(name); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  // التحديث الدوري: polling كل 3 ثوانٍ
  function onOrdersChange(fn) { setInterval(fn, 3000); }

  // رسالة الحالة الفارغة الموحدة عند عدم تهيئة قاعدة البيانات
  const SETUP_MSG = 'قاعدة البيانات غير مُهيأة بعد. نفّذ supabase/schema.sql في Supabase، واملأ ملف .env (SUPABASE_URL والمفاتيح)، ثم أضف مطعمًا وقائمة من لوحة المدير — راجع README.md.';

  window.QR = {
    api, getConfig, isConfigured,
    getRestaurants, getMenu, getTables, getOrders,
    createOrder, setOrderStatus,
    addRestaurant, setRestaurantActive, addCategory,
    addMenuItem, deleteMenuItem, addMenuItemAddon, deleteMenuItemAddon, addTable,
    statusLabel, fmt, timeOf, param, esc, onOrdersChange,
    addonsTotal, itemUnitPrice, formatAddons, SETUP_MSG,
  };
})();
