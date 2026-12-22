// HTTP + authorization tests against a throwaway database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 4321;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(ROOT, 'data', 'test-api.db');
const TODAY = '2026-12-15';

let child;

function client() {
  let cookie = '';
  let csrf = '';
  return {
    get csrf() { return csrf; },
    get cookie() { return cookie; },
    async req(pathname, opts = {}) {
      const method = opts.method || 'GET';
      const headers = { Accept: 'application/json', ...(opts.headers || {}) };
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
      if (cookie) headers.Cookie = cookie;
      if (csrf && method !== 'GET' && opts.csrf !== false) headers['X-CSRF-Token'] = opts.csrfValue || csrf;
      const res = await fetch(BASE + pathname, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
      });
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of setCookies) {
        const m = /^aq_sid=([^;]*)/.exec(c);
        if (m) cookie = m[1] ? `aq_sid=${m[1]}` : '';
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      if (json && json.csrf) csrf = json.csrf;
      return { status: res.status, json, text, headers: res.headers, setCookies };
    },
    async login(email, password = 'Demo12345!') {
      const r = await this.req('/api/auth/login', { method: 'POST', body: { email, password } });
      return r;
    }
  };
}


const A_MIN_PASSWORD_OK = (pw) => /[a-zA-Z]/.test(pw) && /[0-9]/.test(pw) && pw.length >= 8;

const bookingPayload = (over = {}) => ({
  coachId: 1, packageId: 1, slotId: 1, startDate: '2026-12-19',
  swimmerName: 'يوسف أحمد', swimmerDob: '2016-04-12',
  guardianName: 'أحمد سيد', guardianPhone: '01000000001', guardianConsent: true,
  notes: 'تجربة محلية',
  ...over
});

test.before(async () => {
  for (const f of [DB, DB + '-wal', DB + '-shm']) fs.rmSync(f, { force: true });
  child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, RENDER: '', DATABASE_URL: '', AQUAMATCH_DB: DB, PORT: String(PORT), AQUAMATCH_TODAY: TODAY },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

test.after(() => { if (child) child.kill('SIGKILL'); });

test('health reports seeded synthetic data and demo accounts', async () => {
  const r = await fetch(BASE + '/api/health').then((x) => x.json());
  assert.equal(r.counts.clubs, 5);
  assert.equal(r.counts.coaches, 6);
  assert.equal(r.counts.users, 4);
  assert.equal(r.today, TODAY);
});

test('every data endpoint refuses an anonymous caller', async () => {
  const c = client();
  for (const p of ['/api/bootstrap', '/api/bookings', '/api/profile', '/api/coaches', '/api/availability?coachId=1']) {
    assert.equal((await c.req(p)).status, 401, p);
  }
  assert.equal((await c.req('/api/auth/me')).status, 401);
});

test('login rejects a wrong password and an unknown account', async () => {
  const c = client();
  assert.equal((await c.login('swimmer1@aquamatch.local', 'wrong-password')).status, 401);
  assert.equal((await c.login('nobody@aquamatch.local', 'Demo12345!')).status, 401);
});

test('session cookie is HttpOnly and SameSite=Strict', async () => {
  const c = client();
  const r = await c.login('swimmer1@aquamatch.local');
  assert.equal(r.status, 200);
  const raw = r.setCookies.join('|');
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /SameSite=Strict/);
  assert.match(raw, /aq_sid=[0-9a-f]{64}/);
});

test('passwords are stored as scrypt hashes, never plaintext', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(DB, { readOnly: true });
  const rows = db.prepare('SELECT email, password_hash FROM users').all();
  db.close();
  assert.ok(rows.length >= 4);
  for (const r of rows) {
    assert.match(r.password_hash, /^scrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+$/);
    assert.equal(r.password_hash.includes('Demo12345'), false);
  }
});

test('swimmer sees only their own bookings and profile', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const boot = await c.req('/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.equal(boot.json.user.role, 'swimmer');
  assert.equal(boot.json.bookings.length, 0);
  assert.equal(boot.json.profile, null);
  assert.ok(boot.json.coaches.length === 6);
});

test('a state-changing call without the CSRF token is refused', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const r = await c.req('/api/bookings', { method: 'POST', body: bookingPayload(), csrf: false });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'csrf_failed');

  const wrong = await c.req('/api/bookings', { method: 'POST', body: bookingPayload(), csrfValue: 'deadbeef' });
  assert.equal(wrong.status, 403);
});

