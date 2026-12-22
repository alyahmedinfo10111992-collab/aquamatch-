import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { filterContacts, REMOVED } from '../src/contact-filter.js';
import { openDb } from '../src/db.js';

const dir = mkdtempSync(join(tmpdir(), 'aqu match test '));
const TODAY = '2026-12-16';
delete process.env.RENDER;
delete process.env.DATABASE_URL;
process.env.AQUAMATCH_DB = join(dir, 'integration.db');
process.env.AQUAMATCH_TODAY = TODAY;
const { server, db } = (await import('../src/server.js')).default;
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
test.after(async () => {
  await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function client() {
  let cookie = '';
  let csrf = '';
  return async (path, method = 'GET', body, includeCsrf = true) => {
    const response = await fetch(base + path, { method, headers: {
      Cookie: cookie, ...(includeCsrf ? { 'X-CSRF-Token': csrf } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie;
    csrf = result.csrf || csrf;
    return { ...result, status: response.status };
  };
}

async function logIn(email, password = 'Demo12345!') {
  const request = client();
  assert.equal((await request('/api/auth/login', 'POST', { email, password })).status, 200);
  return request;
}

const payload = {
  coachId: 1, packageId: 1, slotId: 1, startDate: '2026-12-19',
  swimmerName: 'سباح تجريبي', swimmerDob: '2016-07-21', guardianName: 'ولي أمر تجريبي',
  guardianPhone: '01000000001', guardianConsent: true, notes: 'أول حصة. الرقم 010 0000 0002'
};

const guardianEmail = 'guardian-demo@example.invalid';

test('contact filter covers normal forms and preserves practice logistics', () => {
  const samples = [
    '01000000001', '(010) 0000-0001', '+20 (10) 0000 0001', '٠١٠٠٠٠٠٠٠٠١', '۰۱۰۰۰۰۰۰۰۰۱', '０１００００００００１',
    '010\u200b0000\u200f0001', 'coach@example.invalid', 'mailto:coach@example.invalid', 'coach @ example . invalid',
    '@swim_coach', '＠swim_coach', 'Instagram: swim_coach', 'واتساب: swim_coach',
    'https://example.invalid/swim', 'https://example.invalid/@swim_coach', 'www.example.invalid/path', 'wa.me/01000000001', '127.0.0.1/swim',
  ];
  for (const sample of samples) assert.equal(filterContacts(sample), REMOVED, sample);
  assert.equal(filterContacts('الحصة يوم 19-12-2026 الساعة 10:30. هنتقابل عند البوابة.'), 'الحصة يوم 19-12-2026 الساعة 10:30. هنتقابل عند البوابة.');
});

test('v4 database is migrated without losing its records', () => {
  const file = join(dir, 'old.db');
  const first = openDb(file);
  first.exec("DROP TABLE booking_messages; DROP TABLE booking_guardians; PRAGMA user_version = 4; INSERT INTO meta VALUES ('preserve_me', 'old_value');");
  first.close();
  const migrated = openDb(file);
  assert.equal(migrated.prepare("SELECT value FROM meta WHERE key = 'preserve_me'").get().value, 'old_value');
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 6);
  assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM booking_messages').get().n, 0);
  assert.equal(migrated.prepare('SELECT COUNT(*) AS n FROM booking_guardians').get().n, 0);
  migrated.close();
});

test('booking contact projections, persisted message masking, and participant access', async () => {
  const owner = await logIn('swimmer1@aquamatch.local');
  const other = await logIn('swimmer2@aquamatch.local');
  const coach = await logIn('coach1@aquamatch.local');
  const admin = await logIn('admin@aquamatch.local');
  const guardian = client();
  assert.equal((await guardian('/api/auth/register', 'POST', { name: 'ولي أمر تجريبي', email: guardianEmail, password: 'Guardian12345!' })).status, 201);
  const booked = await owner('/api/bookings', 'POST', payload);
  assert.equal(booked.status, 201);
  const { id } = booked;
  const route = `/api/bookings/${id}/messages`;
  const linkRoute = `/api/admin/bookings/${id}/guardian`;

  const bio = 'مدرب تجريبي. للتواصل +20 10 0000 0003 أو coach@example.invalid';
  assert.equal((await admin('/api/admin/coaches/1', 'PATCH', { bio })).status, 200);
  for (const view of [await coach('/api/bookings'), await coach('/api/bootstrap')]) {
    const booking = view.bookings.find((b) => b.id === id);
    for (const key of ['guardianPhone', 'contactPhone', 'guardianName', 'accountName', 'swimmerDob']) assert.equal(Object.hasOwn(booking, key), false, key);
    assert.match(booking.notes, /أول حصة/);
    assert.ok(booking.notes.includes(REMOVED));
    assert.doesNotMatch(JSON.stringify(booking), /01000000001|010 0000 0002/);
  }
  for (const viewer of [owner, coach, other]) {
    for (const endpoint of ['/api/coaches', '/api/bootstrap']) {
      const card = (await viewer(endpoint)).coaches.find((c) => c.id === 1);
      assert.match(card.bio, /مدرب تجريبي/);
      assert.ok(card.bio.includes(REMOVED));
      assert.doesNotMatch(card.bio, /20 10 0000 0003|coach@example\.invalid/);
    }
  }
  assert.equal((await owner('/api/bookings')).bookings.find((b) => b.id === id).guardianPhone, payload.guardianPhone);
  assert.match((await owner('/api/consent')).consent.text, /رقم ولي الأمر مش بيظهر للمدرب/);

  const noAccount = client();
  assert.equal((await noAccount(route)).status, 401);
  for (const viewer of [guardian, other]) {
    const hidden = await viewer(route);
    assert.equal(hidden.status, 404);
    assert.deepEqual(hidden, await viewer('/api/bookings/999999/messages'));
    assert.equal((await viewer(route, 'POST', { text: 'رسالة غير مسموحة' })).status, 404);
  }
  assert.equal((await owner(linkRoute, 'PUT', { email: guardianEmail, verified: true })).status, 403);
  assert.equal((await admin(linkRoute, 'PUT', { email: guardianEmail })).status, 400);
  assert.equal((await admin(linkRoute, 'PUT', { email: guardianEmail, verified: true })).status, 200);
  assert.equal((await guardian('/api/bootstrap')).guardianThreads[0].id, id);
  assert.equal((await guardian('/api/bookings')).bookings.length, 0);
  assert.equal((await guardian(`/api/bookings/${id}/cancel`, 'POST')).status, 403);
  assert.equal((await owner(route, 'POST', { text: 'مرفوض' }, false)).status, 403);
  assert.equal((await owner(route, 'POST', { text: '   ' })).status, 400);
  assert.equal((await owner(route, 'POST', { text: 'a'.repeat(1201) })).status, 400);

  const contactString = 'هنتقابل عند البوابة. رقمي ٠١٠ ٠٠٠٠ ٠٠٠٦، وإيميلي demo@example.invalid وموقعي https://example.invalid/swim ويوزري @swim_test';
  const posted = await owner(route, 'POST', { text: contactString, senderRole: 'admin' });
  assert.equal(posted.status, 201);
  assert.equal(posted.filtered, true);
  assert.equal(posted.message.senderRole, 'swimmer');
  assert.equal(posted.message.body.split(REMOVED).length - 1, 4);
  assert.doesNotMatch(posted.message.body, /٠١٠|010|example\.invalid|swim_test/);
  assert.equal(db.prepare('SELECT body FROM booking_messages WHERE booking_id = ?').get(id).body, posted.message.body);
  assert.equal((await coach(route, 'POST', { text: 'تمام، عند البوابة الرئيسية.' })).status, 201);
  assert.equal((await guardian(route, 'POST', { text: 'هكون موجود مع السباح.' })).status, 201);
  assert.equal((await admin(route, 'POST', { text: 'مرفوض' })).status, 403);

  for (const [viewer, role] of [[admin, 'admin'], [guardian, 'guardian'], [owner, 'swimmer'], [coach, 'coach']]) {
    const thread = await viewer(route);
    assert.equal(thread.status, 200);
    assert.equal(thread.viewerRole, role);
    assert.deepEqual(thread.messages.map((m) => m.senderRole), ['swimmer', 'coach', 'guardian']);
    assert.equal(thread.messages[0].body, posted.message.body);
    assert.equal(Object.hasOwn(thread, 'guardianEmail'), role === 'admin');
    if (role !== 'admin') assert.doesNotMatch(JSON.stringify(thread), /guardian-demo|01000000001/);
  }

  assert.equal((await other(route)).status, 404);
  assert.equal((await admin(linkRoute, 'DELETE')).status, 200);
  assert.equal((await guardian(route)).status, 404);
  assert.equal((await guardian('/api/bootstrap')).guardianThreads.length, 0);
  assert.equal((await coach(`/api/bookings/${id}/cancel`, 'POST')).status, 200);
  assert.equal((await coach(route, 'POST', { text: 'مرفوض' })).status, 409);
  assert.equal((await coach(`/api/bookings/${id}`, 'DELETE')).status, 403);
  assert.equal((await admin(route)).messages.length, 3);
  assert.equal((await owner('/api/me/data', 'DELETE')).status, 200);
  assert.equal((await admin(route)).status, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM booking_messages WHERE booking_id = ?').get(id).n, 0);
});

test('old minor booking cannot start messages until the booking owner accepts the new wording', async () => {
  const owner = await logIn('swimmer1@aquamatch.local');
  const coach = await logIn('coach1@aquamatch.local');
  const booking = await owner('/api/bookings', 'POST', payload);
  assert.equal(booking.status, 201);
  db.prepare('UPDATE bookings SET consent_version = ? WHERE id = ?').run('2026-12-v3', booking.id);
  const messages = `/api/bookings/${booking.id}/messages`;
  const consent = `/api/bookings/${booking.id}/message-consent`;
  assert.equal((await coach(messages, 'POST', { text: 'مرحباً' })).status, 409);
  assert.equal((await owner(messages)).canConsent, true);
  assert.equal((await coach(consent, 'POST', { version: '2026-12-v5', checked: true })).status, 404);
  assert.equal((await owner(consent, 'POST', { version: '2026-12-v3', checked: true })).status, 400);
  assert.equal((await owner(consent, 'POST', { version: '2026-12-v5', checked: true })).status, 200);
  assert.equal((await coach(messages, 'POST', { text: 'مرحباً' })).status, 201);
});

test('notification inbox is scoped to participants, can be read without push, and revokes guardian access', async () => {
  const owner = await logIn('swimmer1@aquamatch.local');
  const coach = await logIn('coach1@aquamatch.local');
  const admin = await logIn('admin@aquamatch.local');
  const guardian = await logIn(guardianEmail, 'Guardian12345!');
  const other = await logIn('swimmer2@aquamatch.local');
  const notice = '/api/notifications';
  assert.equal((await client()(notice)).status, 401);
  const booked = await owner('/api/bookings', 'POST', { ...payload, startDate: '2026-12-26', swimmerName: 'سباح تجريبي جديد' });
  assert.equal(booked.status, 201);
  const own = await owner(notice);
  assert.deepEqual(own.push, { publicKey: null, active: false });
  const bookedNotice = own.items.find((entry) => entry.bookingId === booked.id);
  assert.equal(bookedNotice.kind, 'booking');
  assert.ok((await coach(notice)).items.some((entry) => entry.bookingId === booked.id && entry.kind === 'booking'));
  assert.ok(!(await admin(notice)).items.some((entry) => entry.bookingId === booked.id));
  assert.ok(!(await other(notice)).items.some((entry) => entry.bookingId === booked.id));
  await other(`${notice}/read`, 'POST', { id: bookedNotice.id });
  assert.equal((await owner(notice)).items.find((entry) => entry.id === bookedNotice.id).readAt, null);
  assert.equal((await owner(`${notice}/read`, 'POST', { id: bookedNotice.id }, false)).status, 403);
  await owner(`${notice}/read`, 'POST', { id: bookedNotice.id });
  assert.ok((await owner(notice)).items.find((entry) => entry.id === bookedNotice.id).readAt);
  assert.equal((await owner(`${notice}/subscription`, 'PUT', {})).status, 503);
  const link = `/api/admin/bookings/${booked.id}/guardian`;
  assert.equal((await admin(link, 'PUT', { email: guardianEmail, verified: true })).status, 200);
  assert.ok((await guardian(notice)).items.some((entry) => entry.bookingId === booked.id && entry.kind === 'booking'));
  const thread = `/api/bookings/${booked.id}/messages`;
  assert.equal((await coach(thread, 'POST', { text: 'رسالة تجريبية من المدرب' })).status, 201);
  for (const viewer of [owner, guardian]) {
    const rows = (await viewer(notice)).items.filter((entry) => entry.bookingId === booked.id);
    assert.deepEqual(rows.map((entry) => entry.kind), ['message', 'booking']);
    assert.doesNotMatch(JSON.stringify(rows), /رسالة تجريبية|01000000001/);
  }
  assert.equal((await guardian(thread, 'POST', { text: 'رد تجريبي من ولي الأمر' })).status, 201);
  assert.ok((await coach(notice)).items.some((entry) => entry.bookingId === booked.id && entry.kind === 'message'));
  assert.equal((await admin(link, 'DELETE')).status, 200);
  assert.ok(!(await guardian(notice)).items.some((entry) => entry.bookingId === booked.id));
  assert.equal((await owner('/api/me/data', 'DELETE')).status, 200);
  assert.ok(!(await coach(notice)).items.some((entry) => entry.bookingId === booked.id));
});
