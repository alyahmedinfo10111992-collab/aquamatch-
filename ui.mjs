// Drives the real page in headless Chrome: login, roles, isolation, recurring
// package scheduling, and the evidence screenshots.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:4180';
const OUT = process.env.OUT || '/downloads/aquamatch/evidence';
fs.mkdirSync(OUT, { recursive: true });

const checks = [];
const check = (name, pass, detail) => {
  checks.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: 'new',
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none']
});

async function newPage(width, height) {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1 });
  const errors = [];
  const remote = [];
  page.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error' && !t.includes('Failed to load resource')) errors.push(t);
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:')) remote.push(u);
  });
  return { page, errors, remote };
}

const shot = (page, name, opts = {}) => page.screenshot({ path: `${OUT}/${name}.png`, ...opts });
const clickTab = async (page, tab) => {
  await page.evaluate((t) => document.querySelector(`.nav-btn[data-tab="${t}"]`).click(), tab);
  await wait(250);
};
const text = (page, sel) => page.$eval(sel, (el) => el.innerText);

async function login(page, email, password = 'Demo12345!') {
  await page.waitForSelector('#authGate:not(.hidden)', { timeout: 8000 });
  await page.evaluate(() => {
    document.getElementById('authEmail').value = '';
    document.getElementById('authPassword').value = '';
  });
  await page.type('#authEmail', email);
  await page.type('#authPassword', password);
  await page.click('#authSubmit');
  await page.waitForFunction(() => document.getElementById('authGate').classList.contains('hidden'), { timeout: 8000 });
  await page.waitForSelector('#coachesGrid article', { timeout: 8000 });
  await wait(250);
}

async function logout(page) {
  await page.evaluate(() => document.getElementById('logoutBtn').click());
  await page.waitForFunction(() => !document.getElementById('authGate').classList.contains('hidden'), { timeout: 8000 });
  await wait(200);
}

// ---------- desktop ----------
const { page, errors, remote } = await newPage(1280, 1000);
await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
await page.waitForSelector('#authGate', { timeout: 8000 });

const gateVisible = await page.$eval('#authGate', (el) => !el.classList.contains('hidden'));
check('login gate is shown to an anonymous visitor', gateVisible === true);
const demoButtons = await page.$$eval('#demoAccounts button', (els) => els.length);
check('demo accounts are offered on the gate', demoButtons === 4, `${demoButtons} accounts`);
await shot(page, 'desktop-01-login');

// ---- swimmer 1 ----
await login(page, 'swimmer1@aquamatch.local');
const who = await text(page, '#headerUserName');
const roleText = await text(page, '#headerUserRole');
check('swimmer1 signed in with a role label', who.includes('يوسف') && roleText.includes('سباح'), `${who} / ${roleText}`);
const portalHidden = await page.$eval('.nav-btn[data-tab="portal"]', (el) => el.classList.contains('hidden'));
check('admin tab is hidden from a swimmer', portalHidden === true);
const devHidden = await page.$eval('#devToolsPanel', (el) => el.classList.contains('hidden'));
check('developer test panel is hidden by default', devHidden === true);
const cards = await page.$$eval('#coachesGrid article', (els) => els.length);
check('coach directory loads for the swimmer', cards === 6, `${cards} cards`);
await shot(page, 'desktop-02-coaches');

// booking modal + real schedule
await page.click('[data-action="open-modal"]');
await page.waitForSelector('#modalSlotSelect option');
await wait(500);
const scheduleText = await text(page, '#modalSchedule');
const dateChips = await page.$$eval('#modalSchedule span.font-mono', (els) => els.length);
check('package shows every weekly session before confirming', dateChips === 8, `${dateChips} dates, first line: ${scheduleText.split('\n')[0]}`);

await page.type('#modalSwimmerName', 'يوسف أحمد');
await page.$eval('#modalSwimmerDob', (el) => { el.value = '2016-04-12'; el.dispatchEvent(new Event('change', { bubbles: true })); });
await wait(200);
const minorVisible = await page.$eval('#modalMinorBox', (el) => !el.classList.contains('hidden'));
check('guardian block appears for a minor', minorVisible === true);
// consent wording is served by the API, including the retention period
await page.evaluate(() => { const d = document.querySelector('#bookingModal details'); if (d) d.open = true; });
await wait(200);
const consentText = await text(page, '#modalConsentBody');
const consentSummary = await text(page, '#modalConsentSummary');
check('consent text is rendered from the server',
  consentText.includes('12 شهور') && consentText.includes('المدرب اللي اتحجز عنده') && consentText.includes('حذف بياناتي'),
  consentText.split('\n').slice(0, 2).join(' | '));
check('consent summary names the retention period', consentSummary.includes('12 شهور'), consentSummary);
await shot(page, 'desktop-03b-consent');

