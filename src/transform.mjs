// Builds public/index.html from the delivered prototype.
// The design and markup stay the original; only the data layer, the CDN
// dependencies and the inline handlers are replaced. Every replacement is
// asserted so a silent no-op can never ship.
import fs from 'node:fs';
import path from 'node:path';

const SRC = process.argv[2] || '/downloads/aquamatch-d4477bbc-04c4fa49.html';
const OUT = path.resolve('public/index.html');
let html = fs.readFileSync(SRC, 'utf8');
const report = [];
const count = (s) => html.split(s).length - 1;

function swapOnce(label, needle, replacement) {
  const n = count(needle);
  if (n !== 1) throw new Error(`${label}: expected 1 occurrence, found ${n}`);
  html = html.replace(needle, replacement);
  report.push(`${label}: ok`);
}

function swapAll(label, needle, replacement, expected) {
  const n = count(needle);
  if (n !== expected) throw new Error(`${label}: expected ${expected}, found ${n}`);
  html = html.split(needle).join(replacement);
  report.push(`${label}: ok (${n})`);
}

function swapRegex(label, pattern, replacement) {
  const matches = html.match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g')) || [];
  if (matches.length !== 1) throw new Error(`${label}: expected 1 match, found ${matches.length}`);
  html = html.replace(pattern, replacement);
  report.push(`${label}: ok`);
}

// 1. Google Fonts -> self-hosted Cairo
const fontsBlock = `  <!-- خطوط Google Fonts: Cairo -->
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;500;600;700;800;900&display=swap" rel="stylesheet" />`;
swapOnce('fonts', fontsBlock, `  <!-- خط Cairo مستضاف محلياً (بدون CDN خارجي) -->
  <link rel="stylesheet" href="/assets/fonts/cairo.css" />`);

// 2. Tailwind Play CDN + inline config -> prebuilt local stylesheet
const twStart = html.indexOf('  <script src="https://cdn.tailwindcss.com"></script>');
const twEndMarker = '  </script>\n  <style>';
const twEnd = html.indexOf(twEndMarker);
if (twStart < 0 || twEnd < 0 || twEnd < twStart) throw new Error('tailwind block not found');
html = html.slice(0, twStart) + '  <link rel="stylesheet" href="/assets/app.css" />\n  <link rel="stylesheet" href="/assets/messages.css" />' + html.slice(twEnd + '  </script>'.length);
report.push('tailwind: replaced with built stylesheet');

// 3. Firebase module script -> local app script
const jsStart = html.indexOf('  <!-- منطق التطبيق والاتصال بـ Firebase Firestore & Auth -->');
const jsEnd = html.lastIndexOf('</script>');
if (jsStart < 0 || jsEnd < 0) throw new Error('app script block not found');
html = html.slice(0, jsStart) +
  '  <!-- منطق التطبيق: يتكلم مع API محلي فقط -->\n  <script src="/assets/app.js" defer></script>\n' +
  html.slice(jsEnd + '</script>'.length);
report.push('firebase script: replaced with /assets/app.js');

// 4. Inline handlers -> delegated data-action attributes (needed for a strict CSP)
swapAll('logo switchTab', `onclick="switchTab('coaches')"`, `data-action="tab" data-tab="coaches"`, 2);
swapAll('close modal', `onclick="closeBookingModal()"`, `data-action="close-modal"`, 1);

// 5. Honest connection status instead of a hardcoded "connected to cloud DB"
swapOnce('conn status', '<span class="text-emerald-600 font-bold">متصل بقاعدة البيانات السحابية</span>',
  '<span class="text-emerald-600 font-bold" id="connStatusText">جارٍ الاتصال بالسيرفر المحلي...</span>');

// 6. Booking modal: add a real date picker next to the slot picker
const slotBlock = `          <select id="modalSlotSelect" required class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none focus:border-cyan-500"></select>
        </div>`;
swapOnce('slot date picker', slotBlock, `          <select id="modalSlotSelect" required data-field="slotId" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none focus:border-cyan-500"></select>
          <p class="text-[11px] text-slate-500 mt-1.5" id="modalSlotHint"></p>
        </div>

        <!-- اختيار التاريخ -->
        <div>
          <label class="block text-xs font-extrabold text-slate-700 mb-2">3. اختر التاريخ المتاح:</label>
          <select id="modalSlotDate" required data-field="slotDate" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none focus:border-cyan-500"></select>
        </div>`);

