// Disposable Chrome verification. DevTools injects a synthetic push event; no
// browser push service or real subscriber is used by this test.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import puppeteer from 'puppeteer-core';

const dir = mkdtempSync(join(tmpdir(), 'aquamatch-pwa-ui-'));
const out = process.env.OUT || join(process.cwd(), 'evidence-pwa');
mkdirSync(out, { recursive: true });
delete process.env.RENDER;
delete process.env.DATABASE_URL;
process.env.AQUAMATCH_DB = join(dir, 'synthetic.db');
process.env.AQUAMATCH_TODAY = '2026-12-16';
const { server, db } = (await import('../src/server.js')).default;
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const close = () => new Promise((resolve) => server.close(resolve));
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome',
  headless: process.env.HEADED !== '1', userDataDir: join(dir, 'profile'),
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });

async function operator(email) {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Demo12345!' }) });
  assert.equal(r.status, 200);
  const { csrf } = await r.json();
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return (path, body) => fetch(base + path, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf,
    'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

try {
  const owner = await operator('swimmer1@aquamatch.local');
  const coach = await operator('coach1@aquamatch.local');
  const booking = await owner('/api/bookings', { coachId: 1, packageId: 1, slotId: 1, startDate: '2026-12-19',
    swimmerName: 'سباح تجريبي', swimmerDob: '2002-04-12', notes: 'حجز تجريبي' });
  assert.equal(booking.status, 201, await booking.clone().text());
  const { id } = await booking.json();
  assert.equal((await coach(`/api/bookings/${id}/messages`, { text: 'أهلاً، نتقابل عند بوابة المسبح.' })).status, 201);

  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewport({ width: 1120, height: 820, deviceScaleFactor: 1 });
  const cdp = await page.createCDPSession();
  const { version: browserVersion } = await page.browser().version().then((version) => ({ version }));
  let registrationId;
  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    registrationId = registrations.find((r) => r.scopeURL === base + '/' && !r.isDeleted)?.registrationId || registrationId;
  });
  await cdp.send('ServiceWorker.enable');
  await page.goto(base + '/?notifications=1', { waitUntil: 'networkidle0' });
  await page.waitForFunction(() => navigator.serviceWorker.controller?.scriptURL.endsWith('/sw.js'));
  const manifest = await cdp.send('Page.getAppManifest');
  assert.deepEqual(manifest.errors.filter((error) => error.critical), []);
  const raw = JSON.parse(manifest.data);
  assert.equal(raw.display, 'standalone');
  assert.equal(raw.start_url, '/');
  assert.deepEqual(raw.icons.map((icon) => icon.sizes), ['192x192', '512x512']);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  assert.deepEqual(installabilityErrors, []);
  console.log(`${browserVersion}: manifest, icon sizes, active worker and installability checks passed.`);

  await page.type('#authEmail', 'swimmer1@aquamatch.local');
  await page.type('#authPassword', 'Demo12345!');
  await page.click('#authSubmit');
  await page.waitForSelector('#notificationsDialog[open] #pwaInbox li button', { visible: true });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const inbox = await page.$eval('#pwaInbox', (el) => el.innerText);
  assert.match(inbox, /حجز جديد/);
  assert.match(inbox, /رسالة جديدة في الحجز/);
  assert.match(await page.$eval('#pwaPushHint', (el) => el.innerText), /مش مفعّلة على السيرفر/);
  assert.match(await page.$eval('#notifCount', (el) => el.innerText), /2/);
  await page.screenshot({ path: join(out, 'aquamatch-pwa-notifications.png') });
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  assert.equal(await page.$eval('#notificationsDialog', (el) => {
    const box = el.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1;
  }), true);
  await page.screenshot({ path: join(out, 'aquamatch-pwa-mobile-preview.png') });
  await page.setViewport({ width: 1120, height: 820, deviceScaleFactor: 1 });
  await page.click('#pwaInbox li:first-child button');
  await page.waitForFunction(() => document.querySelector('#threadMessages')?.textContent.includes('بوابة المسبح'));
  await page.click('#bookingThread .am-thread-close');
  await page.waitForFunction(() => document.querySelector('#notifCount').textContent === '1');

  await page.browserContext().overridePermissions(base, ['notifications']);
  assert.ok(registrationId);
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId, data: JSON.stringify({ kind: 'message', id: 101 }) });
  await page.waitForFunction(async () => (await (await navigator.serviceWorker.ready).getNotifications()).some((n) => n.tag === 'aquamatch-101'), { timeout: 8000 });
  const displayed = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
    .map((n) => ({ title: n.title, body: n.body, tag: n.tag })));
  assert.deepEqual(displayed, [{ title: 'رسالة جديدة في AquaMatch', body: 'افتح التطبيق عشان تشوف التنبيه.', tag: 'aquamatch-101' }]);
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId, data: JSON.stringify({ kind: 'booking', id: 102 }) });
  await page.waitForFunction(async () => (await (await navigator.serviceWorker.ready).getNotifications()).some((n) => n.tag === 'aquamatch-102' && n.title.includes('حجز جديد')));
  console.log('Service worker displayed generic booking and message notifications from synthetic events (no live delivery).');


  const cacheUrls = await page.evaluate(async () => (await (await caches.open('aquamatch-shell-v1')).keys()).map((req) => new URL(req.url).pathname));
  assert.deepEqual(cacheUrls.sort(), ['/assets/pwa/icon-192.png', '/offline.html']);
  assert.deepEqual(errors, []);
  await close();
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  assert.match(await page.$eval('main', (el) => el.innerText), /الحجوزات والرسائل مش متاحة من غير اتصال/);
  await page.screenshot({ path: join(out, 'aquamatch-pwa-offline.png') });
  console.log('Inbox route, read state, offline replay and static-only cache checks passed.');
} finally {
  await browser.close();
  if (server.listening) await close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