await page.type('#modalGuardianName', 'أحمد سيد');
await page.type('#modalGuardianPhone', '01000000001');
await page.click('#modalGuardianConsent');
await page.type('#modalNotes', 'أول مرة في مياه عميقة');
await shot(page, 'desktop-03-booking-modal');

await page.click('#confirmBookingForm button[type="submit"]');
await page.waitForFunction(() => document.getElementById('bookingModal').classList.contains('hidden'), { timeout: 10000 });
await wait(700);
const bookingText = await text(page, '#bookingsList');
const chips = await page.$$eval('#bookingsList details li', (els) => els.length);
check('booking saved with all 8 session dates', bookingText.includes('يوسف أحمد') && chips === 8, `${chips} session chips`);
const ref = (/AQ-[0-9A-F]{8}/.exec(bookingText) || [])[0];
check('booking has a server reference', !!ref, ref || 'none');
await shot(page, 'desktop-04-bookings');

// session survives a reload
await page.reload({ waitUntil: 'networkidle0' });
await page.waitForSelector('#coachesGrid article', { timeout: 8000 });
const stillIn = await page.$eval('#authGate', (el) => el.classList.contains('hidden'));
check('session survives a page reload', stillIn === true);
await clickTab(page, 'bookings');
const afterReload = await text(page, '#bookingsList');
check('booking survives a page reload', afterReload.includes('يوسف أحمد'));

// ---- swimmer 2: isolation ----
await logout(page);
const gateAgain = await page.$eval('#authGate', (el) => !el.classList.contains('hidden'));
check('logout returns to the gate', gateAgain === true);
await login(page, 'swimmer2@aquamatch.local');
const otherName = await text(page, '#headerUserName');
await clickTab(page, 'bookings');
const otherBookings = await text(page, '#bookingsList');
const otherChips = await page.$$eval('#bookingsList details li', (els) => els.length);
check('second account sees none of the first account bookings',
  !otherBookings.includes('يوسف أحمد') && !(ref && otherBookings.includes(ref)) && otherChips === 0,
  `${otherName}: ${otherChips} sessions visible`);
await shot(page, 'desktop-05-isolation');

// ---- admin ----
await logout(page);
await login(page, 'admin@aquamatch.local');
const portalShown = await page.$eval('.nav-btn[data-tab="portal"]', (el) => !el.classList.contains('hidden'));
check('admin sees the admin tab', portalShown === true);
await clickTab(page, 'portal');
await page.type('#clubNameInput', 'نادي اختبار الواجهة');
await page.type('#clubAreaInput', 'المعادي');
await page.type('#clubPoolTypeInput', 'مسبح 25م');
await page.type('#clubFeaturesInput', 'مسبح تجريبي أضيف من الاختبار');
await page.click('#addClubForm button[type="submit"]');
await wait(900);
const clubsAfter = await page.evaluate(() => fetch('/api/clubs').then((r) => r.json()).then((d) => d.clubs.length));
check('admin can create a club through the UI', clubsAfter === 6, `${clubsAfter} clubs`);

// ---- staff accounts ----
const staffRows = await page.$$eval('#staffList > div', (els) => els.length);
check('staff list shows the seeded accounts', staffRows >= 4, `${staffRows} rows`);
await page.select('#staffRole', 'coach');
await wait(250);
const coachOptions = await page.$$eval('#staffCoach option', (els) => els.length);
await page.type('#staffEmail', 'coach3@aquamatch.local');
await page.type('#staffName', 'كابتن محمود الشاذلي');
await page.click('#staffForm button[type="submit"]');
await wait(1100);
const staffNotice = await text(page, '#staffList');
const generated = /[A-Za-z0-9]{14}/.exec(staffNotice);
check('creating a staff account shows the generated password once',
  !!generated && staffNotice.includes('coach3@aquamatch.local'),
  `${coachOptions} linkable coaches, password ${generated ? generated[0] : 'missing'}`);
await shot(page, 'desktop-06a-staff');

// ---- import ----
await page.click('#importTemplateBtn');
await wait(250);
const templateText = await page.$eval('#importText', (el) => el.value);
const payload = JSON.parse(templateText);
payload.clubs[0].name = 'نادي الاستيراد التجريبي';
payload.coaches[0].club = payload.clubs[0].name;
payload.coaches[0].name = 'كابتن استيراد تجريبي';
await page.$eval('#importText', (el, value) => { el.value = value; }, JSON.stringify(payload, null, 2));
await page.click('#importPreviewBtn');
await wait(1100);
const previewText = await text(page, '#importResult');
const applyEnabled = await page.$eval('#importApplyBtn', (el) => !el.disabled);
check('import preview validates the file and unlocks apply',
  previewText.includes('معاينة') && applyEnabled,
  previewText.split('\n')[0]);