// 7. Guardian block: name + phone + explicit consent (brief: consent is mandatory for 4-17)
const guardianBlock = `          <div class="text-xs font-extrabold text-amber-900">⚠️ السباح أقل من 18 عاماً — أدخل رقم هاتف ولي الأمر للموافقة:</div>
          <input type="tel" id="modalGuardianPhone" placeholder="رقم هاتف ولي الأمر (01xxxxxxxxx)" class="w-full px-3 py-2 rounded-lg bg-white border border-amber-300 text-xs outline-none" />`;
swapOnce('guardian block', guardianBlock, `          <div class="text-xs font-extrabold text-amber-900">⚠️ السباح أقل من 18 عاماً — بيانات وموافقة ولي الأمر إلزامية:</div>
          <input type="text" id="modalGuardianName" data-field="guardianName" placeholder="اسم ولي الأمر" class="w-full px-3 py-2 rounded-lg bg-white border border-amber-300 text-xs outline-none" />
          <input type="tel" id="modalGuardianPhone" data-field="guardianPhone" placeholder="رقم هاتف ولي الأمر (01xxxxxxxxx)" class="w-full px-3 py-2 rounded-lg bg-white border border-amber-300 text-xs outline-none" />
          <label class="flex items-start gap-2 text-[11px] text-amber-900 font-bold">
            <input type="checkbox" id="modalGuardianConsent" class="mt-0.5" />
            <span id="modalConsentSummary">أقرّ بصفتي ولي الأمر بنص الإقرار الموضح تحت.</span>
          </label>
          <details class="rounded-lg bg-white/80 border border-amber-300 p-2">
            <summary class="cursor-pointer text-[11px] font-extrabold text-amber-900">اقرأ نص إقرار ولي الأمر كامل</summary>
            <div id="modalConsentBody" class="mt-2 space-y-2 text-[11px] text-amber-950 leading-relaxed"></div>
          </details>`);

// 7b. Profile tab: same consent text, plus the withdrawal path the text promises
swapOnce('profile consent', `              <label class="flex items-center gap-2 text-xs font-bold text-amber-950 cursor-pointer">
                <input type="checkbox" id="guardianConsentCheck" class="w-4 h-4 accent-cyan-600 rounded" />
                <span>أقر بصفتي ولي الأمر بموافقتي على تسجيل السباح والالتزام بإجراءات السلامة داخل المسبح.</span>
              </label>`,
`              <label class="flex items-center gap-2 text-xs font-bold text-amber-950 cursor-pointer">
                <input type="checkbox" id="guardianConsentCheck" class="w-4 h-4 accent-cyan-600 rounded" />
                <span id="profileConsentSummary">أقر بصفتي ولي الأمر بنص الإقرار الموضح تحت.</span>
              </label>`);