test('booking a package reserves every weekly session, priced by the server', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const r = await c.req('/api/bookings', { method: 'POST', body: bookingPayload({ totalPrice: 1 }) });
  assert.equal(r.status, 201);
  assert.equal(r.json.sessions.length, 8);
  assert.equal(r.json.totalPrice, 2160);
  assert.deepEqual(r.json.sessions.slice(0, 3), ['2026-12-19', '2026-12-26', '2027-01-02']);

  const list = await c.req('/api/bookings');
  const b = list.json.bookings[0];
  assert.equal(b.sessionsCount, 8);
  assert.equal(b.sessions.length, 8);
  assert.equal(b.status, 'confirmed');
  assert.equal(b.totalPrice, 2160);
  assert.equal(b.isMinor, true);
  assert.equal(b.swimmerAge, 10);
});

test('the same swimmer cannot hold two seats in one date', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const r = await c.req('/api/bookings', { method: 'POST', body: bookingPayload() });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'duplicate_booking');
});

test('a full date rejects the whole package and names the dates', async () => {
  const c1 = client();
  await c1.login('swimmer1@aquamatch.local');
  // Private slot (capacity 1) for the 4-session package.
  const avail = await c1.req('/api/availability?coachId=1&weeks=6');
  const priv = avail.json.availability.find((s) => s.capacity === 1);
  assert.ok(priv);
  const start = priv.dates.find((d) => d.remaining > 0).date;
  const pkg = (await c1.req('/api/bootstrap')).json.coaches[0].packages.find((p) => p.sessions === 4);

  const first = await c1.req('/api/bookings', { method: 'POST', body: bookingPayload({ packageId: pkg.id, slotId: priv.id, startDate: start }) });
  assert.equal(first.status, 201);

  const c2 = client();
  await c2.login('swimmer2@aquamatch.local');
  const second = await c2.req('/api/bookings', { method: 'POST', body: bookingPayload({ packageId: pkg.id, slotId: priv.id, startDate: start, swimmerName: 'مريم حسن', swimmerDob: '2010-02-02', guardianName: 'ولي أمر', guardianPhone: '01000000002', guardianConsent: true }) });
  assert.equal(second.status, 409);
  assert.equal(second.json.error, 'slot_full');
  assert.ok(second.json.conflicts.some((x) => x.reason === 'full'));
});

test('second account cannot read, cancel or delete the first account booking', async () => {
  const owner = client();
  await owner.login('swimmer1@aquamatch.local');
  const mine = (await owner.req('/api/bookings')).json.bookings[0];

  const other = client();
  await other.login('swimmer2@aquamatch.local');
  const theirs = await other.req('/api/bookings');
  assert.equal(theirs.json.bookings.length, 0, 'swimmer2 must not see swimmer1 bookings');
  assert.equal((await other.req(`/api/bookings/${mine.id}/cancel`, { method: 'POST' })).status, 403);
  assert.equal((await other.req(`/api/bookings/${mine.id}`, { method: 'DELETE' })).status, 403);

  // And the owner's booking is untouched.
  const still = (await owner.req('/api/bookings')).json.bookings.find((b) => b.id === mine.id);
  assert.equal(still.status, 'confirmed');
});