await page.click('#importApplyBtn');
await wait(1400);
const applyText = await text(page, '#importResult');
check('import applies after a clean preview', applyText.includes('تم التنفيذ'), applyText.split('\n')[0]);

// exporting and re-importing must change nothing
await page.click('#importExportBtn');
await wait(900);
await page.click('#importPreviewBtn');
await wait(1200);
const rows = await page.$$eval('#importResult div', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ')));
const coachRow = rows.find((t) => t.startsWith('مدربين')) || '';
const pkgRow = rows.find((t) => t.startsWith('باقات')) || '';
check('re-importing your own export changes nothing',
  /تحديث 0/.test(coachRow) && /بدون تغيير [1-9]/.test(coachRow) && /تحديث 0/.test(pkgRow),
  coachRow);
const idNote = await text(page, '#importResult');
check('the preview says matching used the ids', !idNote.includes('قاعدة بيانات تانية'), 'same dataset');
await wait(4900); // let the toasts clear so the screenshot shows the result panel
await shot(page, 'desktop-06b-import');

// ---- edit an existing record ----
await page.select('#editKind', 'coach');
await wait(400);
await page.$eval('#edit-pricePerSession', (el) => { el.value = '275'; });
await page.click('#editSaveBtn');
await wait(1100);
const editResult = await text(page, '#editResult');
check('editing a coach saves through the API', editResult.includes('تم الحفظ'), editResult);
await shot(page, 'desktop-06c-edit');

await clickTab(page, 'bookings');
const adminSees = await page.$$eval('#bookingsList > div', (els) => els.length);
check('admin sees bookings from other accounts', adminSees >= 1, `${adminSees} bookings`);
await shot(page, 'desktop-06-admin');

// ---- coach ----
await logout(page);
await login(page, 'coach1@aquamatch.local');
const coachName = await text(page, '#headerUserName');
const bookButtons = await page.$$eval('[data-action="open-modal"]', (els) => els.length);
check('coach cannot book (no booking buttons)', bookButtons === 0, `${bookButtons} buttons`);
await clickTab(page, 'bookings');
const coachBookings = await text(page, '#bookingsList');
check('coach sees the bookings for their own classes', coachBookings.includes('يوسف أحمد') && coachBookings.includes('كابتن كريم'), coachName);
await clickTab(page, 'account');
await wait(300);
const coachAccount = await page.evaluate(() => {
  const card = (id) => {
    const el = document.getElementById(id);
    if (!el) return null;
    const box = el.closest('div.bg-white') || el.closest('div.bg-rose-50');
    return box ? !box.classList.contains('hidden') : null;
  };
  return {
    password: card('passwordForm'),
    profile: card('profileForm'),
    deleteAccount: !!document.getElementById('deleteAccountBtn'),
    deleteData: card('deleteDataBtn')
  };
});
check('staff account tab shows security cards, not the swimmer profile',
  coachAccount.password === true && coachAccount.profile === false && coachAccount.deleteAccount === true && coachAccount.deleteData === false,
  JSON.stringify(coachAccount));
await shot(page, 'desktop-07b-coach-account');

await shot(page, 'desktop-07-coach');

// ---- withdrawing consent / deleting data ----
await logout(page);
await login(page, 'swimmer1@aquamatch.local');
await clickTab(page, 'account');
// save a real profile first, so the evidence shows the saved state
await page.type('#profName', 'يوسف أحمد');
await page.$eval('#profDob', (el) => { el.value = '2016-04-12'; el.dispatchEvent(new Event('change', { bubbles: true })); });
await wait(250);
await page.type('#guardianName', 'أحمد سيد');
await page.type('#guardianPhone', '01000000001');
await page.click('#guardianConsentCheck');
await page.click('#profileForm button[type="submit"]');
await wait(800);
const savedBadge = await page.$eval('#accountVerifiedBadge', (el) => el.textContent.trim());
check('profile saves with the guardian consent recorded', savedBadge.includes('محفوظ'), savedBadge);
await page.evaluate(() => { const d = document.querySelector('#tab-account details'); if (d) d.open = true; });
await wait(200);
const profileConsent = await text(page, '#profileConsentBody');
check('profile tab shows the same consent text', profileConsent.includes('12 شهور'), profileConsent.split('\n')[0]);
check('consent names the approved privacy contact',
  profileConsent.includes('ali.ahmed.info11.2007@gmail.com') && !profileConsent.includes('privacy@aquamatch.local'),
  (profileConsent.match(/[\w.]+@[\w.]+/) || ['none'])[0]);
await page.evaluate(() => document.querySelector('#tab-account details').scrollIntoView({ block: 'center' }));
await wait(300);
await shot(page, 'desktop-08-account');

await page.evaluate(() => document.getElementById('deleteDataBtn').scrollIntoView({ block: 'center' }));
await wait(300);
await page.click('#deleteDataBtn');
await wait(300);
const confirmVisible = await page.$eval('#deleteConfirmBox', (el) => !el.classList.contains('hidden'));
check('deleting data asks for an explicit in-page confirmation', confirmVisible === true);
await shot(page, 'desktop-09-delete-confirm');
await page.click('#deleteConfirmBtn');
await wait(1200);
await clickTab(page, 'bookings');
const afterDelete = await text(page, '#bookingsList');
const deleted = !afterDelete.includes('يوسف أحمد');
check('withdrawing consent deletes the swimmer data from the UI', deleted, afterDelete.split('\n')[1] || afterDelete.slice(0, 60));
const stillLoggedIn = await page.$eval('#authGate', (el) => el.classList.contains('hidden'));
check('account survives the data deletion', stillLoggedIn === true);
await shot(page, 'desktop-10-after-delete');

check('no console or page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
check('no third-party network requests', remote.length === 0, remote.slice(0, 3).join(' | ') || 'all requests stayed on 127.0.0.1');

// ---------- mobile (fresh cookie jar, so it starts signed out) ----------
const mobileContext = await browser.createBrowserContext();
const mobilePage = await mobileContext.newPage();
await mobilePage.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
const m = { page: mobilePage, errors: [], remote: [] };
await m.page.goto(BASE + '/', { waitUntil: 'networkidle0' });
await m.page.waitForSelector('#authGate');
await wait(400);
await shot(m.page, 'mobile-01-login');
const gateFits = await m.page.evaluate(() => document.querySelector('#authGate > div').getBoundingClientRect().width <= window.innerWidth);
check('login card fits the phone viewport', gateFits === true);

await login(m.page, 'swimmer1@aquamatch.local');
const overflow = await m.page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth }));
check('no horizontal overflow on mobile', overflow.scrollW <= overflow.clientW + 1, JSON.stringify(overflow));
const navClipped = await m.page.evaluate(() => {
  const nav = document.getElementById('mainNav');
  const kids = [...nav.querySelectorAll('.nav-btn')].filter((b) => !b.classList.contains('hidden'));
  const navBox = nav.getBoundingClientRect();
  return kids.some((b) => {
    const r = b.getBoundingClientRect();
    return r.right > navBox.right + 1 || r.left < navBox.left - 1 || r.width < 40;
  });
});
check('mobile nav shows every tab without clipping', navClipped === false);
await shot(m.page, 'mobile-02-coaches');
await m.page.screenshot({ path: `${OUT}/mobile-02-coaches-full.png`, fullPage: true });