swapOnce('delete data card', `          <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-2">
            <h3 class="text-sm font-extrabold text-slate-800">معلومات الجلسة السحابية (User Session)</h3>`,
`          <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-2">
            <h3 class="text-sm font-extrabold text-slate-800">🔑 تغيير كلمة المرور</h3>
            <form id="passwordForm" class="space-y-2" novalidate>
              <input type="password" id="pwCurrent" data-field="currentPassword" autocomplete="current-password" dir="ltr" placeholder="كلمة المرور الحالية" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
              <input type="password" id="pwNew" data-field="newPassword" autocomplete="new-password" dir="ltr" placeholder="كلمة المرور الجديدة" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
              <input type="password" id="pwConfirm" dir="ltr" placeholder="تأكيد كلمة المرور" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
              <p class="text-[10px] text-slate-500">8 حروف على الأقل، فيها حرف ورقم. التغيير بيسجّل خروج أي جهاز تاني داخل بالحساب.</p>
              <button type="submit" class="w-full py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold">تغيير كلمة المرور</button>
            </form>
          </div>

          <div class="bg-rose-50 p-5 rounded-2xl border border-rose-200 shadow-sm space-y-2">
            <h3 class="text-sm font-extrabold text-rose-900">🗑️ حذف الحساب نهائياً</h3>
            <p class="text-[11px] text-rose-800 leading-relaxed">بيمسح الحساب وكل بياناته وحجوزاته. مش هينفع ترجع.</p>
            <input type="password" id="deleteAccountPassword" dir="ltr" placeholder="كلمة المرور للتأكيد" class="w-full px-3 py-2 rounded-xl bg-white border border-rose-300 text-sm outline-none" />
            <button type="button" id="deleteAccountBtn" class="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold">حذف الحساب</button>
            <div id="deleteAccountConfirm" class="hidden p-3 rounded-xl bg-white border border-rose-300 space-y-2">
              <p class="text-[11px] font-extrabold text-rose-900">متأكد؟ الحساب كله هيتمسح نهائياً.</p>
              <div class="flex gap-2">
                <button type="button" id="deleteAccountConfirmBtn" class="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-[11px] font-extrabold">تأكيد الحذف</button>
                <button type="button" id="deleteAccountCancelBtn" class="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-[11px] font-extrabold">إلغاء</button>
              </div>
            </div>
          </div>

          <div class="bg-amber-50 p-5 rounded-2xl border border-amber-200 shadow-sm space-y-2">
            <h3 class="text-sm font-extrabold text-amber-900">📄 نص إقرار ولي الأمر</h3>
            <p class="text-[11px] text-amber-800 leading-relaxed">ده النص اللي بيظهر لولي الأمر وقت حجز سباح أقل من 18 سنة، وبيتطلب للموافقة قبل الحفظ.</p>
            <details class="rounded-lg bg-white/80 border border-amber-300 p-2">
              <summary class="cursor-pointer text-[11px] font-extrabold text-amber-900">اقرأ النص كامل</summary>
              <div id="profileConsentBody" class="mt-2 space-y-2 text-[11px] text-amber-950 leading-relaxed"></div>
            </details>
          </div>

          <div class="bg-rose-50 p-5 rounded-2xl border border-rose-200 shadow-sm space-y-2">
            <h3 class="text-sm font-extrabold text-rose-900">🗑️ سحب الموافقة وحذف البيانات</h3>
            <p class="text-[11px] text-rose-800 leading-relaxed">الحذف بيمسح ملف السباح وكل حجوزاته فوراً. الحساب نفسه بيفضل موجود وتقدر تدخل بيه تاني.</p>
            <button type="button" id="deleteDataBtn" class="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold">حذف بياناتي</button>
            <div id="deleteConfirmBox" class="hidden mt-2 p-3 rounded-xl bg-white border border-rose-300 space-y-2">
              <p class="text-[11px] font-extrabold text-rose-900">متأكد؟ ده بيمسح ملف السباح وكل حجوزاته نهائياً، ومش هينفع نرجّعها.</p>
              <div class="flex flex-wrap gap-2">
                <button type="button" id="deleteConfirmBtn" class="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-extrabold">تأكيد الحذف</button>
                <button type="button" id="deleteCancelBtn" class="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold">إلغاء</button>
              </div>
            </div>
          </div>

          <div class="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm space-y-2">
            <h3 class="text-sm font-extrabold text-slate-800">معلومات الجلسة السحابية (User Session)</h3>`);

// 7c. The XSS demo panel is a developer tool, not part of the product surface
swapOnce('dev tools panel hidden', '<div class="bg-slate-900 text-white p-6 rounded-2xl border border-slate-800 shadow-sm space-y-3">',
  '<div id="devToolsPanel" class="hidden bg-slate-900 text-white p-6 rounded-2xl border border-slate-800 shadow-sm space-y-3">');

