// Browser regression and screenshots against a disposable synthetic database.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import puppeteer from 'puppeteer-core';

const dir = mkdtempSync(join(tmpdir(), 'aquamatch-ui-'));
const out = process.env.OUT || join(process.cwd(), 'evidence-messages');
mkdirSync(out, { recursive: true });
delete process.env.RENDER;
delete process.env.DATABASE_URL;
process.env.AQUAMATCH_DB = join(dir, 'synthetic.db');
process.env.AQUAMATCH_TODAY = '2026-12-16';
const { server, db } = (await import('../src/server.js')).default;
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [];
const guardianEmail = 'guardian-demo@example.invalid';

async function account(email, { register = false, width = 1120, height = 820 } = {}) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  await page.goto(base, { waitUntil: 'networkidle0' });
  if (register) {
    await page.click('[data-action="auth-mode"][data-mode="register"]');
    await page.type('#authName', 'ولي أمر تجريبي');
  }
  await page.type('#authEmail', email);
  await page.type('#authPassword', register ? 'Guardian12345!' : 'Demo12345!');
  await page.click('#authSubmit');
  await page.waitForSelector('#coachesGrid article', { visible: true });
  return page;
}

async function bookings(page) {
  await page.click('.nav-btn[data-tab="bookings"]');
  await page.waitForSelector('#tab-bookings:not(.hidden)');
  await new Promise((resolve) => setTimeout(resolve, 180));
}
async function openThread(page, id) {
  await page.click(`[data-action="open-thread"][data-id="${id}"]`);
  await page.waitForFunction(() => document.querySelector('#threadSubtitle')?.textContent.includes('AQ-'));
  await page.evaluate(() => document.fonts.ready.then(() => true));
}
async function send(page, text) {
  await page.type('#threadText', text);
  await page.click('#threadSend');
  await page.waitForFunction(() => document.querySelector('#threadStatus')?.textContent.startsWith('تم الإرسال') || document.querySelector('#threadStatus')?.textContent.startsWith('تم إرسال'));
  await page.waitForFunction(() => document.querySelector('#threadSend') && !document.querySelector('#threadSend').disabled);
}
const body = (page, selector) => page.$eval(selector, (el) => el.innerText);
const shot = (page, name) => page.screenshot({ path: join(out, name) });

try {
  const owner = await account('swimmer1@aquamatch.local');
  const guardian = await account(guardianEmail, { register: true });
  const coach = await account('coach1@aquamatch.local');
  const admin = await account('admin@aquamatch.local');
  const other = await account('swimmer2@aquamatch.local');

  await owner.click('[data-action="open-modal"]');
  await owner.waitForSelector('#modalSlotDate option:checked');
  await owner.$eval('#modalSwimmerDob', (el) => { el.value = '2016-04-12'; el.dispatchEvent(new Event('change', { bubbles: true })); });
  await owner.type('#modalGuardianName', 'ولي أمر تجريبي');
  await owner.type('#modalGuardianPhone', '01000000001');
  await owner.click('#modalGuardianConsent');
  await owner.type('#modalNotes', 'أول حصة. رقم التواصل 010 0000 0002');
  const pendingBooking = owner.waitForResponse((r) => r.url().endsWith('/api/bookings') && r.request().method() === 'POST', { timeout: 7000 });
  await owner.$eval('#confirmBookingForm', (form) => { if (!form.checkValidity()) throw new Error('Booking form invalid'); form.requestSubmit(); });
  const savedBooking = await pendingBooking;
  assert.equal(savedBooking.status(), 201, await savedBooking.text());
  const button = await owner.waitForSelector('#bookingsList [data-action="open-thread"]', { visible: true });
  const id = await button.evaluate((el) => el.dataset.id);
  await openThread(owner, id);
  await send(owner, 'مساء الخير يا كابتن، هنتقابل فين أول حصة؟ رقمي 01000000003');
  assert.match(await body(owner, '#threadMessages'), /تم إخفاء بيانات التواصل/);
  assert.doesNotMatch(await body(owner, '#threadMessages'), /01000000003/);

  for (const page of [coach, admin]) await page.reload({ waitUntil: 'networkidle0' });
  await bookings(coach);
  const coachBooking = await body(coach, '#bookingsList');
  assert.match(coachBooking, /بيانات تواصل ولي الأمر مخفية/);
  assert.match(coachBooking, /تم إخفاء بيانات التواصل/);
  assert.doesNotMatch(coachBooking, /01000000001|010 0000 0002/);
  await coach.evaluate(() => document.fonts.ready.then(() => true));
  await shot(coach, 'aquamatch-coach-booking.png');
  await openThread(coach, id);
  await send(coach, 'أهلاً يا يوسف، نتقابل عند بوابة المسبح قبل الحصة بعشر دقايق.');

  await bookings(admin);
  await openThread(admin, id);
  assert.equal(await admin.$('#threadText'), null);
  await admin.type('#threadGuardianEmail', guardianEmail);
  await admin.click('#threadGuardianVerified');
  await admin.click('#threadLink');
  await admin.waitForSelector('#threadUnlink', { visible: true });

  await guardian.reload({ waitUntil: 'networkidle0' });
  await bookings(guardian);
  await guardian.waitForSelector('#guardianThreadsTitle', { visible: true });
  await openThread(guardian, id);
  await send(guardian, 'تمام، هكون مع يوسف عند البوابة قبل الحصة.');
  assert.match(await body(guardian, '#threadMessages'), /يا يوسف/);
  await shot(guardian, 'aquamatch-guardian-thread.png');

  await admin.click('#threadRefresh');
  await admin.waitForFunction(() => document.querySelectorAll('#threadMessages article').length === 3);
  const adminMessages = await body(admin, '#threadMessages');
  assert.match(adminMessages, /تم إخفاء بيانات التواصل/);
  assert.match(adminMessages, /هكون مع يوسف/);
  assert.doesNotMatch(adminMessages, /01000000003/);
  await (await admin.$('#bookingThread')).screenshot({ path: join(out, 'aquamatch-admin-thread.png') });

  await bookings(other);
  assert.equal(await other.$(`[data-action="open-thread"][data-id="${id}"]`), null);
  assert.equal(await other.evaluate(async (id) => (await fetch(`/api/bookings/${id}/messages`)).status, id), 404);

  await guardian.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
  const fits = await guardian.$eval('#bookingThread', (el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1;
  });
  assert.equal(fits, true);
  await shot(guardian, 'aquamatch-mobile-check.png');
  assert.deepEqual(errors, []);
  console.log(`Browser checks passed: coach booking, filtered message, admin linkage and read-only view, guardian reply, unrelated swimmer isolation, mobile fit. Screenshots: ${out}`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