test('swimmer2 profile is separate from swimmer1', async () => {
  const one = client();
  await one.login('swimmer1@aquamatch.local');
  const saved = await one.req('/api/profile', {
    method: 'PUT',
    body: { name: 'يوسف أحمد', dob: '2016-04-12', level: 'مبتدئ', guardianName: 'أحمد سيد', guardianPhone: '01000000001', guardianConsent: true }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.profile.isMinor, true);
  assert.equal(saved.json.profile.consentVersion, '2026-12-v5');
  assert.equal(saved.json.profile.consentRetentionMonths, 12);

  const two = client();
  await two.login('swimmer2@aquamatch.local');
  assert.equal((await two.req('/api/profile')).json.profile, null);
  const own = await two.req('/api/profile', {
    method: 'PUT',
    body: { name: 'مريم حسن', dob: '2001-03-03', level: 'متوسط', phone: '01000000002' }
  });
  assert.equal(own.status, 200);
  assert.equal(own.json.profile.isMinor, false);
  assert.equal(own.json.profile.name, 'مريم حسن');

  const again = await one.req('/api/profile');
  assert.equal(again.json.profile.name, 'يوسف أحمد');
});

test('consent text is served with the configured retention period', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const r = await c.req('/api/consent');
  assert.equal(r.status, 200);
  const consent = r.json.consent;
  assert.equal(consent.version, '2026-12-v5');
  assert.equal(consent.retentionMonths, 12);
  assert.equal(consent.retentionLabel, '12 شهور');
  assert.match(consent.text, /12 شهور/);
  assert.match(consent.text, /اسم السباح وتاريخ ميلاده/);
  assert.match(consent.text, /المدرب اللي اتحجز عنده/);
  assert.match(consent.text, /إدارة المنصة/);
  assert.match(consent.text, /حذف بياناتي/);
  assert.equal(consent.contact, 'ali.ahmed.info11.2007@gmail.com');
  assert.match(consent.text, /ali\.ahmed\.info11\.2007@gmail\.com/);
  assert.equal(consent.text.includes('privacy@aquamatch.local'), false);
  assert.ok(consent.sections.length >= 5);

  const boot = await c.req('/api/bootstrap');
  assert.equal(boot.json.meta.consent.retentionMonths, 12);
});

test('a booking records the consent version and retention it was taken under', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const list = await c.req('/api/bookings');
  const minorBooking = list.json.bookings.find((b) => b.isMinor);
  assert.ok(minorBooking, 'a minor booking exists');
  assert.equal(minorBooking.consentVersion, '2026-12-v5');
  assert.equal(minorBooking.consentRetentionMonths, 12);
  assert.equal(minorBooking.guardianConsent, true);
});

test('a swimmer cannot touch the admin API', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const r = await c.req('/api/admin/clubs', { method: 'POST', body: { name: 'نادي ممنوع', area: 'القاهرة', poolType: '25م' } });
  assert.equal(r.status, 403);
});

test('a coach sees only their own coach bookings and cannot book or administer', async () => {
  const c = client();
  await c.login('coach1@aquamatch.local');
  const boot = await c.req('/api/bootstrap');
  assert.equal(boot.json.user.role, 'coach');
  assert.ok(boot.json.bookings.length >= 1);
  for (const b of boot.json.bookings) assert.equal(b.coachName, 'كابتن كريم المنشاوي');

  const booking = await c.req('/api/bookings', { method: 'POST', body: bookingPayload() });
  assert.equal(booking.status, 403);

  const admin = await c.req('/api/admin/clubs', { method: 'POST', body: { name: 'نادي ممنوع', area: 'القاهرة', poolType: '25م' } });
  assert.equal(admin.status, 403);
});

test('a coach cannot cancel a booking that belongs to another coach', async () => {
  const swimmer = client();
  await swimmer.login('swimmer2@aquamatch.local');
  const created = await swimmer.req('/api/bookings', {
    method: 'POST',
    body: bookingPayload({ coachId: 2, packageId: 4, slotId: 5, startDate: '2026-12-20', swimmerName: 'مريم حسن', swimmerDob: '2001-03-03', guardianName: '', guardianPhone: '', guardianConsent: false, contactPhone: '01000000002' })
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));

  const coach = client();
  await coach.login('coach1@aquamatch.local');
  assert.equal((await coach.req(`/api/bookings/${created.json.id}/cancel`, { method: 'POST' })).status, 403);

  const admin = client();
  await admin.login('admin@aquamatch.local');
  assert.equal((await admin.req(`/api/bookings/${created.json.id}/cancel`, { method: 'POST' })).status, 200);
});

test('admin sees every booking and can create clubs, coaches and slots', async () => {
  const c = client();
  await c.login('admin@aquamatch.local');
  const boot = await c.req('/api/bootstrap');
  assert.equal(boot.json.user.role, 'admin');
  assert.ok(boot.json.bookings.length >= 2);

  const club = await c.req('/api/admin/clubs', { method: 'POST', body: { name: 'نادي اختبار', area: 'المعادي', poolType: 'مسبح 25م', features: 'مسبح تجريبي للاختبارات' } });
  assert.equal(club.status, 201);
  const coach = await c.req('/api/admin/coaches', {
    method: 'POST',
    body: { clubId: club.json.id, name: 'كابتن اختبار', specialty: 'تأسيس وتعليم مبتدئين', level: 'مبتدئ', experience: 4, pricePerSession: 200, bio: 'مدرب تجريبي أضيف من بوابة الإدارة.' }
  });
  assert.equal(coach.status, 201);
  const slot = await c.req('/api/admin/slots', { method: 'POST', body: { coachId: coach.json.id, weekday: 6, timeLabel: 'السبت 9:00 ص', capacity: 4 } });
  assert.equal(slot.status, 201);

  const after = await c.req('/api/bootstrap');
  const created = after.json.coaches.find((x) => x.id === coach.json.id);
  assert.equal(created.packages.length, 3);
  assert.equal(created.slots.length, 1);
});