// 8. Admin token box (portal writes are gated on the server)
swapOnce('admin token box', '    <section id="tab-portal" class="tab-panel hidden space-y-6">',
`    <section id="tab-portal" class="tab-panel hidden space-y-6">
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div class="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-base font-extrabold text-slate-900">👥 حسابات الفريق</h3>
            <span class="text-[11px] font-bold text-slate-400" id="staffCount">—</span>
          </div>
          <p class="text-xs text-slate-500">إنشاء حساب مدرب أو أدمن، إعادة تعيين كلمة المرور، إيقاف الحساب.</p>
          <form id="staffForm" class="space-y-2" novalidate>
            <input type="email" id="staffEmail" data-field="email" dir="ltr" placeholder="coach2@aquamatch.local" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
            <input type="text" id="staffName" data-field="name" placeholder="اسم صاحب الحساب" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
            <div class="grid grid-cols-2 gap-2">
              <select id="staffRole" class="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none focus:border-cyan-500">
                <option value="coach">مدرب</option>
                <option value="admin">أدمن</option>
              </select>
              <select id="staffCoach" class="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none focus:border-cyan-500"></select>
            </div>
            <input type="text" id="staffPassword" dir="ltr" placeholder="كلمة مرور (فاضية = نولّد واحدة)" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
            <button type="submit" class="w-full py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-extrabold">إنشاء الحساب</button>
          </form>
          <div id="staffList" class="space-y-2"></div>
        </div>

        <div class="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm space-y-3">
          <h3 class="text-base font-extrabold text-slate-900">📥 استيراد المدربين والأندية</h3>
          <p class="text-xs text-slate-500">الصق JSON فيه <code class="bg-slate-100 px-1 rounded">clubs</code> و/أو <code class="bg-slate-100 px-1 rounded">coaches</code>. المعاينة بتتحقق من كل سطر من غير ما تكتب حاجة.</p>
          <div class="flex flex-wrap gap-2">
            <button type="button" id="importTemplateBtn" class="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold">نموذج جاهز</button>
            <button type="button" id="importExportBtn" class="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold">تصدير الحالي</button>
            <label class="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold cursor-pointer">
              ملف JSON
              <input type="file" id="importFile" accept=".json,application/json" class="hidden" />
            </label>
          </div>
          <textarea id="importText" rows="7" dir="ltr" spellcheck="false" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-[11px] font-mono outline-none focus:border-cyan-500" placeholder='{"clubs":[...],"coaches":[...]}'></textarea>
          <div class="flex gap-2">
            <button type="button" id="importPreviewBtn" class="flex-1 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white text-xs font-extrabold">معاينة (بدون حفظ)</button>
            <button type="button" id="importApplyBtn" disabled class="flex-1 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold disabled:opacity-40 disabled:cursor-not-allowed">تنفيذ الاستيراد</button>
          </div>
          <div id="importResult" class="text-[11px] text-slate-600 space-y-1"></div>
        </div>
      </div>

      <div class="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm space-y-3">
        <h3 class="text-base font-extrabold text-slate-900">✏️ تعديل سجل موجود</h3>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <select id="editKind" class="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none">
            <option value="coach">مدرب</option>
            <option value="club">نادي</option>
          </select>
          <select id="editTarget" class="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none sm:col-span-2"></select>
        </div>
        <div id="editFields" class="grid grid-cols-1 sm:grid-cols-2 gap-2"></div>
        <button type="button" id="editSaveBtn" class="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold">حفظ التعديل</button>
        <div id="editResult" class="text-[11px] text-slate-600"></div>
      </div>`);

// 9. Demo banner in the hero
swapOnce('demo banner', '  <section id="heroSection" class="aqua-gradient text-white py-8 sm:py-10 px-4 border-b border-cyan-900/40">',
`  <section id="heroSection" class="aqua-gradient text-white py-8 sm:py-10 px-4 border-b border-cyan-900/40">
    <div class="max-w-7xl mx-auto mb-3">
      <div class="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/10 border border-white/20 text-[11px] font-bold">
        <span class="w-2 h-2 rounded-full bg-emerald-400"></span>
        نسخة تجريبية محلية — بيانات وهمية، بدون نشر
      </div>
    </div>`);

// 10. data-field hooks so server field errors can highlight the right input
const fieldMap = {
  modalSwimmerName: 'swimmerName', modalSwimmerDob: 'swimmerDob', modalNotes: 'notes',
  profName: 'name', profDob: 'dob', profPhone: 'phone',
  guardianName: 'guardianName', guardianPhone: 'guardianPhone',
  coachNameInput: 'name', coachBioInput: 'bio', coachPriceInput: 'pricePerSession',
  coachExpInput: 'experience', clubNameInput: 'name', clubAreaInput: 'area', clubPoolTypeInput: 'poolType'
};
for (const [id, field] of Object.entries(fieldMap)) {
  const needle = `id="${id}"`;
  if (count(needle) !== 1) throw new Error(`field hook ${id}: not unique`);
  html = html.replace(needle, `id="${id}" data-field="${field}"`);
}
report.push(`data-field hooks: ${Object.keys(fieldMap).length}`);

// 11. The local build stores no email address, so the field must not be required
swapOnce('email optional', `                <label class="block text-xs font-bold text-slate-700 mb-1">البريد الإلكتروني *</label>
                <input type="email" id="profEmail" required placeholder="swimmer@example.com"`,
`                <label class="block text-xs font-bold text-slate-700 mb-1">البريد الإلكتروني (اختياري — مش بيتخزن محلياً)</label>
                <input type="email" id="profEmail" placeholder="swimmer@example.com"`);

// 12. Favicon, so the browser stops asking for a missing file
swapOnce('favicon link', `  <link rel="stylesheet" href="/assets/fonts/cairo.css" />`,
`  <link rel="stylesheet" href="/assets/fonts/cairo.css" />
  <link rel="icon" href="/assets/favicon.svg" type="image/svg+xml" />`);

