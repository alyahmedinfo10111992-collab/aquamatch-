'use strict';
/* AquaMatch local client.
   - session cookie is HttpOnly; the CSRF token is the only auth value this file holds
   - every database value is rendered through esc() or textContent
   - a package reserves its real weekly session dates, and the UI shows them before confirming */
(function () {
  const $ = (id) => document.getElementById(id);
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (v) => String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, (c) => ESC[c]);
  const money = (n) => `${Number(n || 0).toLocaleString('en-US')} ج.م`;
  const dayNames = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
  const DEMO_ACCOUNTS = [
    { email: 'swimmer1@aquamatch.local', label: 'سباح — يوسف أحمد' },
    { email: 'swimmer2@aquamatch.local', label: 'سباح تاني — مريم حسن' },
    { email: 'coach1@aquamatch.local', label: 'مدرب — كريم المنشاوي' },
    { email: 'admin@aquamatch.local', label: 'أدمن — إدارة المنصة' }
  ];
  const ROLE_LABEL = { swimmer: 'سباح', coach: 'مدرب', admin: 'أدمن' };

  const state = {
    user: null,
    csrf: '',
    meta: null,
    clubs: [],
    coaches: [],
    bookings: [],
    guardianThreads: [],
    profile: null,
    authMode: 'login',
    staff: [],
    importPreviewOk: false,
    filters: { q: '', club: 'all', specialty: 'all', level: 'all' },
    modal: { coachId: null, packageId: null, slotId: null, availability: [] }
  };

  // ---------- plumbing ----------
  async function api(path, options) {
    const opts = options || {};
    const headers = { Accept: 'application/json' };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.method && opts.method !== 'GET' && state.csrf) headers['X-CSRF-Token'] = state.csrf;
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      if (res.status === 401 && !opts.allow401) showAuthGate('انتهت الجلسة، سجّل الدخول تاني');
      throw err;
    }
    return data;
  }

  function toast(message, type) {
    const container = $('toastContainer');
    if (!container) return;
    const palette = {
      success: 'bg-slate-900 border-emerald-500 text-white',
      error: 'bg-rose-950 border-rose-500 text-rose-100',
      warning: 'bg-amber-950 border-amber-500 text-amber-100'
    };
    const icons = { success: '✅', error: '⚠️', warning: '🛡️' };
    const el = document.createElement('div');
    el.className = `pointer-events-auto p-3.5 rounded-2xl border-r-4 shadow-xl text-xs sm:text-sm font-bold flex items-center gap-2.5 animate-slide-up ${palette[type] || palette.success}`;
    const icon = document.createElement('span');
    icon.textContent = icons[type] || 'ℹ️';
    const text = document.createElement('span');
    text.textContent = String(message || '');
    el.append(icon, text);
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity .3s';
      setTimeout(() => el.remove(), 300);
    }, 4600);
  }

  function firstError(err) {
    const errors = err && err.data && err.data.errors;
    if (errors && typeof errors === 'object') {
      const first = Object.values(errors)[0];
      if (first) return String(first);
    }
    if (err && err.data && err.data.message) return String(err.data.message);
    return 'حصل خطأ، جرّب تاني';
  }

  function markInvalid(form, errors) {
    if (!form) return;
    form.querySelectorAll('[data-field]').forEach((el) => el.classList.remove('border-rose-400', 'ring-2', 'ring-rose-100'));
    if (!errors) return;
    Object.keys(errors).forEach((field) => {
      const el = form.querySelector(`[data-field="${field}"]`);
      if (el) el.classList.add('border-rose-400', 'ring-2', 'ring-rose-100');
    });
  }

  const setText = (id, value) => { const el = $(id); if (el) el.textContent = value; };

  function switchTab(tabName) {
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
    const target = $(`tab-${tabName}`);
    if (target) target.classList.remove('hidden');
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      const roleHidden = btn.dataset.roleHidden === '1';
      btn.className = (active
        ? 'nav-btn px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-cyan-500 text-slate-950 shadow-sm transition whitespace-nowrap flex items-center gap-1.5'
        : 'nav-btn px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold text-slate-300 hover:bg-slate-800 transition whitespace-nowrap flex items-center gap-1.5')
        + (roleHidden ? ' hidden' : '');
    });
  }

  // ---------- auth gate ----------
  function renderDemoAccounts() {
    const box = $('demoAccounts');
    if (!box) return;
    box.innerHTML = DEMO_ACCOUNTS.map((a) => `
      <button type="button" data-action="fill-demo" data-email="${esc(a.email)}"
        class="text-right px-3 py-2 rounded-xl bg-slate-50 hover:bg-cyan-50 border border-slate-200 text-[11px] font-bold text-slate-700 flex items-center justify-between gap-2">
        <span>${esc(a.label)}</span>
        <span class="font-mono text-[10px] text-slate-400" dir="ltr">${esc(a.email)}</span>
      </button>`).join('');
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    const isRegister = mode === 'register';
    $('authNameWrap').classList.toggle('hidden', !isRegister);
    $('authSubmit').textContent = isRegister ? 'إنشاء حساب سباح' : 'دخول';
    $('authTabLogin').className = `flex-1 py-2 rounded-xl text-xs font-extrabold ${isRegister ? 'bg-slate-100 text-slate-600' : 'bg-cyan-600 text-white'}`;
    $('authTabRegister').className = `flex-1 py-2 rounded-xl text-xs font-extrabold ${isRegister ? 'bg-cyan-600 text-white' : 'bg-slate-100 text-slate-600'}`;
    hideAuthError();
  }

  function showAuthError(message) {
    const box = $('authError');
    if (!box) return;
    box.textContent = message;
    box.classList.remove('hidden');
  }

  function hideAuthError() {
    const box = $('authError');
    if (box) { box.textContent = ''; box.classList.add('hidden'); }
  }

  function showAuthGate(message) {
    state.user = null;
    state.csrf = '';
    closeThread();
    window.AquaPwa?.session(null);
    const gate = $('authGate');
    if (gate) gate.classList.remove('hidden');
    const logout = $('logoutBtn');
    if (logout) logout.classList.add('hidden');
    if (message) showAuthError(message);
  }

  function hideAuthGate() {
    const gate = $('authGate');
    if (gate) gate.classList.add('hidden');
  }

  async function submitAuth(event) {
    event.preventDefault();
    hideAuthError();
    const form = $('authForm');
    markInvalid(form, null);
    const payload = { email: $('authEmail').value, password: $('authPassword').value };
    if (state.authMode === 'register') payload.name = $('authName').value;
    const path = state.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    try {
      const out = await api(path, { method: 'POST', body: payload, allow401: true });
      state.csrf = out.csrf;
      $('authPassword').value = '';
      await enterApp();
    } catch (err) {
      markInvalid(form, err.data && err.data.errors);
      showAuthError(firstError(err));
    }
  }

  async function logout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* session already gone */ }
    state.user = null;
    state.csrf = '';
    state.bookings = [];
    state.guardianThreads = [];
    state.profile = null;
    showAuthGate('تم تسجيل الخروج');
    setText('headerUserName', 'غير مسجل');
    setText('headerUserRole', '—');
    setText('bookingsBadge', '0');
  }

  // ---------- role UI ----------
  function applyRole() {
    const role = state.user ? state.user.role : null;
    const portalBtn = document.querySelector('.nav-btn[data-tab="portal"]');
    if (portalBtn) {
      portalBtn.dataset.roleHidden = role === 'admin' ? '0' : '1';
      portalBtn.classList.toggle('hidden', role !== 'admin');
    }
    const accountBtn = document.querySelector('.nav-btn[data-tab="account"]');
    if (accountBtn) {
      accountBtn.dataset.roleHidden = '0';
      accountBtn.classList.remove('hidden');
    }
    // The account tab is shared: staff keep password + delete, swimmers also get
    // the profile and the guardian consent.
    const isSwimmer = role === 'swimmer';
    const bookingPanel = $('tab-bookings');
    const bookingTitle = bookingPanel?.querySelector('h2');
    const newBooking = bookingPanel?.querySelector('button[data-tab=coaches]');
    newBooking?.classList.toggle('hidden', !isSwimmer);
    if (bookingTitle) bookingTitle.textContent = role === 'coach' ? 'حجوزات حصصك' : role === 'admin' ? 'حجوزات المنصة' : 'سجل الحجوزات والمحادثات';
    const profileForm = $('profileForm');
    const profileCard = profileForm ? profileForm.closest('div.bg-white') : null;
    if (profileCard) profileCard.classList.toggle('hidden', !isSwimmer);
    const consentBody = $('profileConsentBody');
    const consentCard = consentBody ? consentBody.closest('div.bg-amber-50') : null;
    if (consentCard) consentCard.classList.toggle('hidden', !isSwimmer);
    const deleteDataBtn = $('deleteDataBtn');
    const deleteDataCard = deleteDataBtn ? deleteDataBtn.closest('div.bg-rose-50') : null;
    if (deleteDataCard) deleteDataCard.classList.toggle('hidden', !isSwimmer);

    // With the swimmer profile hidden, centre the security column instead of
    // leaving two thirds of the page empty.
    let securityCol = $('passwordForm');
    while (securityCol && securityCol !== document.body && !securityCol.classList.contains('lg:col-span-5')) {
      securityCol = securityCol.parentElement;
    }
    if (securityCol && securityCol !== document.body) {
      securityCol.classList.toggle('lg:col-span-12', !isSwimmer);
      securityCol.classList.toggle('lg:col-span-8', !isSwimmer);
      securityCol.classList.toggle('lg:col-start-3', !isSwimmer);
      securityCol.classList.toggle('lg:col-span-5', isSwimmer);
    }
    const logout = $('logoutBtn');
    if (logout) logout.classList.toggle('hidden', !state.user);
    if (state.user) {
      setText('headerUserName', state.user.name);
      setText('headerUserRole', `${ROLE_LABEL[role] || role}${state.meta?.demoAccounts ? ' • نسخة محلية' : ''}`);
      setText('sessionUidDisplay', `#${state.user.id} — ${state.user.email}`);
    }
    if (role !== 'swimmer' && !$('tab-account').classList.contains('hidden')) switchTab('coaches');
  }

  // ---------- rendering ----------
  function renderCoaches() {
    const grid = $('coachesGrid');
    if (!grid) return;
    const q = state.filters.q.trim().toLowerCase();
    const list = state.coaches.filter((c) => {
      const matchQ = !q || String(c.name).toLowerCase().includes(q) || String(c.clubName).toLowerCase().includes(q) || String(c.specialty).toLowerCase().includes(q);
      return matchQ
        && (state.filters.club === 'all' || c.clubName === state.filters.club)
        && (state.filters.specialty === 'all' || c.specialty === state.filters.specialty)
        && (state.filters.level === 'all' || c.level === state.filters.level);
    });

    if (!list.length) {
      grid.innerHTML = `
        <div class="col-span-full bg-white p-10 rounded-2xl border border-slate-200 text-center space-y-2">
          <div class="text-4xl">🏊‍♂️</div>
          <h3 class="text-base font-extrabold text-slate-800">لا يوجد مدربون مطابقون لخيارات البحث الحالية</h3>
          <p class="text-xs text-slate-500">جرّب تغيير النادي أو المستوى التدريبي أو مسح نص البحث</p>
        </div>`;
      return;
    }

    const canBook = state.user && state.user.role === 'swimmer';
    grid.innerHTML = list.map((coach) => `
      <article class="bg-white rounded-2xl border border-slate-200 shadow-sm hover:shadow-md transition overflow-hidden flex flex-col justify-between">
        <div class="p-5 space-y-3.5">
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-center gap-3">
              <div class="w-12 h-12 rounded-2xl bg-gradient-to-br from-cyan-500 to-blue-700 text-white flex items-center justify-center font-black text-lg shrink-0">${esc(String(coach.name).replace('كابتن ', '').charAt(0))}</div>
              <div>
                <h3 class="font-extrabold text-slate-900 text-base leading-snug">${esc(coach.name)}</h3>
                <div class="text-xs text-cyan-700 font-bold mt-0.5">📍 ${esc(coach.clubName)}</div>
              </div>
            </div>
            <span class="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 border border-amber-200 text-xs font-extrabold shrink-0">⭐ ${esc(coach.rating)}</span>
          </div>
          <div class="flex flex-wrap gap-1.5">
            <span class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-cyan-50 text-cyan-800">${esc(coach.specialty)}</span>
            <span class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-slate-100 text-slate-700">مستوى: ${esc(coach.level)}</span>
            <span class="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-50 text-emerald-700">خبرة ${esc(coach.experience)} سنوات</span>
          </div>
          <p class="text-xs text-slate-600 leading-relaxed line-clamp-2">${esc(coach.bio)}</p>
          <div>
            <div class="text-[11px] font-bold text-slate-400 mb-1.5">المواعيد الأسبوعية:</div>
            <div class="flex flex-wrap gap-1.5">
              ${(coach.slots || []).map((s) => `<span class="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[11px] font-semibold">🕒 ${esc(s.timeLabel)}</span>`).join('')}
            </div>
          </div>
        </div>
        <div class="px-5 py-3.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-3">
          <div>
            <span class="text-[11px] text-slate-400 block">تبدأ الباقات من</span>
            <span class="text-base font-black text-slate-900">${money(coach.minPrice)}</span>
          </div>
          ${canBook
            ? `<button type="button" data-action="open-modal" data-coach-id="${esc(coach.id)}" class="px-4 py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white text-xs sm:text-sm font-extrabold shadow-sm transition">احجز الباقة 📅</button>`
            : `<span class="text-[11px] font-bold text-slate-400 px-3 py-2 rounded-xl bg-slate-100">الحجز من حساب سباح</span>`}
        </div>
      </article>`).join('');
  }

  function renderClubs() {
    const grid = $('clubsGrid');
    if (!grid) return;
    if (!state.clubs.length) {
      grid.innerHTML = '<div class="col-span-full bg-white p-8 rounded-2xl border border-slate-200 text-center text-sm font-bold text-slate-500">مفيش أندية مسجلة لسه</div>';
      return;
    }
    grid.innerHTML = state.clubs.map((club) => `
      <div class="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm flex flex-col justify-between space-y-4">
        <div class="space-y-2.5">
          <div class="flex items-start justify-between gap-2">
            <h3 class="text-base font-extrabold text-slate-900">${esc(club.name)}</h3>
            <span class="px-2.5 py-1 rounded-full text-[11px] font-bold bg-cyan-50 text-cyan-800 shrink-0">${esc(club.area)}</span>
          </div>
          <div class="text-xs font-bold text-slate-600">🏊 ${esc(club.poolType)}</div>
          <p class="text-xs text-slate-500 leading-relaxed">${esc(club.features)}</p>
        </div>
        <div class="pt-3 border-t border-slate-100 flex items-center justify-between">
          <span class="text-xs font-extrabold text-emerald-700">${esc(club.coachCount)} مدرب متاح حالياً</span>
          <button type="button" data-action="filter-club" data-club="${esc(club.name)}" class="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition">عرض المدربين ←</button>
        </div>
      </div>`).join('');
  }

  function renderBookings() {
    const container = $('bookingsList');
    if (!container) return;
    const linked = state.guardianThreads.length ? `<section class="am-linked" aria-labelledby="guardianThreadsTitle">
      <h3 id="guardianThreadsTitle">محادثات ولي الأمر</h3>
      ${state.guardianThreads.map((b) => `<div class="am-linked-row">
        <span><strong>${esc(b.swimmerName)}</strong> • ${esc(b.coachName)} • <bdi>${esc(b.ref)}</bdi></span>
        ${threadButton(b.id)}
      </div>`).join('')}
    </section>` : '';
    if (!state.bookings.length && !linked) {
      container.innerHTML = `
        <div class="bg-white p-10 rounded-2xl border border-slate-200 text-center space-y-3">
          <div class="text-4xl">📅</div>
          <h3 class="text-base font-extrabold text-slate-800">لا توجد حجوزات مسجلة حتى الآن</h3>
          <p class="text-xs text-slate-500">${state.user && state.user.role === 'swimmer' ? 'تصفح المدربين واختر الباقة والموعد المناسب ليتم حفظه هنا فوراً' : 'مفيش حجوزات على الحساب ده'}</p>
          ${state.user && state.user.role === 'swimmer' ? '<button type="button" data-action="tab" data-tab="coaches" class="px-5 py-2.5 rounded-xl bg-cyan-600 text-white text-xs font-bold">استكشف المدربين الآن</button>' : ''}
        </div>`;
      return;
    }
    container.innerHTML = linked + state.bookings.map((b) => {
      const cancelled = b.status === 'cancelled';
      const shown = b.sessions.filter((s) => s.status === 'scheduled');
      const preview = shown.slice(0, 3).map((s) => s.date).join('، ');
      return `
        <div class="bg-white p-5 rounded-2xl border ${cancelled ? 'border-rose-200 opacity-75' : 'border-slate-200'} shadow-sm flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div class="space-y-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <span class="px-2.5 py-0.5 rounded-full text-xs font-extrabold ${cancelled ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'}">${cancelled ? 'ملغي' : 'مؤكد'}</span>
              <span class="text-base font-extrabold text-slate-900">${esc(b.coachName)}</span>
              <span class="text-xs text-cyan-700 font-bold">(${esc(b.clubName)})</span>
              <span class="text-[10px] font-mono text-slate-400">${esc(b.ref)}</span>
            </div>
            <div class="text-xs text-slate-600 flex flex-wrap gap-x-4 gap-y-1">
              <span>📦 <strong>الباقة:</strong> ${esc(b.packageTitle)} (${money(b.totalPrice)})</span>
              <span>🕒 <strong>الموعد:</strong> ${esc(b.timeLabel)}</span>
              <span>🏊 <strong>السباح:</strong> ${esc(b.swimmerName)} (${esc(b.swimmerAge)} سنة${b.isMinor ? ' - بإشراف ولي أمر' : ''})</span>
              ${state.user.role === 'admin' ? `<span>👤 <strong>الحساب:</strong> ${esc(b.accountName)}</span>` : ''}
            </div>
            <details class="text-[11px] text-slate-600">
              <summary class="cursor-pointer font-bold text-cyan-700">🗓️ ${esc(b.sessionsCount)} حصة — ${esc(preview)}${shown.length > 3 ? ' …' : ''}</summary>
              <ul class="mt-1.5 grid grid-cols-2 sm:grid-cols-3 gap-1">
                ${b.sessions.map((s) => `<li class="font-mono text-[10px] px-1.5 py-0.5 rounded ${s.status === 'cancelled' ? 'bg-rose-50 text-rose-500 line-through' : 'bg-slate-100 text-slate-600'}">${esc(s.date)}</li>`).join('')}
              </ul>
            </details>
            ${b.isMinor ? `<div class="text-xs font-bold text-amber-700">🛡️ ${state.user.role === 'coach' ? 'بيانات تواصل ولي الأمر مخفية. التواصل من رسائل الحجز.' : `ولي الأمر: ${esc(b.guardianName)} • ${esc(b.guardianPhone)}`}</div>` : ''}
            ${b.notes ? `<div class="text-xs text-slate-600">📝 ملاحظات: ${esc(b.notes)}</div>` : ''}
          </div>
          <div class="flex items-center gap-2 shrink-0 am-booking-actions">
            ${threadButton(b.id)}
            ${cancelled
              ? (state.user.role === 'coach' ? '' : `<button type="button" data-action="delete-booking" data-id="${esc(b.id)}" class="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-bold transition">حذف من السجل</button>`)
              : `<button type="button" data-action="cancel-booking" data-id="${esc(b.id)}" class="px-3.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-600 text-xs font-bold border border-rose-200 transition">إلغاء الحجز</button>`}
          </div>
        </div>`;
    }).join('');
  }

  // ---------- booking messages ----------
  let activeThread = null;
  let threadDialog;
  const MESSAGE_ROLES = { swimmer: 'حساب الحجز', coach: 'المدرب', guardian: 'ولي الأمر' };
  const threadDate = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  function threadButton(id) {
    return `<button type="button" class="am-thread-button" data-action="open-thread" data-id="${esc(id)}">رسائل الحجز</button>`;
  }

  function closeThread() {
    activeThread = null;
    if (threadDialog?.open) threadDialog.close();
    if (threadDialog) threadDialog.replaceChildren();
  }

  function openThread(id) {
    if (!state.user) return;
    if (!threadDialog) {
      threadDialog = document.createElement('dialog');
      threadDialog.id = 'bookingThread';
      threadDialog.setAttribute('aria-labelledby', 'threadTitle');
      threadDialog.addEventListener('cancel', (event) => { event.preventDefault(); closeThread(); });
      document.body.appendChild(threadDialog);
    }
    activeThread = { id, messages: [], before: null, busy: false };
    threadDialog.innerHTML = `
      <header class="am-thread-head">
        <div><h2 id="threadTitle">رسائل الحجز</h2><p id="threadSubtitle"></p></div>
        <button class="am-thread-close" type="button" aria-label="إغلاق" autofocus>×</button>
      </header>
      <div class="am-thread-main">
        <p class="am-thread-notice">التواصل هنا داخل AquaMatch. بنخفي أرقام التليفون والإيميلات والروابط وحسابات التواصل اللي الفلتر بيتعرف عليها قبل الحفظ. إدارة المنصة تقدر تشوف الرسائل. لو فعلت تنبيهات الجهاز، الإشعار مش بيعرض نص الرسالة.</p>
        <div class="am-thread-toolbar">
          <button id="threadRefresh" type="button" class="am-thread-button">تحديث الرسائل</button>
          <button id="threadOlder" type="button" class="am-thread-button" hidden>تحميل الأقدم</button>
          <p id="threadStatus" class="am-thread-status" role="status"></p>
        </div>
        <div id="threadMessages" class="am-thread-list" aria-label="رسائل المحادثة" tabindex="0"></div>
        <div id="threadEntry" class="am-thread-entry"></div>
      </div>`;
    threadDialog.querySelector('.am-thread-close').addEventListener('click', closeThread);
    $('threadRefresh').addEventListener('click', () => loadThread(activeThread));
    $('threadOlder').addEventListener('click', () => loadThread(activeThread, true));
    if (!threadDialog.open) threadDialog.showModal();
    threadStatus('جاري تحميل المحادثة…');
    loadThread(activeThread);
  }

  function threadStatus(message, error = false) {
    const el = $('threadStatus');
    if (el) { el.textContent = message; el.dataset.error = String(error); }
  }

  function threadBusy(t, busy) {
    t.busy = busy;
    if (activeThread !== t) return;
    ['threadRefresh', 'threadOlder', 'threadSend', 'threadLink', 'threadUnlink', 'threadConsentButton'].forEach((id) => {
      if ($(id)) $(id).disabled = busy;
    });
  }

  function renderThread(t, older) {
    const { booking, viewerRole, canPost, canConsent, pendingConsent, guardianEmail } = t.data;
    $('threadSubtitle').innerHTML = `${esc(booking.swimmerName)} • ${esc(booking.coachName)} • <bdi>${esc(booking.ref)}</bdi>`;
    $('threadOlder').hidden = !t.before;
    const list = $('threadMessages');
    const previousHeight = list.scrollHeight;
    const previousTop = list.scrollTop;
    list.innerHTML = t.messages.length ? t.messages.map((m) => `<article class="am-message${m.senderRole === viewerRole ? ' am-message-own' : ''}">
      <div class="am-message-meta"><strong>${esc(MESSAGE_ROLES[m.senderRole])}</strong><time datetime="${esc(m.createdAt)}">${esc(threadDate.format(new Date(m.createdAt)))}</time></div>
      <p dir="auto">${esc(m.body)}</p>
    </article>`).join('') : '<p>مفيش رسائل لسه.</p>';
    list.scrollTop = older ? previousTop + (list.scrollHeight - previousHeight) : list.scrollHeight;

    const entry = $('threadEntry');
    const draft = $('threadText')?.value || '';
    if (canPost) {
      if ($('threadText')) return;
      entry.innerHTML = `<form id="threadForm">
        <label for="threadText">رسالة بخصوص الحجز</label>
        <textarea id="threadText" rows="2" dir="auto" maxlength="${esc(state.meta.maxMessage)}" placeholder="مثلاً: أقابلك فين عند المسبح؟" required></textarea>
        <button id="threadSend" type="submit">إرسال الرسالة</button>
      </form>`;
      $('threadText').value = draft;
      $('threadForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        const field = $('threadText');
        if (!field.value.trim()) { threadStatus('اكتب رسالة الأول.', true); return; }
        await threadChange(t, `/api/bookings/${t.id}/messages`, { method: 'POST', body: { text: field.value } }, (out) => {
          field.value = '';
          return out.filtered ? 'تم الإرسال بعد تطبيق فلتر بيانات التواصل.' : 'تم إرسال الرسالة.';
        });
      });
    } else if (canConsent) {
      entry.innerHTML = `<form id="threadConsentForm">
        <p>ده حجز قديم. يلزم تحديث موافقة ولي الأمر قبل إرسال الرسائل.</p>
        <details><summary>اقرأ نص الموافقة الحالي</summary><p>${esc(state.meta.consent.text)}</p></details>
        <div><label><input type="checkbox" id="threadConsentChecked" required> أقرّ بصفتي ولي الأمر إني قرأت نص الموافقة وبوافق عليه.</label></div>
        <button id="threadConsentButton" class="am-thread-button" type="submit">تأكيد الموافقة</button>
      </form>`;
      $('threadConsentForm').addEventListener('submit', (event) => {
        event.preventDefault();
        threadChange(t, `/api/bookings/${t.id}/message-consent`, {
          method: 'POST', body: { checked: $('threadConsentChecked').checked, version: state.meta.consent.version }
        }, () => 'تم تحديث الموافقة.');
      });
    } else {
      const note = booking.status === 'cancelled' ? 'الحجز ملغي. الرسائل للقراءة فقط.' : pendingConsent
        ? 'الرسائل مش متاحة للإرسال قبل تحديث موافقة ولي الأمر.' : 'عرض الإدارة للقراءة فقط.';
      entry.innerHTML = `<p>${note}</p>`;
      if (viewerRole === 'admin' && (booking.isMinor || guardianEmail)) {
        if (guardianEmail) {
          entry.insertAdjacentHTML('beforeend', `<div class="am-thread-controls">
            <p>حساب ولي الأمر المرتبط: <bdi>${esc(guardianEmail)}</bdi></p>
            <button id="threadUnlink" type="button" class="am-thread-button">إلغاء وصول ولي الأمر</button>
          </div>`);
          $('threadUnlink').addEventListener('click', () => threadChange(t, `/api/admin/bookings/${t.id}/guardian`, { method: 'DELETE' }, () => 'تم إلغاء وصول ولي الأمر.'));
        } else if (!pendingConsent) {
          entry.insertAdjacentHTML('beforeend', `<form id="threadGuardianForm" class="am-thread-controls">
            <label for="threadGuardianEmail">إيميل حساب ولي الأمر</label>
            <input type="email" id="threadGuardianEmail" maxlength="120" required autocomplete="off">
            <div><label><input type="checkbox" id="threadGuardianVerified" required> تحققت من هوية ولي الأمر وملكيته للحساب. الربط يتيح قراءة الرسائل السابقة والرد عليها.</label></div>
            <button id="threadLink" type="submit" class="am-thread-button">ربط الحساب بالحجز</button>
          </form>`);
          $('threadGuardianForm').addEventListener('submit', (event) => {
            event.preventDefault();
            threadChange(t, `/api/admin/bookings/${t.id}/guardian`, { method: 'PUT', body: {
              email: $('threadGuardianEmail').value, verified: $('threadGuardianVerified').checked
            } }, () => 'تم ربط حساب ولي الأمر.');
          });
        }
      }
    }
  }

  async function fetchThread(t, older = false) {
    const query = older ? `?before=${encodeURIComponent(t.before)}` : '';
    const data = await api(`/api/bookings/${t.id}/messages${query}`);
    if (activeThread !== t) return;
    t.data = data;
    t.messages = older ? [...data.messages, ...t.messages] : data.messages;
    t.before = data.before;
    renderThread(t, older);
  }

  function threadError(err) {
    if (err.status === 404) {
      $('threadMessages')?.replaceChildren();
      $('threadEntry')?.replaceChildren();
      if ($('threadOlder')) $('threadOlder').hidden = true;
    }
    threadStatus(firstError(err), true);
  }

  async function loadThread(t, older = false) {
    if (!t || t.busy || (older && !t.before)) return;
    threadBusy(t, true);
    try {
      await fetchThread(t, older);
      if (activeThread === t) threadStatus('');
    } catch (err) {
      if (activeThread === t) threadError(err);
    } finally {
      threadBusy(t, false);
    }
  }

  async function threadChange(t, path, options, done) {
    if (activeThread !== t || t.busy) return;
    threadBusy(t, true);
    threadStatus('جاري الحفظ…');
    try {
      const result = await api(path, options);
      if (activeThread !== t) return;
      const message = done(result);
      threadStatus(message);
      try { await fetchThread(t); }
      catch (err) {
        if (activeThread === t) threadStatus(`${message} تعذّر تحديث العرض. جرّب زر تحديث الرسائل.`, true);
      }
    } catch (err) {
      if (activeThread === t) threadError(err);
    } finally {
      threadBusy(t, false);
    }
  }

  // Consent wording comes from the server so the retention period is a setting,
  // not text baked into the page.
  function renderConsent() {
    const c = state.meta && state.meta.consent;
    if (!c) return;
    const body = c.sections.map((s) => `
      <div>
        <div class="font-extrabold text-amber-900">${esc(s.title)}</div>
        <ul class="list-disc pr-4 space-y-0.5">${s.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
      </div>`).join('');
    ['modalConsentBody', 'profileConsentBody'].forEach((id) => {
      const el = $(id);
      if (el) el.innerHTML = body;
    });
    const summary = `أقرّ بصفتي ولي الأمر بالنص ده، وبالاحتفاظ بالبيانات ${c.retentionLabel} من آخر حجز أو تحديث.`;
    ['modalConsentSummary', 'profileConsentSummary'].forEach((id) => {
      const el = $(id);
      if (el) el.textContent = summary;
    });
  }

  function renderCounters() {
    setText('heroCoachesCount', String(state.coaches.length));
    setText('heroClubsCount', String(state.clubs.length));
    const active = state.bookings.filter((b) => b.status === 'confirmed').length;
    setText('heroBookingsCount', String(active + state.guardianThreads.length));
    setText('bookingsBadge', String(active + state.guardianThreads.length));
  }

  function fillFilterOptions() {
    const clubSelect = $('filterClub');
    if (clubSelect) {
      const current = clubSelect.value || 'all';
      clubSelect.innerHTML = `<option value="all">جميع الأندية (${state.clubs.length})</option>` +
        state.clubs.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('');
      clubSelect.value = current;
    }
    const adminClub = $('coachClubInput');
    if (adminClub) {
      const current = adminClub.value;
      adminClub.innerHTML = state.clubs.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      if (current) adminClub.value = current;
    }
  }

  // ---------- booking modal ----------
  function scheduleFrom(startDate, count) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate || '');
    if (!m || !count) return [];
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push(dt.toISOString().slice(0, 10));
      dt.setUTCDate(dt.getUTCDate() + 7);
    }
    return out;
  }

  function currentPackage() {
    const coach = state.coaches.find((c) => String(c.id) === String(state.modal.coachId));
    if (!coach) return null;
    return coach.packages.find((p) => String(p.id) === String(state.modal.packageId)) || coach.packages[0] || null;
  }

  function renderSchedulePreview() {
    const box = $('modalSchedule');
    const pkg = currentPackage();
    const start = $('modalSlotDate') ? $('modalSlotDate').value : '';
    if (!box || !pkg) return;
    const dates = scheduleFrom(start, pkg.sessions);
    if (!dates.length) { box.textContent = 'اختار تاريخ البداية عشان تشوف كل حصص الباقة.'; return; }
    box.innerHTML = `
      <div class="font-extrabold text-slate-700">الباقة بتحجز ${esc(pkg.sessions)} مواعيد أسبوعية، أولها ${esc(dates[0])} وآخرها ${esc(dates[dates.length - 1])}:</div>
      <div class="flex flex-wrap gap-1 mt-1">
        ${dates.map((d) => `<span class="font-mono text-[10px] bg-white border border-slate-200 px-1.5 py-0.5 rounded">${esc(d)}</span>`).join('')}
      </div>
      <div class="text-[10px] text-slate-500 mt-1">لو أي تاريخ فيهم مكتمل، السيرفر بيرفض الحجز كله ويقولك التواريخ.</div>`;
  }

  async function openModal(coachId) {
    const coach = state.coaches.find((c) => String(c.id) === String(coachId));
    if (!coach) return;
    state.modal.coachId = coach.id;
    state.modal.packageId = coach.packages.length ? coach.packages[0].id : null;
    setText('modalCoachName', coach.name);
    setText('modalCoachMeta', `${coach.clubName} • ${coach.specialty}`);
    $('modalCoachId').value = coach.id;

    $('packageOptionsGrid').innerHTML = coach.packages.map((p, i) => `
      <button type="button" data-action="pick-package" data-package-id="${esc(p.id)}"
        class="text-right cursor-pointer p-3 rounded-xl border-2 transition ${i === 0 ? 'border-cyan-600 bg-cyan-50/60' : 'border-slate-200 hover:border-slate-300'}">
        <span class="inline-block text-[10px] font-extrabold px-2 py-0.5 rounded bg-cyan-600 text-white mb-1">${esc(p.tag)}</span>
        <div class="text-xs font-extrabold text-slate-900">${esc(p.title)}</div>
        <div class="text-[11px] text-slate-500">${esc(p.sessions)} حصة</div>
        <div class="text-sm font-black text-cyan-700 mt-1">${money(p.price)}</div>
      </button>`).join('');
    updateTotal();

    if (state.profile) {
      $('modalSwimmerName').value = state.profile.name || '';
      $('modalSwimmerDob').value = state.profile.dob || '';
      if (state.profile.guardianPhone) $('modalGuardianPhone').value = state.profile.guardianPhone;
      if (state.profile.guardianName) $('modalGuardianName').value = state.profile.guardianName;
    } else if (state.user) {
      $('modalSwimmerName').value = state.user.name || '';
    }
    $('modalNotes').value = '';
    updateMinorBox();

    $('bookingModal').classList.remove('hidden');
    await loadAvailability(coach.id);
  }

  function closeModal() {
    $('bookingModal').classList.add('hidden');
  }

  async function loadAvailability(coachId) {
    const slotSelect = $('modalSlotSelect');
    const dateSelect = $('modalSlotDate');
    slotSelect.innerHTML = '<option value="">جارٍ التحميل...</option>';
    dateSelect.innerHTML = '';
    try {
      const data = await api(`/api/availability?coachId=${encodeURIComponent(coachId)}&weeks=6`);
      state.modal.availability = data.availability || [];
      if (!state.modal.availability.length) {
        slotSelect.innerHTML = '<option value="">مفيش مواعيد متاحة</option>';
        renderSchedulePreview();
        return;
      }
      slotSelect.innerHTML = state.modal.availability.map((s) =>
        `<option value="${esc(s.id)}">${esc(s.timeLabel)} — ${esc(dayNames[s.weekday])}</option>`).join('');
      state.modal.slotId = state.modal.availability[0].id;
      renderDates();
    } catch (err) {
      slotSelect.innerHTML = '<option value="">تعذر تحميل المواعيد</option>';
      toast(firstError(err), 'error');
    }
  }

  function renderDates() {
    const dateSelect = $('modalSlotDate');
    const slot = state.modal.availability.find((s) => String(s.id) === String(state.modal.slotId));
    if (!slot) { dateSelect.innerHTML = ''; renderSchedulePreview(); return; }
    dateSelect.innerHTML = slot.dates.map((d) =>
      `<option value="${esc(d.date)}" ${d.remaining === 0 ? 'disabled' : ''}>${esc(d.date)} — ${esc(dayNames[slot.weekday])}${d.remaining === 0 ? ' (مكتمل)' : ` (${d.remaining} أماكن)`}</option>`).join('');
    const hint = $('modalSlotHint');
    if (hint) hint.textContent = `${slot.timeLabel} • سعة ${slot.capacity} لكل حصة`;
    renderSchedulePreview();
  }

  function updateTotal() {
    const pkg = currentPackage();
    if (pkg) setText('modalTotalPrice', money(pkg.price));
  }

  function ageFromDob(dob) {
    if (!dob) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob);
    if (!m) return null;
    const today = (state.meta && state.meta.today) || new Date().toISOString().slice(0, 10);
    const [ty, tm, td] = today.split('-').map(Number);
    let age = ty - Number(m[1]);
    if (tm < Number(m[2]) || (tm === Number(m[2]) && td < Number(m[3]))) age -= 1;
    return age;
  }

  function updateMinorBox() {
    const age = ageFromDob($('modalSwimmerDob').value);
    const box = $('modalMinorBox');
    if (box) box.classList.toggle('hidden', !(age !== null && age >= 4 && age < 18));
    return age;
  }

  async function submitBooking(event) {
    event.preventDefault();
    const form = $('confirmBookingForm');
    const payload = {
      coachId: state.modal.coachId,
      packageId: state.modal.packageId,
      slotId: $('modalSlotSelect').value,
      startDate: $('modalSlotDate').value,
      swimmerName: $('modalSwimmerName').value,
      swimmerDob: $('modalSwimmerDob').value,
      guardianName: $('modalGuardianName') ? $('modalGuardianName').value : '',
      guardianPhone: $('modalGuardianPhone') ? $('modalGuardianPhone').value : '',
      guardianConsent: $('modalGuardianConsent') ? $('modalGuardianConsent').checked : false,
      notes: $('modalNotes').value
    };
    try {
      markInvalid(form, null);
      const out = await api('/api/bookings', { method: 'POST', body: payload });
      closeModal();
      toast(`تم الحجز — ${out.ref} • ${out.sessions.length} حصة محفوظة`, 'success');
      await refresh();
      switchTab('bookings');
    } catch (err) {
      markInvalid(form, err.data && err.data.errors);
      toast(firstError(err), 'error');
    }
  }

  // ---------- profile ----------
  function renderProfile() {
    const p = state.profile;
    if (!p) return;
    $('profName').value = p.name || '';
    $('profDob').value = p.dob || '';
    $('profLevel').value = p.level || 'مبتدئ';
    $('profPhone').value = p.phone || '';
    $('guardianName').value = p.guardianName || '';
    $('guardianPhone').value = p.guardianPhone || '';
    $('guardianConsentCheck').checked = !!p.guardianConsent;
    const badge = $('accountVerifiedBadge');
    if (badge) {
      badge.textContent = p.isMinor ? 'محفوظ على السيرفر (ولي أمر)' : 'محفوظ على السيرفر';
      badge.className = 'px-3 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800';
    }
    evaluateProfileAge();
  }

  function evaluateProfileAge() {
    const age = ageFromDob($('profDob').value);
    const box = $('ageVerificationBox');
    const guardianSec = $('guardianSection');
    const adultSec = $('adultPhoneSection');
    if (!box) return age;
    if (age === null) { box.classList.add('hidden'); return null; }
    box.classList.remove('hidden');
    if (age < 4) {
      box.className = 'p-4 rounded-xl border text-xs sm:text-sm bg-rose-50 border-rose-200 text-rose-800 font-bold';
      box.textContent = `⛔ العمر المحسوب: ${age} سنوات. الحد الأدنى للتسجيل 4 سنوات حرصاً على سلامة الطفل.`;
      guardianSec.classList.add('hidden');
    } else if (age < 18) {
      box.className = 'p-4 rounded-xl border text-xs sm:text-sm bg-amber-50 border-amber-200 text-amber-900 font-bold';
      box.textContent = `🛡️ العمر المحسوب: ${age} سنة (سباح قاصر). بيانات وموافقة ولي الأمر إلزامية.`;
      guardianSec.classList.remove('hidden');
      if (adultSec) adultSec.classList.add('hidden');
    } else {
      box.className = 'p-4 rounded-xl border text-xs sm:text-sm bg-emerald-50 border-emerald-200 text-emerald-900 font-bold';
      box.textContent = `✅ العمر المحسوب: ${age} سنة (سباح بالغ).`;
      guardianSec.classList.add('hidden');
      if (adultSec) adultSec.classList.remove('hidden');
    }
    return age;
  }

  async function submitProfile(event) {
    event.preventDefault();
    const form = $('profileForm');
    const payload = {
      name: $('profName').value,
      dob: $('profDob').value,
      level: $('profLevel').value,
      phone: $('profPhone').value,
      guardianName: $('guardianName').value,
      guardianPhone: $('guardianPhone').value,
      guardianConsent: $('guardianConsentCheck').checked
    };
    try {
      markInvalid(form, null);
      const out = await api('/api/profile', { method: 'PUT', body: payload });
      state.profile = out.profile;
      renderProfile();
      toast('تم حفظ بيانات الحساب على السيرفر', 'success');
    } catch (err) {
      markInvalid(form, err.data && err.data.errors);
      toast(firstError(err), 'error');
    }
  }

  // ---------- booking actions ----------
  async function cancelBooking(id) {
    try {
      await api(`/api/bookings/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      toast('تم إلغاء الحجز وكل حصصه', 'warning');
      await refresh();
    } catch (err) { toast(firstError(err), 'error'); }
  }

  async function deleteBooking(id) {
    try {
      await api(`/api/bookings/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast('تم حذف السجل');
      await refresh();
    } catch (err) { toast(firstError(err), 'error'); }
  }

  function askDeleteConfirm() {
    const box = $('deleteConfirmBox');
    if (box) box.classList.remove('hidden');
  }

  async function deleteMyData() {
    try {
      const out = await api('/api/me/data', { method: 'DELETE' });
      toast(`تم سحب الموافقة وحذف البيانات (${out.deletedBookings} حجز)`, 'warning');
      const box = $('deleteConfirmBox');
      if (box) box.classList.add('hidden');
      await refresh();
      switchTab('coaches');
    } catch (err) { toast(firstError(err), 'error'); }
  }

  // ---------- admin ----------
  function dayToWeekday(label) {
    for (let i = 0; i < dayNames.length; i++) if (String(label).includes(dayNames[i])) return i;
    return null;
  }

  async function submitCoach(event) {
    event.preventDefault();
    const form = $('addCoachForm');
    const slotsRaw = $('coachSlotsInput').value.split(/[،,]/).map((s) => s.trim()).filter(Boolean);
    const payload = {
      clubId: Number($('coachClubInput').value),
      name: $('coachNameInput').value,
      specialty: $('coachSpecialtyInput').value,
      level: $('coachLevelInput').value,
      experience: Number($('coachExpInput').value),
      pricePerSession: Number($('coachPriceInput').value),
      bio: $('coachBioInput').value
    };
    try {
      markInvalid(form, null);
      const out = await api('/api/admin/coaches', { method: 'POST', body: payload });
      let added = 0;
      for (const label of slotsRaw) {
        const weekday = dayToWeekday(label);
        if (weekday === null) continue;
        await api('/api/admin/slots', {
          method: 'POST',
          body: { coachId: out.id, weekday, timeLabel: label, capacity: label.includes('فردي') ? 1 : 6 }
        });
        added += 1;
      }
      form.reset();
      toast(`تم حفظ المدرب${added ? ` و${added} مواعيد` : ''}`, 'success');
      await refresh();
      switchTab('coaches');
    } catch (err) {
      markInvalid(form, err.data && err.data.errors);
      toast(firstError(err), 'error');
    }
  }

  async function submitClub(event) {
    event.preventDefault();
    const form = $('addClubForm');
    const payload = {
      name: $('clubNameInput').value,
      area: $('clubAreaInput').value,
      poolType: $('clubPoolTypeInput').value,
      features: $('clubFeaturesInput').value
    };
    try {
      markInvalid(form, null);
      await api('/api/admin/clubs', { method: 'POST', body: payload });
      form.reset();
      toast('تمت إضافة النادي', 'success');
      await refresh();
    } catch (err) {
      markInvalid(form, err.data && err.data.errors);
      toast(firstError(err), 'error');
    }
  }

  // ---------- staff accounts ----------
  function roleLabel(role) {
    return ROLE_LABEL[role] || role;
  }

  function showGeneratedPassword(password, email) {
    const box = $('staffList');
    if (!box) return;
    const el = document.createElement('div');
    el.className = 'p-3 rounded-xl bg-emerald-50 border border-emerald-300 text-[11px] text-emerald-900 space-y-1';
    const title = document.createElement('div');
    title.className = 'font-extrabold';
    title.textContent = `كلمة مرور ${email} — انسخها الآن، مش هتظهر تاني`;
    const code = document.createElement('div');
    code.className = 'font-mono text-sm bg-white border border-emerald-200 rounded-lg px-2 py-1 select-all';
    code.textContent = password;
    el.append(title, code);
    box.prepend(el);
  }

  function renderStaff(users) {
    const box = $('staffList');
    if (!box) return;
    setText('staffCount', `${users.length} حساب`);
    box.innerHTML = users.map((u) => `
      <div class="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl border ${u.active ? 'border-slate-200 bg-slate-50' : 'border-rose-200 bg-rose-50'}">
        <div class="min-w-0">
          <div class="text-xs font-extrabold text-slate-800 truncate">${esc(u.name)} <span class="text-[10px] font-bold text-slate-400">${esc(roleLabel(u.role))}</span></div>
          <div class="text-[10px] font-mono text-slate-500 truncate" dir="ltr">${esc(u.email)}</div>
          <div class="text-[10px] text-slate-400">${u.coachName ? 'مدرب: ' + esc(u.coachName) : ''}${u.lastLoginAt ? ' • آخر دخول ' + esc(u.lastLoginAt.slice(0, 10)) : ''}${u.active ? '' : ' • موقوف'}</div>
        </div>
        <div class="flex flex-wrap gap-1.5">
          <button type="button" data-action="staff-reset" data-id="${esc(u.id)}" data-email="${esc(u.email)}" class="px-2 py-1 rounded-lg bg-white border border-slate-200 text-[10px] font-extrabold text-slate-700">كلمة مرور جديدة</button>
          <button type="button" data-action="staff-toggle" data-id="${esc(u.id)}" data-active="${u.active ? '1' : '0'}" class="px-2 py-1 rounded-lg ${u.active ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-emerald-100 text-emerald-800 border border-emerald-200'} text-[10px] font-extrabold">${u.active ? 'إيقاف' : 'تفعيل'}</button>
          <button type="button" data-action="staff-delete" data-id="${esc(u.id)}" class="px-2 py-1 rounded-lg bg-rose-100 text-rose-700 border border-rose-200 text-[10px] font-extrabold">حذف</button>
        </div>
      </div>`).join('');
  }

  async function loadStaff() {
    if (!state.user || state.user.role !== 'admin') return;
    try {
      const out = await api('/api/admin/users');
      state.staff = out.users;
      renderStaff(out.users);
      fillStaffCoachSelect();
    } catch (err) { toast(firstError(err), 'error'); }
  }

  function fillStaffCoachSelect() {
    const select = $('staffCoach');
    if (!select) return;
    const linked = new Set((state.staff || []).filter((u) => u.coachId).map((u) => String(u.coachId)));
    const options = state.coaches
      .filter((c) => !linked.has(String(c.id)))
      .map((c) => `<option value="${esc(c.id)}">${esc(c.name)} — ${esc(c.clubName)}</option>`).join('');
    select.innerHTML = options || '<option value="">كل المدربين عندهم حسابات</option>';
    const isCoach = $('staffRole').value === 'coach';
    select.disabled = !isCoach;
    select.classList.toggle('opacity-50', !isCoach);
  }

  async function submitStaff(event) {
    event.preventDefault();
    const form = $('staffForm');
    const payload = {
      email: $('staffEmail').value,
      name: $('staffName').value,
      role: $('staffRole').value,
      coachId: $('staffRole').value === 'coach' ? Number($('staffCoach').value) : null,
      password: $('staffPassword').value || undefined
    };
    try {
      markInvalid(form, null);
      const out = await api('/api/admin/users', { method: 'POST', body: payload });
      form.reset();
      toast('تم إنشاء الحساب', 'success');
      await loadStaff();
      if (out.generatedPassword) showGeneratedPassword(out.generatedPassword, payload.email);
    } catch (err) {
      markInvalid(form, err.data && err.data.errors);
      toast(firstError(err), 'error');
    }
  }

  async function resetStaffPassword(id, email) {
    try {
      const out = await api(`/api/admin/users/${encodeURIComponent(id)}/password`, { method: 'POST', body: {} });
      await loadStaff();
      if (out.generatedPassword) showGeneratedPassword(out.generatedPassword, email);
      toast('تم توليد كلمة مرور جديدة، وسجّل خروج الحساب من كل الأجهزة', 'warning');
    } catch (err) { toast(firstError(err), 'error'); }
  }

  async function toggleStaff(id, active) {
    try {
      await api(`/api/admin/users/${encodeURIComponent(id)}/active`, { method: 'POST', body: { active: !active } });
      await loadStaff();
      toast(active ? 'تم إيقاف الحساب' : 'تم تفعيل الحساب', 'warning');
    } catch (err) { toast(firstError(err), 'error'); }
  }

  async function deleteStaff(id) {
    if (!window.confirm('حذف الحساب نهائياً؟')) return;
    try {
      await api(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await loadStaff();
      toast('تم حذف الحساب');
    } catch (err) { toast(firstError(err), 'error'); }
  }

  // ---------- import / export ----------
  const IMPORT_TEMPLATE = {
    clubs: [{ name: 'نادي المثال', area: 'المعادي', poolType: 'مسبح 25م', features: 'وصف قصير للنادي' }],
    coaches: [{
      name: 'كابتن مثال', club: 'نادي المثال', specialty: 'تأسيس وتعليم مبتدئين', level: 'مبتدئ',
      experience: 5, pricePerSession: 220, bio: 'نبذة عن المدرب وشهاداته.',
      packages: [{ title: 'باقة 8 حصص', sessions: 8, price: 1500, tag: 'الأكثر طلباً' }],
      slots: [{ weekday: 'السبت', timeLabel: 'السبت 10:00 ص', capacity: 6 }]
    }]
  };

  function importPayload() {
    const raw = $('importText').value.trim();
    if (!raw) throw new Error('الصق JSON الأول');
    let parsed;
    try { parsed = JSON.parse(raw); } catch (e) { throw new Error('JSON غير صالح: ' + e.message); }
    return parsed;
  }

  function renderImportResult(result, mode) {
    const box = $('importResult');
    if (!box) return;
    if (result.fatal) {
      box.innerHTML = `<div class="p-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 font-bold">${esc(result.fatal)}</div>`;
      return;
    }
    const labels = { clubs: 'أندية', coaches: 'مدربين', packages: 'باقات', slots: 'مواعيد' };
    const rows = Object.keys(labels).map((k) => {
      const s = result.summary[k];
      return `<div class="flex justify-between gap-3"><span class="font-bold">${esc(labels[k])}</span><span class="font-mono text-slate-500">جديد ${s.create} • تحديث ${s.update} • بدون تغيير ${s.unchanged} • خطأ ${s.error}</span></div>`;
    }).join('');
    const updates = result.items.filter((i) => i.action === 'update').slice(0, 8).map((i) => `
      <div class="text-[10px] text-slate-500">تحديث ${esc(i.target || i.key)} <span class="text-slate-400">(${i.matchedBy === 'id' ? 'بالمعرّف' : 'بالاسم'})</span></div>`).join('');
    let idNote = '';
    if (result.items.length && result.matchedById === false) {
      idNote = result.payloadInstance
        ? '<div class="p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-900">الملف من قاعدة بيانات تانية، فالمعرّفات اتجاهلت والمطابقة بالاسم.</div>'
        : '<div class="p-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-900">الملف مش تصدير من المنصة (مفيش معرّفات)، فالمطابقة بالاسم. لو عايز تعديل سجل موجود استخدم «تصدير الحالي» وعدّل عليه.</div>';
    }
    const errors = result.items.filter((i) => i.action === 'error').slice(0, 8).map((i) => `
      <div class="p-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-800">
        <span class="font-extrabold">${esc(i.kind)} ${esc(i.key)}</span>:
        ${Object.values(i.errors).map((m) => esc(m)).join(' • ')}
      </div>`).join('');
    const applied = result.applied
      ? `<div class="p-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 font-extrabold">تم التنفيذ: أندية +${result.created.clubs} ~${result.updated.clubs} =${result.unchanged.clubs}، مدربين +${result.created.coaches} ~${result.updated.coaches} =${result.unchanged.coaches}، باقات +${result.created.packages} ~${result.updated.packages} =${result.unchanged.packages}، مواعيد +${result.created.slots} ~${result.updated.slots} =${result.unchanged.slots}</div>`
      : `<div class="p-2 rounded-lg bg-slate-100 border border-slate-200 font-bold">${mode === 'apply' ? 'مفيش تغيير — الملف فيه أخطاء.' : 'معاينة بس: مفيش أي حاجة اتكتبت.'}</div>`;
    box.innerHTML = idNote + applied + rows + updates + errors;
  }

  async function previewImport() {
    try {
      const data = importPayload();
      const out = await api('/api/admin/import', { method: 'POST', body: { mode: 'dry-run', data } });
      state.importPreviewOk = out.ok === true;
      $('importApplyBtn').disabled = !state.importPreviewOk;
      renderImportResult(out, 'dry-run');
      toast(out.ok ? 'الملف سليم — تقدر تنفّذ' : 'فيه أخطاء، صلّحها قبل التنفيذ', out.ok ? 'success' : 'error');
    } catch (err) {
      $('importApplyBtn').disabled = true;
      renderImportResult({ fatal: firstError(err) }, 'dry-run');
    }
  }

  async function applyImport() {
    try {
      const data = importPayload();
      const out = await api('/api/admin/import', { method: 'POST', body: { mode: 'apply', data } });
      renderImportResult(out, 'apply');
      toast(out.applied ? 'تم الاستيراد' : 'الاستيراد اترفض', out.applied ? 'success' : 'error');
      if (out.applied) {
        $('importApplyBtn').disabled = true;
        await refresh();
      }
    } catch (err) {
      renderImportResult({ fatal: firstError(err) }, 'apply');
    }
  }

  async function exportData() {
    try {
      const out = await api('/api/admin/export');
      $('importText').value = JSON.stringify(out.data, null, 2);
      toast('تم تحميل البيانات الحالية في الصندوق', 'success');
    } catch (err) { toast(firstError(err), 'error'); }
  }

  // ---------- edit existing records ----------
  function renderEditTargets() {
    const kind = $('editKind').value;
    const target = $('editTarget');
    const list = kind === 'coach'
      ? state.coaches.map((c) => ({ id: c.id, label: `${c.name} — ${c.clubName}` }))
      : state.clubs.map((c) => ({ id: c.id, label: `${c.name} — ${c.area}` }));
    target.innerHTML = list.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');
    renderEditFields();
  }

  function field(id, label, value, type = 'text') {
    return `<label class="block"><span class="block text-[11px] font-bold text-slate-600 mb-1">${esc(label)}</span>
      <input id="edit-${id}" type="${type}" value="${esc(value)}" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm outline-none focus:border-cyan-500" /></label>`;
  }

  function renderEditFields() {
    const box = $('editFields');
    const kind = $('editKind').value;
    const id = Number($('editTarget').value);
    if (kind === 'coach') {
      const c = state.coaches.find((x) => x.id === id);
      if (!c) { box.innerHTML = ''; return; }
      box.innerHTML = field('name', 'الاسم', c.name)
        + field('specialty', 'التخصص', c.specialty)
        + `<label class="block"><span class="block text-[11px] font-bold text-slate-600 mb-1">المستوى</span>
            <select id="edit-level" class="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold outline-none">
              ${['مبتدئ', 'متوسط', 'متقدم', 'بطولات'].map((l) => `<option ${l === c.level ? 'selected' : ''}>${esc(l)}</option>`).join('')}
            </select></label>`
        + field('experience', 'سنوات الخبرة', c.experience, 'number')
        + field('pricePerSession', 'سعر الحصة', c.pricePerSession, 'number')
        + field('bio', 'نبذة', c.bio)
        + `<label class="flex items-center gap-2 text-xs font-bold text-slate-700 mt-1">
             <input type="checkbox" id="edit-active" ${c.active === false ? '' : 'checked'} /> نشط ومتاح للحجز
           </label>`;
    } else {
      const c = state.clubs.find((x) => x.id === id);
      if (!c) { box.innerHTML = ''; return; }
      box.innerHTML = field('name', 'الاسم', c.name)
        + field('area', 'المنطقة', c.area)
        + field('poolType', 'نوع المسبح', c.poolType)
        + field('features', 'مميزات', c.features);
    }
  }

  async function saveEdit() {
    const kind = $('editKind').value;
    const id = Number($('editTarget').value);
    if (!id) return;
    const payload = kind === 'coach'
      ? {
        name: $('edit-name').value,
        specialty: $('edit-specialty').value,
        level: $('edit-level').value,
        experience: Number($('edit-experience').value),
        pricePerSession: Number($('edit-pricePerSession').value),
        bio: $('edit-bio').value,
        active: $('edit-active').checked
      }
      : {
        name: $('edit-name').value,
        area: $('edit-area').value,
        poolType: $('edit-poolType').value,
        features: $('edit-features').value
      };
    try {
      await api(`/api/admin/${kind === 'coach' ? 'coaches' : 'clubs'}/${id}`, { method: 'PATCH', body: payload });
      setText('editResult', 'تم الحفظ');
      toast('تم تحديث السجل', 'success');
      await refresh();
      renderEditTargets();
    } catch (err) {
      const errors = (err.data && err.data.errors) || {};
      setText('editResult', Object.values(errors)[0] || firstError(err));
      toast(firstError(err), 'error');
    }
  }

  // ---------- own account security ----------
  async function submitPassword(event) {
    event.preventDefault();
    const form = $('passwordForm');
    const next = $('pwNew').value;
    if (next !== $('pwConfirm').value) {
      toast('تأكيد كلمة المرور مش مطابق', 'error');
      return;
    }
    try {
      markInvalid(form, null);
      const out = await api('/api/auth/password', {
        method: 'POST',
        body: { currentPassword: $('pwCurrent').value, newPassword: next }
      });
      state.csrf = out.csrf;
      form.reset();
      toast('تم تغيير كلمة المرور، وكل الأجهزة التانية اتسجل خروجها', 'success');
    } catch (err) {
      markInvalid(form, err.data && err.data.errors);
      toast(firstError(err), 'error');
    }
  }

  function askDeleteAccount() {
    const box = $('deleteAccountConfirm');
    if (box) box.classList.remove('hidden');
  }

  async function deleteAccount() {
    try {
      await api('/api/auth/account', { method: 'DELETE', body: { password: $('deleteAccountPassword').value } });
      toast('تم حذف الحساب', 'warning');
      state.user = null;
      state.csrf = '';
      showAuthGate('تم حذف الحساب');
    } catch (err) {
      toast(firstError(err), 'error');
    }
  }

  // ---------- data ----------
  async function refresh() {
    const data = await api('/api/bootstrap');
    state.meta = data.meta;
    state.user = data.user;
    state.csrf = data.csrf || state.csrf;
    state.clubs = data.clubs;
    state.coaches = data.coaches;
    state.bookings = data.bookings;
    state.guardianThreads = data.guardianThreads || [];
    state.profile = data.profile;
    renderConsent();
    const devPanel = $('devToolsPanel');
    if (devPanel) devPanel.classList.toggle('hidden', !(state.meta && state.meta.devTools));
    fillFilterOptions();
    renderCoaches();
    renderClubs();
    renderBookings();
    renderCounters();
    applyRole();
    if (state.profile) renderProfile();
    if (state.user && state.user.role === 'admin') {
      await loadStaff();
      if ($('editTarget')) renderEditTargets();
    }
  }

  function markConnected() {
    const dot = $('dbStatusDot');
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-emerald-400';
    setText('connStatusText', state.meta?.demoAccounts ? 'متصل بالسيرفر المحلي ✓' : 'متصل بالسيرفر ✓');
  }

  async function enterApp() {
    hideAuthGate();
    await refresh();
    markConnected();
    switchTab('coaches');
    applyRole();
    window.AquaPwa?.session(state.user?.id);
  }

  window.AquaPwa?.mount(api, async (item) => {
    await refresh();
    switchTab('bookings');
    if (item.kind === 'message') openThread(item.bookingId);
    else document.querySelector(`[data-action="open-thread"][data-id="${item.bookingId}"]`)?.focus();
  });

  // ---------- events ----------
  document.addEventListener('click', (event) => {
    const el = event.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    if (action === 'tab') switchTab(el.dataset.tab);
    else if (action === 'open-modal') openModal(el.dataset.coachId);
    else if (action === 'close-modal') closeModal();
    else if (action === 'auth-mode') setAuthMode(el.dataset.mode);
    else if (action === 'fill-demo') {
      setAuthMode('login');
      $('authEmail').value = el.dataset.email;
      $('authPassword').value = 'Demo12345!';
      hideAuthError();
    } else if (action === 'pick-package') {
      state.modal.packageId = Number(el.dataset.packageId);
      document.querySelectorAll('[data-action="pick-package"]').forEach((b) => {
        b.className = b === el
          ? 'text-right cursor-pointer p-3 rounded-xl border-2 transition border-cyan-600 bg-cyan-50/60'
          : 'text-right cursor-pointer p-3 rounded-xl border-2 transition border-slate-200 hover:border-slate-300';
      });
      updateTotal();
      renderSchedulePreview();
    } else if (action === 'filter-club') {
      state.filters.club = el.dataset.club;
      const sel = $('filterClub');
      if (sel) sel.value = el.dataset.club;
      renderCoaches();
      switchTab('coaches');
    } else if (action === 'staff-reset') resetStaffPassword(el.dataset.id, el.dataset.email);
    else if (action === 'staff-toggle') toggleStaff(el.dataset.id, el.dataset.active === '1');
    else if (action === 'staff-delete') deleteStaff(el.dataset.id);
    else if (action === 'open-thread') openThread(el.dataset.id);
    else if (action === 'cancel-booking') cancelBooking(el.dataset.id);
    else if (action === 'delete-booking') deleteBooking(el.dataset.id);
  });

  document.querySelectorAll('.nav-btn').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  const searchInput = $('filterSearch');
  if (searchInput) searchInput.addEventListener('input', () => { state.filters.q = searchInput.value; renderCoaches(); });
  [['filterClub', 'club'], ['filterSpecialty', 'specialty'], ['filterLevel', 'level']].forEach(([id, key]) => {
    const el = $(id);
    if (el) el.addEventListener('change', () => { state.filters[key] = el.value; renderCoaches(); });
  });

  if ($('modalSlotSelect')) $('modalSlotSelect').addEventListener('change', (e) => { state.modal.slotId = e.target.value; renderDates(); });
  if ($('modalSlotDate')) $('modalSlotDate').addEventListener('change', renderSchedulePreview);
  if ($('modalSwimmerDob')) $('modalSwimmerDob').addEventListener('change', updateMinorBox);
  if ($('confirmBookingForm')) $('confirmBookingForm').addEventListener('submit', submitBooking);
  if ($('profDob')) $('profDob').addEventListener('change', evaluateProfileAge);
  if ($('profileForm')) $('profileForm').addEventListener('submit', submitProfile);
  if ($('addCoachForm')) $('addCoachForm').addEventListener('submit', submitCoach);
  if ($('addClubForm')) $('addClubForm').addEventListener('submit', submitClub);
  if ($('authForm')) $('authForm').addEventListener('submit', submitAuth);
  if ($('logoutBtn')) $('logoutBtn').addEventListener('click', logout);
  if ($('staffForm')) $('staffForm').addEventListener('submit', submitStaff);
  if ($('staffRole')) $('staffRole').addEventListener('change', fillStaffCoachSelect);
  if ($('importPreviewBtn')) $('importPreviewBtn').addEventListener('click', previewImport);
  if ($('importApplyBtn')) $('importApplyBtn').addEventListener('click', applyImport);
  if ($('importExportBtn')) $('importExportBtn').addEventListener('click', exportData);
  if ($('importTemplateBtn')) {
    $('importTemplateBtn').addEventListener('click', () => {
      $('importText').value = JSON.stringify(IMPORT_TEMPLATE, null, 2);
      $('importApplyBtn').disabled = true;
    });
  }
  if ($('importFile')) {
    $('importFile').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => { $('importText').value = String(reader.result || ''); $('importApplyBtn').disabled = true; };
      reader.readAsText(file);
    });
  }
  if ($('editKind')) $('editKind').addEventListener('change', renderEditTargets);
  if ($('editTarget')) $('editTarget').addEventListener('change', renderEditFields);
  if ($('editSaveBtn')) $('editSaveBtn').addEventListener('click', saveEdit);
  if ($('passwordForm')) $('passwordForm').addEventListener('submit', submitPassword);
  if ($('deleteAccountBtn')) $('deleteAccountBtn').addEventListener('click', askDeleteAccount);
  if ($('deleteAccountConfirmBtn')) $('deleteAccountConfirmBtn').addEventListener('click', deleteAccount);
  if ($('deleteAccountCancelBtn')) {
    $('deleteAccountCancelBtn').addEventListener('click', () => {
      const box = $('deleteAccountConfirm');
      if (box) box.classList.add('hidden');
    });
  }
  if ($('deleteDataBtn')) $('deleteDataBtn').addEventListener('click', askDeleteConfirm);
  if ($('deleteConfirmBtn')) $('deleteConfirmBtn').addEventListener('click', deleteMyData);
  if ($('deleteCancelBtn')) {
    $('deleteCancelBtn').addEventListener('click', () => {
      const box = $('deleteConfirmBox');
      if (box) box.classList.add('hidden');
    });
  }

  const demo = $('sanitizerDemoInput');
  if (demo) {
    demo.addEventListener('input', () => {
      const out = $('sanitizerDemoOutput');
      if (out) out.textContent = demo.value || '(اكتب نص لتشوفه كنص عادي مش كود)';
    });
  }

  // ---------- boot ----------
  (async function boot() {
    api('/api/health', { allow401: true }).then((status) => {
      if (status.demoAccounts) {
        renderDemoAccounts();
        if ($('demoAuthSection')) $('demoAuthSection').hidden = false;
        if ($('deploymentBadge')) $('deploymentBadge').hidden = false;
        setText('authIntro', 'نسخة تجريبية محلية. الدخول بحساب تجريبي.');
        setText('demoHeroLabel', 'نسخة تجريبية محلية. بيانات وهمية، بدون نشر.');
      }
      if ((status.demoAccounts || status.demoCatalog) && $('demoHero')) $('demoHero').hidden = false;
    }).catch(() => {});
    setAuthMode('login');
    try {
      const me = await api('/api/auth/me', { allow401: true });
      state.csrf = me.csrf;
      await enterApp();
    } catch {
      showAuthGate();
    }
  })();
})();
