// One-off capture of the account/profile tab after a real save.
import puppeteer from 'puppeteer-core';
const BASE = process.env.BASE || 'http://127.0.0.1:4180';
const OUT = process.env.OUT || '/downloads/aquamatch/evidence';
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 1000 });
await page.goto(BASE + '/', { waitUntil: 'networkidle0' });
await page.waitForSelector('#authGate:not(.hidden)');
await page.type('#authEmail', 'swimmer1@aquamatch.local');
await page.type('#authPassword', 'Demo12345!');
await page.click('#authSubmit');
await page.waitForFunction(() => document.getElementById('authGate').classList.contains('hidden'));
await page.evaluate(() => document.querySelector('.nav-btn[data-tab="account"]').click());
await new Promise((r) => setTimeout(r, 300));
await page.evaluate(() => {
  document.getElementById('profName').value = 'يوسف أحمد';
  const dob = document.getElementById('profDob');
  dob.value = '2016-04-12';
  dob.dispatchEvent(new Event('change', { bubbles: true }));
});
await new Promise((r) => setTimeout(r, 250));
await page.evaluate(() => {
  document.getElementById('guardianName').value = 'أحمد سيد';
  document.getElementById('guardianPhone').value = '01000000001';
  document.getElementById('guardianConsentCheck').checked = true;
});
await page.click('#profileForm button[type="submit"]');
await new Promise((r) => setTimeout(r, 900));
const badge = await page.$eval('#accountVerifiedBadge', (el) => el.textContent.trim());
console.log('badge:', badge);
await page.screenshot({ path: `${OUT}/desktop-08-account.png` });
await browser.close();