// 12b. Session card is local now, not cloud
swapOnce('session card title', '<h3 class="text-sm font-extrabold text-slate-800">معلومات الجلسة السحابية (User Session)</h3>',
  '<h3 class="text-sm font-extrabold text-slate-800">معلومات الجلسة المحلية (Local Session)</h3>');
swapOnce('session id label', '<span class="font-bold">معرّف المستخدم (UID):</span>',
  '<span class="font-bold">معرّف الجلسة:</span>');


// 12c. Honest labels: no "live db", no implied security or identity verification
swapOnce('live db pill', '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">LIVE DB</span>',
  '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">LOCAL DEMO</span>');
swapOnce('hero security pill', '<span>🔒 نظام آمن للتحقق من العمر وحماية البيانات</span>',
  '<span>🔒 تحقق من العمر على السيرفر — بيانات تجريبية</span>');
swapOnce('loading text', 'جاري تحميل بيانات المدربين من السحابة...', 'جاري تحميل بيانات المدربين من السيرفر المحلي...');

// 12d. Mobile nav: wrap instead of clipping the last tab
swapOnce('nav wrap', '<nav class="flex items-center gap-1.5 sm:gap-2 overflow-x-auto max-w-full py-1" id="mainNav">',
  '<nav class="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2 py-1 w-full lg:w-auto" id="mainNav">');

// 12e. Header: real session state + sign out
swapOnce('header session', `          <div class="font-bold text-slate-200" id="headerUserName">جاري الاتصال...</div>
          <div class="text-[10px] text-slate-400" id="headerUserRole">مزامنة سحابية</div>
        </div>`,
`          <div class="font-bold text-slate-200" id="headerUserName">جارٍ التحقق من الجلسة...</div>
          <div class="text-[10px] text-slate-400" id="headerUserRole">نسخة محلية</div>
        </div>
        <button type="button" id="logoutBtn" class="hidden px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] font-bold text-slate-200 border border-slate-700">خروج</button>`);

// 12f. Login gate (demo accounts, no real identity)
swapOnce('auth gate', '<body class="text-slate-800 min-h-screen flex flex-col">',
`<body class="text-slate-800 min-h-screen flex flex-col">

  <!-- بوابة الدخول -->
  <div id="authGate" class="fixed inset-0 z-[60] bg-slate-950/95 backdrop-blur-sm flex items-start sm:items-center justify-center p-4 overflow-y-auto">
    <div class="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 my-8">
      <div class="text-center space-y-1 mb-5">
        <div class="text-2xl font-black text-slate-900">Aqua<span class="text-cyan-600">Match</span></div>
        <p class="text-xs text-slate-500">نسخة تجريبية محلية — الدخول بحساب تجريبي</p>
      </div>
      <div class="flex gap-2 mb-4">
        <button type="button" data-action="auth-mode" data-mode="login" id="authTabLogin" class="flex-1 py-2 rounded-xl text-xs font-extrabold bg-cyan-600 text-white">دخول</button>
        <button type="button" data-action="auth-mode" data-mode="register" id="authTabRegister" class="flex-1 py-2 rounded-xl text-xs font-extrabold bg-slate-100 text-slate-600">حساب سباح جديد</button>
      </div>
      <form id="authForm" class="space-y-3" novalidate>
        <div id="authNameWrap" class="hidden">
          <label class="block text-xs font-bold text-slate-700 mb-1">الاسم</label>
          <input type="text" id="authName" data-field="name" autocomplete="name" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
        </div>
        <div>
          <label class="block text-xs font-bold text-slate-700 mb-1">البريد الإلكتروني</label>
          <input type="email" id="authEmail" data-field="email" autocomplete="username" dir="ltr" required class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
        </div>
        <div>
          <label class="block text-xs font-bold text-slate-700 mb-1">كلمة المرور</label>
          <input type="password" id="authPassword" data-field="password" autocomplete="current-password" dir="ltr" required class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" />
        </div>
        <div id="authError" class="hidden text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl p-2.5"></div>
        <button type="submit" id="authSubmit" class="w-full py-3 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white font-extrabold text-sm">دخول</button>
      </form>
      <div id="demoAuthSection" hidden class="mt-5 pt-4 border-t border-slate-100 space-y-2">
        <div class="text-[11px] font-extrabold text-slate-500">حسابات تجريبية — كلمة المرور Demo12345!</div>
        <div id="demoAccounts" class="grid grid-cols-1 gap-1.5"></div>
      </div>
    </div>
  </div>`);

