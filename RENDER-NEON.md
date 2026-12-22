# AquaMatch على Render وNeon، بدون بطاقة

النسخة دي تجهيز قبل النشر. مفيش حساب اتعمل أو موقع اترفع. Neon بيقول إن خطة Free مش محتاجة بطاقة. Render بيوفر خطة Free من غير وسيلة دفع، لكن ممكن يطلب بطاقة للتحقق لبعض الحسابات. لو ظهر الطلب، **قف وما تدخلش بطاقة وما تختارش خطة مدفوعة**.

## 1. GitHub: أنت تعمل الحساب وتحط الكود

1. استخدم حسابك على [GitHub](https://github.com/) أو اعمل حساب. أنشئ repository خاص (**Private**) باسم زي `aquamatch`.
2. فك الملف. داخل الـrepo على GitHub اختار **Add file → Upload files** (أو **uploading an existing file** لو الـrepo فاضي)، وارفع محتويات مجلد `app` مع الحفاظ على المجلدات. المفروض `package.json` يبقى ظاهر في أول صفحة للـrepo. ضمّن `.gitignore` و`.nvmrc` لو متصفحك مخفي الملفات اللي أولها نقطة. اختار **Commit changes** على فرع `main`.
3. ارفع الكود بس. متحطش قاعدة بيانات محلية، نسخ احتياطية، ملفات `.env`، أو أسرار في الـrepo، حتى لو خاص.

## 2. Neon: أنت تعمل مشروع Free وتاخد رابط الاتصال

1. افتح [Neon Console](https://console.neon.tech/) واستخدم حسابك أو اعمل حساب. اختار **Free** ثم **New Project**. اختار منطقة قريبة من منطقة Render اللي هتستخدمها حسب الاختيارات المتاحة.
2. من **Connect** اختار الفرع الأساسي وقاعدة `neondb` (أو الاسم اللي اخترته) والـrole اللي عنده صلاحية إنشاء الجداول. فعّل **Connection pooling** وانسخ رابط Postgres الكامل، بما فيه `sslmode` و`channel_binding` لو موجودين.
3. الرابط فيه كلمة مرور. حطه بس في Render في `DATABASE_URL`، مش في GitHub أو الشات. من غير `DATABASE_URL` الخدمة هترفض تبدأ على Render بدل ما تحفظ البيانات على ملفات مؤقتة. مش محتاج تنفّذ SQL بإيدك: AquaMatch بيعمل الجداول أول تشغيل. الوضع ده يبدأ من غير أندية أو مدربين أو حسابات تجريبية. مفيش نقل تلقائي من SQLite.

## 3. Render: أنت تسمح بالوصول للـrepo وتبدأ نشر Free

1. افتح [Render Dashboard](https://dashboard.render.com/) واعمل حساب أو ادخل بحسابك. بعد **New → Web Service** اختار GitHub، ووافق على Render GitHub App للـrepo الخاص بالمشروع فقط. اختار الـrepo وفرع `main`.
2. اختار **Node** و**Free** (0.1 CPU و512 MB حسب Render). اختار أقرب منطقة متاحة لـNeon. **Root Directory** سيبه فاضي لو رفعت محتويات `app` زي الخطوات فوق؛ لو رفعت المجلد نفسه داخل الـrepo، حط `app`.

   | الإعداد | القيمة |
   |---|---|
   | Build Command | `npm ci --omit=dev` |
   | Start Command | `npm start` |
   | Health Check Path | `/healthz` |
   | Auto-Deploy | Off لو عايز توافق بنفسك على كل نشر بعد كده |

3. في **Environment** ضيف المتغيرات دي قبل **Deploy Web Service**:

   | المتغير | القيمة |
   |---|---|
   | `NODE_VERSION` | `22.24.0` |
   | `NODE_ENV` | `production` |
   | `NODE_OPTIONS` | `--max-old-space-size=192` |
   | `HOST` | `0.0.0.0` |
   | `DATABASE_URL` | رابط Neon المجمّع، كسِرّ |
   | `AQUAMATCH_SECURE_COOKIES` | `1` |
   | `AQUAMATCH_BOOTSTRAP_ADMIN_EMAIL` | إيميل إدارة تملكه |
   | `AQUAMATCH_BOOTSTRAP_ADMIN_PASSWORD` | كلمة مرور قوية وفريدة، 14 حرف على الأقل وفيها حروف وأرقام. اكتبها بنفسك في Render |
   | `AQUAMATCH_BOOTSTRAP_ADMIN_NAME` | اختياري، الاسم الظاهر للإدارة |
   | `AQUAMATCH_PRIVACY_CONTACT` | اختياري، لو هتستخدم عنوان مختلف لطلبات الخصوصية |

   متحطش `PORT`؛ Render بيوفره تلقائياً (الافتراضي 10000). متحطش `AQUAMATCH_DB` أو `AQUAMATCH_DATA_DIR`، ومتركبش قرص. سيب `AQUAMATCH_SEED_DEMO` بدون إعداد إلا لو بتعمل بيئة اختبار ببيانات وهمية. `AQUAMATCH_SEED_DEMO=1` بيضيف كتالوج وهمي لقاعدة فاضية، ومبيعملش حسابات بكلمات مرور مشتركة.
4. بعد أول تشغيل، افتح رابط HTTPS اللي Render أظهره (`.onrender.com`)، وتأكد إن `/api/health` بيرجع `ok: true`. سجّل دخول كأدمن. بعد ما تتأكد، احذف متغيرات `AQUAMATCH_BOOTSTRAP_ADMIN_*` من **Environment** وأعد النشر إذا Render طلبه. الحساب محفوظ في Neon. المتغيرات دي بتنشئ أول أدمن فقط، ومبتغيرش كلمة مرور الأدمن الموجود.
5. ضيف أو استورد بيانات المدربين والأندية من بوابة الإدارة. اعمل حجز تجريبي بحساب سباح منفصل، وتأكّد من ظهوره عند المدرب من غير رقم ولي الأمر، ومن استمرار الحجز بعد إعادة تشغيل السيرفر. خليك على بيانات وهمية لحد مراجعة نص الخصوصية وصلاحيات أولياء الأمور.

الرابط الافتراضي فيه HTTPS من Render. تقدر تختبر تثبيت الـPWA منه. تنبيهات الجهاز تحتاج مفاتيح VAPID منفصلة وإذن من الجهاز، كما في `PRODUCTION.md`. سجل التنبيهات داخل التطبيق بيشتغل بدون المفاتيح.

## إيه اللي مختلف في Free؟

- Render بينوّم خدمة Free بعد **15 دقيقة** بدون طلبات واردة. أول طلب ممكن يشوف شاشة انتظار حوالي **دقيقة** حسب Render. Neon Free بينوّم الـcompute بعد **5 دقايق** خمول. الاتنين ممكن يضيفوا وقت انتظار؛ مفيش وعد بزمن ثابت.
- الجلسات والحجوزات والرسائل والتنبيهات محفوظة في Neon، ومش بتضيع بالسكون أو إعادة تشغيل Render. عدّادات الحد من المحاولات موجودة في ذاكرة Node وبتبدأ من جديد بعد إعادة التشغيل.
- عملية التطبيق مش بتنفذ شغل وهي نايمة. لو تنبيه Push فشل واتحط في الطابور، يحاول مرة تانية لما الخدمة تصحى لو لسه في وقت المحاولة. مفيش إرسال Email/SMS أو خدمة خلفية دايمة.
- ملفات Render المؤقتة بتضيع عند السكون أو إعادة النشر. أوامر نسخ واسترجاع ملفات SQLite (`npm run backup` و`npm run restore`) للنسخة المحلية فقط. استيراد وتصدير كتالوج JSON من المتصفح مستمر. `npm run check` و`npm run purge` يقبلوا اتصال Neon من جهاز موثوق؛ وضع الحذف معاينة افتراضياً، و`npm run purge -- --apply` ينفّذ الحذف. مفيش مهمة حذف مجدولة تلقائياً.
- للنسخ الاحتياطي من Neon، استخدم اتصال **Direct** و`pg_dump` / `pg_restore` على جهاز تحت حسابك، وخزّن النسخة خارج Render في مكان خاص ومشفّر. اضبط `PGHOST` و`PGUSER` و`PGDATABASE` و`PGSSLMODE=verify-full` و`PGCHANNELBINDING=require` من اتصال Neon المباشر. حط كلمة المرور في `PGPASSFILE` خاص بصلاحية `600`، مش في الأمر أو الشات:

   ```bash
   umask 077
   mkdir -p "$HOME/aquamatch-backups"
   backup="$HOME/aquamatch-backups/aquamatch-$(date -u +%Y%m%dT%H%M%SZ).dump"
   pg_dump --format=custom --file="$backup"
   pg_restore --list "$backup"
   ```

   لو هتجدولها كل ليلة، الجدولة على الجهاز الخاص اللي خارج Render. جرّب استرجاع النسخة في قاعدة اختبار منفصلة قبل الاعتماد عليها. متخزنش النسخ في GitHub.
- الكوتا في Render وNeon بتتطبق على الحسابات المجانية. راجع صفحة الاستخدام، ولو ظهر طلب بطاقة أو ترقية، قف بدل ما تضيف وسيلة دفع.

## الاختبار المحلي والمراجع

`npm ci && npm test` يشغّل اختبارات SQLite. لاختبار Postgres حقيقي، اضبط `AQUAMATCH_TEST_POSTGRES_URL` على **قاعدة اختبار فقط** فيها صلاحية إنشاء وحذف schema، ثم `node --test tests/postgres.test.mjs`. الاختبار بيعمل schemas مؤقتة ويحذفها بعده. تشغيل `npm start` مع `DATABASE_URL` يستخدم Postgres؛ من غيره، نفس التطبيق يستخدم SQLite.

اتجرّب على Node 22 وPostgreSQL 17.12 حقيقي محلياً. اختبار تشغيل بإعدادات production وTLS مع استعلامات متزامنة سجّل ذروة ذاكرة حوالي 95 MiB لعملية Node، واسترجع الجلسة والسجل بعد إعادة التشغيل من غير مجلد بيانات محلي. الاختبار ده مش اختبار أداء Render نفسه أو قيود CPU بتاعته، ومفيش نشر اتعمل للتحقق من Render أو Neon.

- [Render Free: السكون والتخزين والحدود](https://render.com/docs/free)
- [Render Web Services: إعداد Node والمنفذ](https://render.com/docs/web-services)
- [موارد خطة Free على Render](https://render.com/docs/compute-plans)
- [ربط GitHub على Render](https://render.com/docs/github)
- [Render: طلب بطاقة للتحقق لبعض الحسابات](https://community.render.com/t/want-free-instance/18762)
- [Neon Free: بدون بطاقة](https://neon.com/pricing)
- [Neon: اختيار رابط pooled أو direct](https://neon.com/docs/connect/connect-from-any-app)