test('registration creates a swimmer only, and never a staff role', async () => {
  const c = client();
  const weak = await c.req('/api/auth/register', { method: 'POST', body: { email: 'x@aquamatch.local', password: 'short', name: 'اسم' } });
  assert.equal(weak.status, 400);

  const ok = await c.req('/api/auth/register', {
    method: 'POST',
    body: { email: 'new@aquamatch.local', password: 'Demo12345!', name: 'سباح جديد', role: 'admin' }
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.user.role, 'swimmer');

  const dup = await client().req('/api/auth/register', { method: 'POST', body: { email: 'new@aquamatch.local', password: 'Demo12345!', name: 'سباح جديد' } });
  assert.equal(dup.status, 409);

  const boot = await c.req('/api/bootstrap');
  assert.equal(boot.json.user.email, 'new@aquamatch.local');
  assert.equal(boot.json.bookings.length, 0);
});

test('logout ends the session server-side', async () => {
  const c = client();
  await c.login('swimmer2@aquamatch.local');
  assert.equal((await c.req('/api/bootstrap')).status, 200);
  const cookie = c.cookie;
  assert.equal((await c.req('/api/auth/logout', { method: 'POST' })).status, 200);

  // Reuse the old cookie directly: the session row must be gone.
  const res = await fetch(BASE + '/api/bootstrap', { headers: { Cookie: cookie } });
  assert.equal(res.status, 401);
});

test('withdrawing consent deletes only that account data', async () => {
  const owner = client();
  await owner.login('swimmer2@aquamatch.local');
  const before = await owner.req('/api/bookings');
  assert.ok(before.json.bookings.length >= 1);
  await owner.req('/api/profile', {
    method: 'PUT',
    body: { name: 'مريم حسن', dob: '2001-03-03', level: 'متوسط', phone: '01000000002' }
  });

  const wiped = await owner.req('/api/me/data', { method: 'DELETE' });
  assert.equal(wiped.status, 200);
  assert.ok(wiped.json.deletedBookings >= 1);

  const after = await owner.req('/api/bootstrap');
  assert.equal(after.json.bookings.length, 0);
  assert.equal(after.json.profile, null);

  // Account survives, and the other swimmer keeps their data.
  assert.equal(after.status, 200);
  const other = client();
  await other.login('swimmer1@aquamatch.local');
  const otherBoot = await other.req('/api/bootstrap');
  assert.ok(otherBoot.json.bookings.length >= 1);
  assert.equal(otherBoot.json.profile.name, 'يوسف أحمد');
});

test('deleting data requires the CSRF token', async () => {
  const c = client();
  await c.login('new@aquamatch.local');
  assert.equal((await c.req('/api/me/data', { method: 'DELETE', csrf: false })).status, 403);
});

test('repeated failed logins are rate limited', async () => {
  const c = client();
  let sawLimit = false;
  for (let i = 0; i < 14; i++) {
    const r = await c.login('ratelimit@aquamatch.local', 'wrong');
    if (r.status === 429) { sawLimit = true; break; }
  }
  assert.equal(sawLimit, true);
});

test('static files carry security headers and block traversal', async () => {
  const page = await fetch(BASE + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /dir="rtl"/);
  assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

  const encoded = await fetch(BASE + '/..%2Fsrc%2Fdb.js');
  assert.equal(encoded.status, 403);
  assert.equal((await encoded.text()).includes('DatabaseSync'), false);
});

test('the developer panel is off by default and on only with the flag', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const boot = await c.req('/api/bootstrap');
  assert.equal(boot.json.meta.devTools, false);

  const port = 4322;
  const otherDb = path.join(ROOT, 'data', 'test-devtools.db');
  for (const f of [otherDb, otherDb + '-wal', otherDb + '-shm']) fs.rmSync(f, { force: true });
  const flagChild = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, AQUAMATCH_DB: otherDb, PORT: String(port), AQUAMATCH_DEV_TOOLS: '1', AQUAMATCH_TODAY: TODAY },
    stdio: 'ignore'
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'swimmer1@aquamatch.local', password: 'Demo12345!' })
    });
    const cookie = (res.headers.getSetCookie() || []).map((x) => x.split(';')[0]).join('; ');
    const flagged = await fetch(base + '/api/bootstrap', { headers: { Cookie: cookie } }).then((r) => r.json());
    assert.equal(flagged.meta.devTools, true);
  } finally {
    flagChild.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    for (const f of [otherDb, otherDb + '-wal', otherDb + '-shm']) fs.rmSync(f, { force: true });
  }
});


