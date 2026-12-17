// [اسم المنصة] — ملف دخول Cloudflare Worker
// يغلّف خادم Node.js الحالي (server.js) كما هو عبر httpServerHandler
// من cloudflare:node (يتطلب nodejs_compat وتاريخ توافق 2025-09-01 فأحدث،
// راجع wrangler.toml)، ويحقن روابط Cloudflare في الخادم:
// - DB: قاعدة D1 (SQLite) — كل بيانات المنصة وحسابات الطاقم.
// - ASSETS: ملفات public/ عبر Workers Static Assets (run_worker_first
//   حتى تمر الصفحات المحمية على فحص تسجيل الدخول أولًا).
// - UPLOADS: حاوية R2 لحفظ صور المنتجات المرفوعة بدل القرص، وتُعرض
//   من نفس رابط /uploads/<اسم فريد> كما في التشغيل المحلي.
// الأسرار (ADMIN_* و SESSION_SECRET) تُضبط بـ `wrangler secret put`
// أو من لوحة Cloudflare — لا تُكتب في الكود أبدًا.
import { httpServerHandler } from 'cloudflare:node';
import { env } from 'cloudflare:workers';

// نقل vars/secrets إلى process.env قبل تحميل server.js لأنه يقرأ إعداده
// منها عند التحميل (نفس سلوك ملف .env محليًا).
const ENV_KEYS = [
  'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'SESSION_SECRET',
  'COOKIE_SECURE', 'SCRYPT_N',
];
for (const key of ENV_KEYS) {
  if (env[key] !== undefined && !process.env[key]) process.env[key] = String(env[key]);
}

const serverModule = await import('../server.js');
const { createAppServer, setRuntime } = serverModule.default || serverModule;

setRuntime({ assets: env.ASSETS, uploadsBucket: env.UPLOADS, db: env.DB });

const server = createAppServer();
server.listen(8080);

export default httpServerHandler({ port: 8080 });
