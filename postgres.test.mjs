// Use a disposable PostgreSQL database that allows CREATE SCHEMA, never a real
// customer database. No external connection is made when the variable is unset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import pg from 'pg';
import storageApi from '../src/storage.js';
const { Client } = pg;
const { createStorage, initialize } = storageApi;
const url = process.env.AQUAMATCH_TEST_POSTGRES_URL;

function appUrl(source, schema) {
  const out = new URL(source);
  out.searchParams.set('options', `-c search_path=${schema}`);
  return out.href;
}

function client(base) {
  let sid, csrf;
  return async (path, method = 'GET', body) => {
    const res = await fetch(base + path, { method, headers: {
      ...(sid ? { Cookie: sid, 'X-CSRF-Token': csrf } : {}), ...(body ? { 'Content-Type': 'application/json' } : {})
    }, body: body ? JSON.stringify(body) : undefined });
    const out = await res.json();
    sid = res.headers.get('set-cookie')?.split(';')[0] || sid;
    csrf = out.csrf || csrf;
    return { status: res.status, out };
  };
}
const assertStatus = (r, status) => { assert.equal(r.status, status, JSON.stringify(r.out)); return r.out; };
const logIn = async (viewer, email, password) => assertStatus(await viewer('/api/auth/login', 'POST', { email, password }), 200);
const register = async (viewer, email, name) => assertStatus(await viewer('/api/auth/register', 'POST', { email, name, password: 'SyntheticUser123!' }), 201);