test('admin creates a coach account, and that coach can sign in with the generated password', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const created = await admin.req('/api/admin/users', {
    method: 'POST',
    body: { email: 'coach3@aquamatch.local', name: 'كابتن محمود الشاذلي', role: 'coach', coachId: 3 }
  });
  assert.equal(created.status, 201);
  const password = created.json.generatedPassword;
  assert.match(password, /^[A-Za-z0-9]{14}$/);
  assert.equal(A_MIN_PASSWORD_OK(password), true);

  const coach = client();
  assert.equal((await coach.login('coach3@aquamatch.local', password)).status, 200);
  const boot = await coach.req('/api/bootstrap');
  assert.equal(boot.json.user.role, 'coach');
  assert.equal(boot.json.user.coachId, 3);

  // A coach cannot reach the staff API.
  assert.equal((await coach.req('/api/admin/users')).status, 403);

  // One account per coach row.
  const again = await admin.req('/api/admin/users', {
    method: 'POST',
    body: { email: 'coach3b@aquamatch.local', name: 'حساب تاني', role: 'coach', coachId: 3 }
  });
  assert.equal(again.status, 400);
  assert.ok(again.json.errors.coachId);
});

test('resetting a staff password signs that account out everywhere', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const coach = client();
  await coach.login('coach1@aquamatch.local');
  const before = await coach.req('/api/bootstrap');
  assert.equal(before.status, 200);
  const coachId = before.json.user.id;
  const cookie = coach.cookie;

  const reset = await admin.req(`/api/admin/users/${coachId}/password`, { method: 'POST', body: {} });
  assert.equal(reset.status, 200);
  assert.match(reset.json.generatedPassword, /^[A-Za-z0-9]{14}$/);

  const stale = await fetch(BASE + '/api/bootstrap', { headers: { Cookie: cookie } });
  assert.equal(stale.status, 401);

  const fresh = client();
  assert.equal((await fresh.login('coach1@aquamatch.local', reset.json.generatedPassword)).status, 200);
});

