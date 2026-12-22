'use strict';
(function () {
  let installEvent, registration, api, route, nav, dialog, feed, deviceSubscription, userId;
  let requested = new URLSearchParams(location.search).get('notifications') === '1';
  let poll = 0;
  let installedHere = false;
  const $ = (id) => document.getElementById(id);
  const time = new Intl.DateTimeFormat('ar-EG', { timeZone: 'Africa/Cairo', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const isAppleMobile = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const supported = () => !!registration && 'Notification' in window && 'PushManager' in window;

  addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installEvent = event;
    updateControls();
  });
  addEventListener('appinstalled', () => { installedHere = true; installEvent = null; updateControls(); });
  if (isSecureContext && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type !== 'AQUAMATCH_NOTIFICATIONS') return;
      requested = true;
      if (userId) open();
    });
    navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(async (ready) => {
      registration = ready;
      if (supported()) deviceSubscription = await registration.pushManager.getSubscription();
      updateControls();
    }).catch(() => updateControls());
  }

  function setStatus(text, error = false) {
    if (!$('pwaStatus')) return;
    $('pwaStatus').textContent = text;
    $('pwaStatus').dataset.error = String(error);
  }

  function updateControls() {
    if (!dialog?.open) return;
    const installed = standalone();
    $('pwaInstall').hidden = !installEvent || installed;
    $('pwaInstallHint').textContent = installed ? 'التطبيق مفتوح في نافذة مستقلة.' : installedHere ? 'اتثبت AquaMatch. تقدر تفتحه من أيقونته.' : !isSecureContext
      ? 'التثبيت على الموبايل يحتاج موقع شغّال على HTTPS.' : installEvent ? 'ثبّت AquaMatch علشان يفتح من أيقونة مستقلة.' : isAppleMobile()
        ? 'في Safari افتح مشاركة، ثم إضافة إلى الشاشة الرئيسية.' : 'لو المتصفح بيدعم التثبيت، هتلاقيه في قائمة المتصفح.';
    // Initially unknown does not mean unavailable. Render the real server state after the feed arrives.
    const on = !!feed?.push.active;
    const enabled = on && !!deviceSubscription && supported() && Notification.permission === 'granted';
    $('pwaPush').hidden = !feed || (!on && (!feed.push.publicKey || !supported() || (isAppleMobile() && !installed) || Notification.permission === 'denied'));
    $('pwaPush').textContent = on ? 'إيقاف تنبيهات الجهاز' : 'تشغيل تنبيهات الجهاز';
    $('pwaPushHint').textContent = !feed ? 'جاري التحقق من إعدادات التنبيه…' : !feed.push.publicKey
      ? 'تنبيهات الجهاز مش مفعّلة على السيرفر. التنبيهات محفوظة هنا لما تفتح التطبيق.'
      : isAppleMobile() && !installed ? 'على iPhone وiPad، أضف التطبيق للشاشة الرئيسية وافتحه من الأيقونة لتشغيل تنبيهات الجهاز.'
      : !supported() ? 'متصفحك أو الاتصال الحالي مش بيدعم تنبيهات الجهاز. سجل التنبيهات يفضل متاح هنا.'
      : Notification.permission === 'denied' ? 'الإذن مقفول من المتصفح. فعّله من إعدادات الموقع لو عايز تنبيهات الجهاز.'
      : enabled ? 'تنبيهات الجهاز مفعّلة لحد تسجيل الخروج أو انتهاء الجلسة. الإشعار ما بيعرضش نص الرسالة أو تفاصيل الحجز.'
      : on ? 'اشتراك الجهاز محتاج يتجدّد. أوقفه وبعدين شغّله من جديد.'
      : 'تقدر تشغّل تنبيه مختصر على الجهاز. الإشعار ما بيعرضش نص الرسالة أو تفاصيل الحجز.';
  }

  async function togglePush() {
    const owner = userId;
    const control = $('pwaPush');
    if (!userId || !feed || control.disabled) return;
    control.disabled = true;
    try {
      if (feed.push.active) {
        await api('/api/notifications/subscription', { method: 'DELETE' });
        try { await deviceSubscription?.unsubscribe(); } catch { /* server already disabled */ }
        deviceSubscription = null;
        setStatus('اتوقفت تنبيهات الجهاز.');
      } else {
        if (!supported() || !feed.push.publicKey) return;
        const bytes = window.atob(feed.push.publicKey.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (feed.push.publicKey.length % 4)) % 4));
        const key = Uint8Array.from(bytes, (c) => c.charCodeAt(0));
        const oldKey = deviceSubscription?.options?.applicationServerKey;
        if (oldKey && String(new Uint8Array(oldKey)) !== String(key)) {
          await deviceSubscription.unsubscribe();
          deviceSubscription = null;
          setStatus('تم مسح الاشتراك القديم. اضغط تشغيل مرة تانية.');
          return;
        }
        // Call subscribe from the click itself so the permission prompt has user activation.
        deviceSubscription = deviceSubscription || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        if (owner !== userId) return;
        await api('/api/notifications/subscription', { method: 'PUT', body: deviceSubscription.toJSON() });
        setStatus('اتفعّلت تنبيهات الجهاز للجلسة دي.');
      }
      if (owner === userId) await load();
    } catch {
      if (owner === userId) {
        setStatus('تعذّر تغيير تنبيهات الجهاز. اتأكد من إذن المتصفح وحاول تاني.', true);
        updateControls();
      }
    } finally { control.disabled = false; }
  }

  function list(items, append) {
    const box = $('pwaInbox');
    if (!append) box.replaceChildren();
    if (!append && !items.length) {
      const empty = document.createElement('li');
      empty.textContent = 'مفيش تنبيهات جديدة أو سابقة للحساب ده.';
      box.append(empty);
    }
    for (const item of items) {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.unread = String(!item.readAt);
      const name = document.createElement('span');
      name.textContent = item.kind === 'booking' ? 'حجز جديد' : 'رسالة جديدة في الحجز';
      const date = document.createElement('time');
      date.dateTime = item.createdAt;
      date.textContent = time.format(new Date(item.createdAt));
      button.append(name, date);
      button.addEventListener('click', async () => {
        const owner = userId;
        button.disabled = true;
        try {
          await api('/api/notifications/read', { method: 'POST', body: { id: item.id } });
          if (owner !== userId) return;
          dialog.close();
          await route(item);
          load(true);
        } catch { if (owner === userId) setStatus('تعذّر فتح التنبيه. جرّب التحديث.', true); }
        finally { button.disabled = false; }
      });
      li.append(button);
      box.append(li);
    }
  }

  async function load(quiet = false, older = false) {
    if (!userId || (older && !feed?.before)) return;
    const owner = userId;
    try {
      const data = await api(`/api/notifications${older ? `?before=${encodeURIComponent(feed.before)}` : ''}`);
      if (owner !== userId) return;
      $('notifCount').textContent = data.unread > 99 ? '99+' : String(data.unread);
      $('notifCount').hidden = data.unread === 0;
      if (!quiet || !dialog?.open) feed = data;
      if (!quiet && dialog?.open) {
        list(data.items, older);
        $('pwaOlder').hidden = !data.before;
        $('pwaReadAll').disabled = data.unread === 0;
        updateControls();
      }
    } catch { if (owner === userId && !quiet) setStatus('ما قدرناش نحمّل التنبيهات. جرّب التحديث.', true); }
  }

  function open() {
    if (!userId) return;
    requested = false;
    if (new URLSearchParams(location.search).get('notifications') === '1') history.replaceState(null, '', '/');
    if (!dialog.open) dialog.showModal();
    setStatus('');
    updateControls();
    load();
  }

  function mount(fetchApi, openEvent) {
    api = fetchApi;
    route = openEvent;
    nav = document.createElement('button');
    nav.id = 'notifNav';
    nav.type = 'button';
    nav.hidden = true;
    nav.innerHTML = 'التنبيهات <span id="notifCount" hidden>0</span>';
    nav.addEventListener('click', open);
    $('mainNav').append(nav);
    dialog = document.createElement('dialog');
    dialog.id = 'notificationsDialog';
    dialog.setAttribute('aria-labelledby', 'notificationsTitle');
    dialog.innerHTML = `<header class="am-thread-head"><div><h2 id="notificationsTitle">التنبيهات</h2><p>الحجوزات الجديدة ورسائلها</p></div><button class="am-thread-close" type="button" aria-label="إغلاق" autofocus>×</button></header>
      <div class="pwa-panel"><section class="pwa-section"><h3>تثبيت التطبيق</h3><p id="pwaInstallHint"></p><button id="pwaInstall" class="am-thread-button" type="button" hidden>تثبيت AquaMatch</button></section>
      <section class="pwa-section"><h3>تنبيهات على الجهاز</h3><p id="pwaPushHint"></p><button id="pwaPush" class="am-thread-button" type="button" hidden></button></section>
      <div class="pwa-feed-toolbar"><strong>سجل التنبيهات</strong><div><button id="pwaRefresh" class="am-thread-button" type="button">تحديث</button> <button id="pwaReadAll" class="am-thread-button" type="button" disabled>تعليم الكل كمقروء</button></div></div>
      <ul id="pwaInbox" class="pwa-inbox" aria-label="سجل التنبيهات"></ul><div class="pwa-controls"><button id="pwaOlder" class="am-thread-button" type="button" hidden>تنبيهات أقدم</button></div>
      <p id="pwaStatus" role="status"></p></div>`;
    document.body.append(dialog);
    dialog.querySelector('.am-thread-close').addEventListener('click', () => dialog.close());
    $('pwaPush').addEventListener('click', togglePush);
    $('pwaRefresh').addEventListener('click', () => load());
    $('pwaOlder').addEventListener('click', () => load(false, true));
    $('pwaReadAll').addEventListener('click', async () => {
      try { await api('/api/notifications/read', { method: 'POST', body: { all: true } }); await load(); }
      catch { setStatus('تعذّر تحديث التنبيهات.', true); }
    });
    $('pwaInstall').addEventListener('click', async () => {
      const prompt = installEvent;
      if (!prompt) return;
      installEvent = null;
      try { await prompt.prompt(); await prompt.userChoice; } catch { /* menu remains available */ }
      updateControls();
    });
    document.addEventListener('visibilitychange', () => { if (userId && !document.hidden) load(!dialog.open); });
    window.addEventListener('online', () => { if (userId) load(!dialog.open); });
  }

  function session(id) {
    if (!nav || userId === id) return;
    userId = id;
    feed = null;
    $('notifCount').hidden = true;
    $('pwaInbox').replaceChildren();
    dialog.close();
    nav.hidden = !id;
    clearInterval(poll);
    if (id) {
      if (requested) open();
      else load(true);
      poll = setInterval(() => { if (!document.hidden) load(!dialog.open); }, 30000);
    } else if (registration) {
      registration.getNotifications().then((rows) => rows.forEach((entry) => entry.close())).catch(() => {});
    }
  }

  window.AquaPwa = { mount, session };
}());