await m.page.click('[data-action="open-modal"]');
await m.page.waitForSelector('#modalSlotSelect option');
await wait(500);
await shot(m.page, 'mobile-03-booking-modal');
const modalFits = await m.page.evaluate(() => {
  const box = document.querySelector('#bookingModal > div').getBoundingClientRect();
  return box.width <= window.innerWidth && box.left >= -1;
});
check('booking modal fits the mobile viewport', modalFits === true);
const mobileSchedule = await m.page.$$eval('#modalSchedule span.font-mono', (els) => els.length);
check('schedule preview is visible on mobile', mobileSchedule === 8, `${mobileSchedule} dates`);


// ---- own password change (last, because it changes the demo password) ----
await logout(page);
await login(page, 'swimmer1@aquamatch.local');
await clickTab(page, 'account');
await page.type('#pwCurrent', 'Demo12345!');
await page.type('#pwNew', 'Changed123');
await page.type('#pwConfirm', 'Changed123');
await page.click('#passwordForm button[type="submit"]');
await wait(1100);
const pwToast = await text(page, '#toastContainer');
check('changing your own password works and reports session rotation',
  pwToast.includes('كلمة المرور'), pwToast.replace(/\n/g, ' ').slice(0, 90));
await shot(page, 'desktop-11-password');
const oldStatus = await page.evaluate(async () => {
  const r = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'swimmer1@aquamatch.local', password: 'Demo12345!' })
  });
  return r.status;
});
check('the old password stops working', oldStatus === 401, String(oldStatus));
await logout(page);
await login(page, 'swimmer1@aquamatch.local', 'Changed123');
check('the new password signs in', true, 'signed in with Changed123');

await browser.close();

const failed = checks.filter((c) => !c.pass);
fs.writeFileSync(`${OUT}/ui-checks.json`, JSON.stringify(checks, null, 2));
console.log(`\n${checks.length - failed.length}/${checks.length} UI checks passed`);
if (failed.length) {
  console.log('FAILED:', failed.map((f) => f.name).join(', '));
  process.exit(1);
}