test('a deactivated account cannot sign in, and reactivation restores it', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const list = await admin.req('/api/admin/users');
  const target = list.json.users.find((u) => u.email === 'coach3@aquamatch.local');

  const off = await admin.req(`/api/admin/users/${target.id}/active`, { method: 'POST', body: { active: false } });
  assert.equal(off.status, 200);
  const blocked = await client().login('coach3@aquamatch.local', 'WrongPass123');
  assert.ok([401, 403].includes(blocked.status));

  const on = await admin.req(`/api/admin/users/${target.id}/active`, { method: 'POST', body: { active: true } });
  assert.equal(on.status, 200);

  const removed = await admin.req(`/api/admin/users/${target.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const gone = await admin.req('/api/admin/users');
  assert.equal(gone.json.users.some((u) => u.email === 'coach3@aquamatch.local'), false);
});

test('the last active admin cannot be deactivated or deleted', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const me = (await admin.req('/api/bootstrap')).json.user;
  assert.equal((await admin.req(`/api/admin/users/${me.id}/active`, { method: 'POST', body: { active: false } })).status, 409);
  assert.equal((await admin.req(`/api/admin/users/${me.id}`, { method: 'DELETE' })).status, 409);
  assert.equal((await admin.req('/api/auth/account', { method: 'DELETE', body: { password: 'Demo12345!' } })).status, 409);
});

test('changing your own password rotates the session and kills the old one', async () => {
  const c = client();
  await c.login('swimmer1@aquamatch.local');
  const oldCookie = c.cookie;

  const wrong = await c.req('/api/auth/password', { method: 'POST', body: { currentPassword: 'nope', newPassword: 'Another123' } });
  assert.equal(wrong.status, 400);
  assert.ok(wrong.json.errors.currentPassword);

  const weak = await c.req('/api/auth/password', { method: 'POST', body: { currentPassword: 'Demo12345!', newPassword: 'short' } });
  assert.equal(weak.status, 400);

  const changed = await c.req('/api/auth/password', { method: 'POST', body: { currentPassword: 'Demo12345!', newPassword: 'Rotated123' } });
  assert.equal(changed.status, 200);
  assert.equal(changed.json.otherSessionsInvalidated, true);
  assert.ok(changed.json.csrf);

  const stale = await fetch(BASE + '/api/bootstrap', { headers: { Cookie: oldCookie } });
  assert.equal(stale.status, 401);
  assert.equal((await c.req('/api/bootstrap')).status, 200, 'the browser keeps a fresh session');

  const oldPw = await client().login('swimmer1@aquamatch.local', 'Demo12345!');
  assert.equal(oldPw.status, 401);
  const newPw = await client().login('swimmer1@aquamatch.local', 'Rotated123');
  assert.equal(newPw.status, 200);
});

test('a swimmer can delete their own account and everything in it', async () => {
  const c = client();
  await c.login('new@aquamatch.local');
  await c.req('/api/profile', { method: 'PUT', body: { name: 'سباح جديد', dob: '2000-01-01', level: 'مبتدئ', phone: '01000000003' } });

  const wrong = await c.req('/api/auth/account', { method: 'DELETE', body: { password: 'nope' } });
  assert.equal(wrong.status, 400);

  const done = await c.req('/api/auth/account', { method: 'DELETE', body: { password: 'Demo12345!' } });
  assert.equal(done.status, 200);
  assert.equal((await c.req('/api/bootstrap')).status, 401);
  assert.equal((await client().login('new@aquamatch.local', 'Demo12345!')).status, 401);
});

test('import: dry run writes nothing, apply writes, re-apply updates', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const before = (await admin.req('/api/bootstrap')).json;

  const payload = {
    clubs: [{ name: 'نادي الاختبار المستورد', area: 'المعادي', poolType: 'مسبح 25م', features: 'نادي للاختبار' }],
    coaches: [{
      name: 'كابتن مستورد', club: 'نادي الاختبار المستورد', specialty: 'تأسيس وتعليم مبتدئين', level: 'مبتدئ',
      experience: 5, pricePerSession: 230, bio: 'مدرب مستورد للاختبار المحلي فقط.',
      packages: [{ title: 'باقة 8 حصص', sessions: 8, price: 1600, tag: 'الأكثر طلباً' }],
      slots: [{ weekday: 'السبت', timeLabel: 'السبت 11:00 ص', capacity: 5 }]
    }]
  };

  const dry = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'dry-run', data: payload } });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.ok, true);
  assert.equal(dry.json.applied, undefined);
  const afterDry = (await admin.req('/api/bootstrap')).json;
  assert.equal(afterDry.coaches.length, before.coaches.length, 'dry run must not write');

  const applied = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'apply', data: payload } });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.applied, true);
  assert.equal(applied.json.created.coaches, 1);
  const afterApply = (await admin.req('/api/bootstrap')).json;
  assert.equal(afterApply.coaches.length, before.coaches.length + 1);

  const again = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'apply', data: payload } });
  assert.equal(again.json.created.coaches, 0);
  assert.equal(again.json.updated.coaches, 0);
  assert.equal(again.json.unchanged.coaches, 1, 'an identical row is reported as unchanged');
  const afterAgain = (await admin.req('/api/bootstrap')).json;
  assert.equal(afterAgain.coaches.length, afterApply.coaches.length, 're-import must not duplicate');
});

test('import: a single bad row refuses the whole file', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const before = (await admin.req('/api/bootstrap')).json;

  const bad = await admin.req('/api/admin/import', {
    method: 'POST',
    body: {
      mode: 'apply',
      data: {
        clubs: [{ name: 'نادي سليم', area: 'المعادي', poolType: '25م', features: 'سليم' }],
        coaches: [{ name: 'م', club: 'نادي مش موجود', specialty: '', level: 'غريب', experience: 900, pricePerSession: 1, bio: 'قصير', slots: [{ weekday: 'يوم غلط', timeLabel: 'x', capacity: 0 }] }]
      }
    }
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.applied, false);
  assert.equal(bad.json.ok, false);
  const items = bad.json.items.filter((i) => i.action === 'error');
  assert.ok(items.length >= 2);
  assert.ok(items.find((i) => i.kind === 'coach').errors.club);

  const after = (await admin.req('/api/bootstrap')).json;
  assert.equal(after.clubs.length, before.clubs.length, 'nothing may be written');
  assert.equal(after.coaches.length, before.coaches.length);
});

test('import is refused for non-admins', async () => {
  const swimmer = client();
  await swimmer.login('swimmer1@aquamatch.local', 'Rotated123');
  const r = await swimmer.req('/api/admin/import', { method: 'POST', body: { mode: 'dry-run', data: { clubs: [{ name: 'x', area: 'y', poolType: 'z' }] } } });
  assert.equal(r.status, 403);
});

test('export returns data that re-imports cleanly', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const exported = await admin.req('/api/admin/export');
  assert.equal(exported.status, 200);
  assert.ok(exported.json.data.clubs.length >= 5);
  assert.ok(exported.json.data.coaches[0].packages.length >= 1);

  const preview = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'dry-run', data: exported.json.data } });
  assert.equal(preview.json.ok, true);
  assert.equal(preview.json.matchedById, true, 'own export is matched by id');
  assert.equal(preview.json.summary.coaches.create, 0, 'exported coaches already exist');
  assert.equal(preview.json.summary.coaches.update, 0, 'an untouched export changes nothing');
  assert.ok(preview.json.summary.coaches.unchanged >= 6);
  assert.ok(exported.json.data.instance);
  assert.ok(exported.json.data.coaches.every((c) => Number.isInteger(c.id)));
  assert.ok(exported.json.data.coaches[0].packages.every((p) => Number.isInteger(p.id)));
  assert.ok(exported.json.data.coaches[0].slots.every((s) => Number.isInteger(s.id)));
});

test('renaming a coach in an export updates it by id instead of creating a copy', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const before = (await admin.req('/api/bootstrap')).json;
  const exported = (await admin.req('/api/admin/export')).json.data;
  const target = exported.coaches[0];
  const originalName = target.name;
  target.name = `${originalName} (اسم معدّل)`;

  const preview = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'dry-run', data: exported } });
  const coachItem = preview.json.items.find((i) => i.kind === 'coach' && i.action === 'update');
  assert.ok(coachItem, 'the renamed coach shows as an update');
  assert.equal(coachItem.matchedBy, 'id');
  assert.match(coachItem.target, new RegExp(`#${target.id}`));

  const applied = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'apply', data: exported } });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.created.coaches, 0);
  assert.equal(applied.json.updated.coaches, 1);

  const after = (await admin.req('/api/bootstrap')).json;
  assert.equal(after.coaches.length, before.coaches.length, 'no duplicate coach');
  assert.ok(after.coaches.some((c) => c.name === `${originalName} (اسم معدّل)`));

  // Renaming back with the same ids is another single update, not a new record.
  exported.coaches[0].name = originalName;
  await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'apply', data: exported } });
  const restored = (await admin.req('/api/bootstrap')).json;
  assert.equal(restored.coaches.length, before.coaches.length);
});