test('real PostgreSQL exercises the same app, durable data, and seat concurrency', { skip: !url }, async () => {
  const adminDb = new Client({ connectionString: url });
  const schema = `aq_test_${randomUUID().replaceAll('-', '')}`;
  const demoSchema = `${schema}_demo`;
  await adminDb.connect();
  const root = mkdtempSync(join(tmpdir(), 'aq-pg-no-storage-'));
  const unexpectedDir = join(root, 'must-not-be-created');
  let service;
  let restarted;
  try {
    await adminDb.query(`CREATE SCHEMA "${schema}"; CREATE SCHEMA "${demoSchema}"`);
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = appUrl(url, schema);
    process.env.AQUAMATCH_DATA_DIR = unexpectedDir;
    process.env.AQUAMATCH_TODAY = '2026-12-16';
    process.env.AQUAMATCH_BOOTSTRAP_ADMIN_EMAIL = 'owner-test@example.invalid';
    process.env.AQUAMATCH_BOOTSTRAP_ADMIN_PASSWORD = 'SyntheticAdmin123!';
    delete process.env.AQUAMATCH_SEED_DEMO;
    service = (await import('../src/server.js')).default;
    await service.ready;
    const db = service.storage;
    assert.equal(db.kind, 'postgres');
    assert.equal(existsSync(unexpectedDir), false);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM clubs').get()).n, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM users').get()).n, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM users WHERE email LIKE '%@aquamatch.local'").get()).n, 0);
    service.server.listen(0, '127.0.0.1');
    await once(service.server, 'listening');
    const base = `http://127.0.0.1:${service.server.address().port}`;
    const [owner, other, admin, coach, guardian] = Array.from({ length: 5 }, () => client(base));
    assert.deepEqual(assertStatus(await owner('/api/health'), 200), { ok: true, demoAccounts: false });
    await logIn(admin, 'owner-test@example.invalid', 'SyntheticAdmin123!');
    assert.equal(Object.hasOwn(assertStatus(await admin('/api/bootstrap'), 200).meta, 'demoPassword'), false);
    await register(owner, 'swimmer-test@example.invalid', 'حساب الحجز');
    await register(other, 'other-test@example.invalid', 'حساب تاني');
    await register(guardian, 'guardian-test@example.invalid', 'ولي أمر تجريبي');
    const club = assertStatus(await admin('/api/admin/clubs', 'POST', { name: 'نادي تجريبي', area: 'القاهرة', poolType: 'مسبح 25 متر' }), 201);
    const coachData = { name: 'مدرب تجريبي', clubId: club.id, specialty: 'سباحة', level: 'مبتدئ', bio: 'نبذة تجريبية رقم 01000000002', experience: 9, pricePerSession: 200 };
    const coachId = assertStatus(await admin('/api/admin/coaches', 'POST', coachData), 201).id;
    const slotId = assertStatus(await admin('/api/admin/slots', 'POST', { coachId, weekday: 6, timeLabel: 'السبت 6 م', capacity: 1 }), 201).id;
    assertStatus(await admin('/api/admin/users', 'POST', { email: 'coach-test@example.invalid', name: 'مدرب تجريبي', role: 'coach', coachId,
      password: 'SyntheticCoach123!' }), 201);
    await logIn(coach, 'coach-test@example.invalid', 'SyntheticCoach123!');
    const data = assertStatus(await owner('/api/coaches'), 200).coaches[0];
    assert.equal(data.clubId, club.id);
    assert.equal(typeof data.minPrice, 'number');
    assert.match(data.bio, /تم إخفاء/);
    assert.doesNotMatch(data.bio, /01000000002/);
    assert.equal(assertStatus(await owner(`/api/availability?coachId=${coachId}`), 200).availability[0].dates[0].remaining, 1);
    const seedBooking = { coachId, packageId: data.packages[0].id, slotId, startDate: '2026-12-19', swimmerName: 'سباح تجريبي', swimmerDob: '2016-04-12',
      guardianName: 'ولي أمر تجريبي', guardianPhone: '01000000001', guardianConsent: true, notes: 'أهلًا 01000000003' };
    const first = owner('/api/bookings', 'POST', seedBooking);
    const second = other('/api/bookings', 'POST', { ...seedBooking, swimmerName: 'سباح تاني' });
    const together = await Promise.all([first, second]);
    assert.deepEqual(together.map((r) => r.status).sort(), [201, 409]);
    const successViewer = together[0].status === 201 ? owner : other;
    const unrelated = successViewer === owner ? other : owner;
    const b = together.find((r) => r.status === 201).out;
    assert.equal(b.sessions.length, 8);
    const coachView = assertStatus(await coach('/api/bookings'), 200).bookings[0];
    assert.equal(coachView.sessions.length, 8);
    assert.equal(Object.hasOwn(coachView, 'guardianPhone'), false);
    assert.match(coachView.notes, /تم إخفاء/);
    const link = `/api/admin/bookings/${b.id}/guardian`;
    assertStatus(await admin(link, 'PUT', { email: 'guardian-test@example.invalid', verified: true }), 200);
    const messageRoute = `/api/bookings/${b.id}/messages`;
    const message = assertStatus(await coach(messageRoute, 'POST', { text: 'موعدنا عند البوابة 01000000004' }), 201);
    assert.match(message.message.body, /تم إخفاء/);
    assert.equal((await db.prepare('SELECT body FROM booking_messages WHERE booking_id = ?').get(b.id)).body, message.message.body);
    assertStatus(await unrelated(messageRoute), 404);
    assert.equal(assertStatus(await guardian(messageRoute), 200).messages.length, 1);
    assert.equal(assertStatus(await admin(messageRoute), 200).viewerRole, 'admin');
    assert.deepEqual(assertStatus(await guardian('/api/notifications'), 200).items.map((n) => n.kind), ['message', 'booking']);
    assert.equal(assertStatus(await successViewer('/api/notifications'), 200).unread, 2);
    assertStatus(await successViewer('/api/notifications/read', 'POST', { all: true }), 200);
    assert.equal(assertStatus(await successViewer('/api/notifications'), 200).unread, 0);
    assertStatus(await successViewer('/api/profile', 'PUT', { name: 'ملف تجريبي', dob: '2000-04-12', level: 'مبتدئ', phone: '01000000005' }), 200);
    assert.equal(assertStatus(await successViewer('/api/profile'), 200).profile.phone, '01000000005');
    const current = assertStatus(await admin('/api/admin/export'), 200).data;
    assert.equal(current.coaches[0].packages.length, 3);
    assert.equal(assertStatus(await admin('/api/admin/import', 'POST', { mode: 'apply', data: current }), 200).unchanged.coaches, 1);
    const importData = { clubs: [{ name: 'نادي الاستيراد', area: 'الجيزة', poolType: 'مسبح 25 متر', features: 'تجريبي' }], coaches: [{
      name: 'مدرب الاستيراد', club: 'نادي الاستيراد', specialty: 'سباحة', level: 'مبتدئ', experience: 4, pricePerSession: 150, bio: 'نبذة استيراد تجريبية',
      packages: [{ title: 'باقة تجريبية', sessions: 2, price: 300, tag: 'أسبوعي' }], slots: [{ weekday: 6, timeLabel: 'السبت 4 م', capacity: 3 }]
    }] };
    assert.deepEqual(assertStatus(await admin('/api/admin/import', 'POST', { mode: 'apply', data: importData }), 200).created,
      { clubs: 1, coaches: 1, packages: 1, slots: 1 });

    const resumed = createStorage({ databaseUrl: process.env.DATABASE_URL, nodeEnv: 'test' });
    try {
      await initialize(resumed, { seedCatalog: false }, {});
      assert.equal((await resumed.prepare('SELECT COUNT(*) AS n FROM bookings').get()).n, 1);
      assert.equal((await resumed.prepare('SELECT COUNT(*) AS n FROM booking_messages').get()).n, 1);
      assert.ok((await resumed.prepare('SELECT COUNT(*) AS n FROM sessions').get()).n >= 5);
    } finally { await resumed.close(); }
    assertStatus(await admin(link, 'DELETE'), 200);
    assertStatus(await guardian(messageRoute), 404);
    assertStatus(await coach(`/api/bookings/${b.id}/cancel`, 'POST'), 200);
    assertStatus(await successViewer(`/api/bookings/${b.id}`, 'DELETE'), 200);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM booking_messages').get()).n, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM notifications').get()).n, 0);

    restarted = createStorage({ databaseUrl: appUrl(url, demoSchema), nodeEnv: 'test' });
    await initialize(restarted, { seedCatalog: true, demoAccounts: false }, {});
    await initialize(restarted, { seedCatalog: true, demoAccounts: false }, {});
    assert.equal((await restarted.prepare('SELECT COUNT(*) AS n FROM clubs').get()).n, 5);
    assert.equal((await restarted.prepare('SELECT COUNT(*) AS n FROM users').get()).n, 0);
    assert.equal(existsSync(unexpectedDir), false);
  } finally {
    if (service?.server.listening) await new Promise((resolve) => service.server.close(resolve));
    if (service) await service.storage.close();
    if (restarted) await restarted.close();
    await adminDb.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE; DROP SCHEMA IF EXISTS "${demoSchema}" CASCADE`);
    await adminDb.end();
    rmSync(root, { recursive: true, force: true });
  }
});