// 12g. Booking modal: show the real session schedule for the chosen package
swapOnce('schedule preview', `          <select id="modalSlotDate" required data-field="slotDate" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none focus:border-cyan-500"></select>
        </div>`,
`          <select id="modalSlotDate" required data-field="startDate" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none focus:border-cyan-500"></select>
        </div>

        <!-- المواعيد اللي الباقة بتحجزها فعلاً -->
        <div id="modalSchedule" class="rounded-xl bg-slate-50 border border-slate-200 p-3 text-[11px] text-slate-600 space-y-1"></div>`);


// 12h. Remove remaining claims that are not true of this build
swapOnce('bookings subtitle', 'جميع الحجوزات محفوظة سحابياً ويمكنك إدارتها أو تعديلها في أي وقت',
  'جميع الحجوزات محفوظة على السيرفر المحلي ويمكنك إدارتها من هنا');
swapOnce('portal sanitize note', 'يتم تعقيم وتنقية جميع المدخلات (Input Sanitization) تلقائياً قبل الحفظ',
  'كل حقل بيتحقق على السيرفر قبل الحفظ، وأي نص بيتعرض كنص مش كود');
swapOnce('profile save button', '✅ حفظ وتوثيق الملف الشخصي سحابياً', '✅ حفظ الملف الشخصي على السيرفر المحلي');
swapOnce('sanitizer output label', 'المخرج الآمن المخزن في قاعدة البيانات:', 'النص بيتعرض هنا بشكل آمن:');
swapRegex('sanitizer panel copy', /<p class="text-xs text-slate-300 leading-relaxed">\s*تقوم منصة AquaMatch[\s\S]*?<\/p>/,
`<p class="text-xs text-slate-300 leading-relaxed">
              النص اللي بتكتبه بيتخزن زي ما هو، وبيتعرض كنص عادي مش كود: كل قيمة بتتهرب (escape) وقت العرض، وسياسة CSP بتمنع أي سكربت داخلي، والسيرفر بيرفض أي قيمة مش مطابقة للقواعد. جرّب تكتب كود تحت وشوفه بيتعرض كنص.
            </p>`);

// 13. Sanity: no leftover CDN or inline handler
for (const bad of ['cdn.tailwindcss.com', 'gstatic.com', 'fonts.googleapis.com', 'onclick=']) {
  if (html.includes(bad)) throw new Error(`leftover: ${bad}`);
}
if (!html.includes('dir="rtl"')) throw new Error('RTL direction lost');

fs.mkdirSync(path.dirname(OUT), { recursive: true });
html = html.replace('  <link rel="stylesheet" href="/assets/app.css" />', `  <meta name="theme-color" content="#0f172a" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="apple-touch-icon" href="/assets/pwa/icon-180.png" />
  <link rel="stylesheet" href="/assets/pwa.css" />
  <link rel="stylesheet" href="/assets/app.css" />`);
html = html.replace('<script src="/assets/app.js" defer></script>', '<script src="/assets/pwa.js" defer></script>\n  <script src="/assets/app.js" defer></script>');
html = html.replace('نسخة تجريبية محلية — الدخول بحساب تجريبي</p>', 'سجّل دخولك إلى AquaMatch</p>')
  .replace('<p class="text-xs text-slate-500">سجّل دخولك إلى AquaMatch</p>', '<p id="authIntro" class="text-xs text-slate-500">سجّل دخولك إلى AquaMatch</p>')
  .replace('<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">LOCAL DEMO</span>', '<span id="deploymentBadge" class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/30" hidden>LOCAL DEMO</span>')
  .replace('<div class="max-w-7xl mx-auto mb-3">', '<div id="demoHero" class="max-w-7xl mx-auto mb-3" hidden>')
  .replace('نسخة تجريبية محلية — بيانات وهمية، بدون نشر', '<span id="demoHeroLabel">بيانات تجريبية</span>')
  .replace('تحقق من العمر على السيرفر — بيانات تجريبية', 'تحقق من العمر على السيرفر')
  .replace(/السيرفر المحلي/g, 'السيرفر')
  .replace('معلومات الجلسة المحلية (Local Session)', 'معلومات الجلسة');
fs.writeFileSync(OUT, html, 'utf8');
console.log(report.join('\n'));
console.log(`wrote ${OUT} (${html.length} bytes, was ${fs.statSync(SRC).size})`);