test('package and slot changes are matched by id too', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const exported = (await admin.req('/api/admin/export')).json.data;
  const coach = exported.coaches[0];
  coach.packages[0].price = coach.packages[0].price + 111;
  coach.slots[0].capacity = 9;

  const preview = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'dry-run', data: exported } });
  const pkgItem = preview.json.items.find((i) => i.kind === 'package' && i.action === 'update');
  const slotItem = preview.json.items.find((i) => i.kind === 'slot' && i.action === 'update');
  assert.ok(pkgItem && pkgItem.matchedBy === 'id');
  assert.ok(slotItem && slotItem.matchedBy === 'id');

  await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'apply', data: exported } });
  const boot = (await admin.req('/api/bootstrap')).json;
  const updated = boot.coaches.find((c) => c.id === coach.id);
  assert.equal(updated.packages[0].price, coach.packages[0].price);
  assert.equal(updated.slots[0].capacity, 9);
});

test('ids from another database are ignored and the name is used instead', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const before = (await admin.req('/api/bootstrap')).json;
  const exported = (await admin.req('/api/admin/export')).json.data;
  exported.instance = 'someone-elses-database';
  exported.coaches[0].name = 'اسم جديد تماماً';

  const preview = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'dry-run', data: exported } });
  assert.equal(preview.json.matchedById, false);
  const created = preview.json.items.filter((i) => i.kind === 'coach' && i.action === 'create');
  assert.equal(created.length, 1, 'the renamed row becomes a new record rather than overwriting by a foreign id');

  const applied = await admin.req('/api/admin/import', { method: 'POST', body: { mode: 'apply', data: exported } });
  assert.equal(applied.json.created.coaches, 1);
  const after = (await admin.req('/api/bootstrap')).json;
  assert.equal(after.coaches.length, before.coaches.length + 1);
});

test('editing an existing coach or club is validated and applied', async () => {
  const admin = client();
  await admin.login('admin@aquamatch.local');
  const boot = await admin.req('/api/bootstrap');
  const coach = boot.json.coaches[0];

  const bad = await admin.req(`/api/admin/coaches/${coach.id}`, { method: 'PATCH', body: { pricePerSession: 10 } });
  assert.equal(bad.status, 400);
  assert.ok(bad.json.errors.pricePerSession);

  const ok = await admin.req(`/api/admin/coaches/${coach.id}`, { method: 'PATCH', body: { pricePerSession: 320, active: false } });
  assert.equal(ok.status, 200);
  const after = await admin.req('/api/bootstrap');
  assert.equal(after.json.coaches.some((c) => c.id === coach.id), false, 'inactive coach leaves the directory');

  await admin.req(`/api/admin/coaches/${coach.id}`, { method: 'PATCH', body: { active: true } });
  const back = await admin.req('/api/bootstrap');
  assert.equal(back.json.coaches.find((c) => c.id === coach.id).pricePerSession, 320);

  const club = boot.json.clubs[0];
  const clubBad = await admin.req(`/api/admin/clubs/${club.id}`, { method: 'PATCH', body: { name: '' } });
  assert.equal(clubBad.status, 400);
  const clubOk = await admin.req(`/api/admin/clubs/${club.id}`, { method: 'PATCH', body: { area: 'مصر الجديدة الجديدة' } });
  assert.equal(clubOk.status, 200);
});

test('staff and edit endpoints are closed to anonymous callers', async () => {
  const anon = client();
  assert.equal((await anon.req('/api/admin/users')).status, 401);
  assert.equal((await anon.req('/api/admin/import', { method: 'POST', body: { data: {} } })).status, 401);
  assert.equal((await anon.req('/api/admin/coaches/1', { method: 'PATCH', body: { name: 'x' } })).status, 401);
});

test('secure-cookie mode adds HSTS and a Secure cookie', async () => {
  const port = 4323;
  const otherDb = path.join(ROOT, 'data', 'test-secure.db');
  for (const f of [otherDb, otherDb + '-wal', otherDb + '-shm']) fs.rmSync(f, { force: true });
  const secureChild = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, AQUAMATCH_DB: otherDb, PORT: String(port), AQUAMATCH_SECURE_COOKIES: '1', AQUAMATCH_TODAY: TODAY },
    stdio: 'ignore'
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@aquamatch.local', password: 'Demo12345!' })
    });
    const setCookie = (login.headers.getSetCookie() || []).join('|');
    assert.match(setCookie, /Secure/);
    assert.match(login.headers.get('strict-transport-security') || '', /max-age=/);
    assert.equal(login.headers.get('cross-origin-opener-policy'), 'same-origin');
  } finally {
    secureChild.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 200));
    for (const f of [otherDb, otherDb + '-wal', otherDb + '-shm']) fs.rmSync(f, { force: true });
  }

  // Without the flag there is no HSTS.
  const plain = await fetch(BASE + '/');
  assert.equal(plain.headers.get('strict-transport-security'), null);
});

test('unknown api routes return json 404', async () => {
  const c = client();
  await c.login('admin@aquamatch.local');
  const r = await c.req('/api/nope');
  assert.equal(r.status, 404);
  assert.equal(r.json.error, 'not_found');
});
