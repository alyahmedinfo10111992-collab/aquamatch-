import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDb } from '../src/db.js';
import storageApi from '../src/storage.js';
const { seedIfEmpty, sqliteStorage } = storageApi;
import { createNotifications, validateSubscription } from '../src/notifications.js';

const keypair = createECDH('prime256v1');
const keys = { p256dh: keypair.generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') };
const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic-test-only', keys };

test('push subscriptions accept supported providers and valid keys only', () => {
  assert.ok(validateSubscription(subscription));
  for (const endpoint of ['https://updates.push.services.mozilla.com/wpush/v2/test', 'https://web.push.apple.com/test'])
    assert.ok(validateSubscription({ endpoint, keys }));
  for (const endpoint of ['http://fcm.googleapis.com/fcm/send/test', 'https://localhost/test', 'https://fcm.googleapis.com.example.invalid/test',
    'https://fcm.googleapis.com:8443/test', 'https://fake@fcm.googleapis.com/test'])
    assert.equal(validateSubscription({ endpoint, keys }), null);
  assert.equal(validateSubscription({ ...subscription, keys: { ...keys, auth: 'invalid' } }), null);
  assert.equal(validateSubscription({ ...subscription, keys: { ...keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } }), null);
});

test('push dispatch sends only generic metadata to an opt-in, stops on session deletion, and drops expired endpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aquapush-'));
  const db = openDb(join(dir, 'test.db'));
  try {
    const storage = sqliteStorage(db);
    await seedIfEmpty(storage);
    const coach = db.prepare("SELECT id FROM users WHERE role = 'coach'").get();
    const owner = db.prepare("SELECT id FROM users WHERE email = 'swimmer1@aquamatch.local'").get();
    const nowIso = () => new Date().toISOString();
    db.prepare('INSERT INTO sessions (id,user_id,csrf,created_at,expires_at) VALUES (?,?,?,?,?)')
      .run('session1', coach.id, 'test', nowIso(), new Date(Date.now() + 3600000).toISOString());
    const booking = db.prepare(`INSERT INTO bookings (public_ref,user_id,coach_id,package_id,slot_id,start_date,sessions_count,
      swimmer_name,swimmer_dob,swimmer_age,is_minor,total_price,created_at,updated_at) VALUES (?,?,1,1,1,?,1,?,?,20,0,100,?,?)`)
      .run('AQ-SYNTHETIC', owner.id, '2026-12-19', 'Synthetic Name', '2006-04-01', nowIso(), nowIso());
    const id = Number(booking.lastInsertRowid);
    const sent = [];
    let retired = false;
    const notices = createNotifications(storage, { nowIso, today: () => '2026-12-16', push: {
      publicKey: 'test-key', send: async (device, payload) => {
        sent.push({ device, payload: JSON.parse(payload) });
        if (retired) throw Object.assign(new Error('Endpoint gone'), { statusCode: 410 });
      }
    } });
    const session = { id: 'session1', user: { id: coach.id } };
    assert.equal(await notices.subscribe(session, subscription), 200);
    await notices.booking(id, owner.id, 1, nowIso());
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_pending').get().n, 1);
    notices.kick();
    for (let i = 0; i < 20 && !sent.length; i++) await sleep(10);
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(sent[0].payload).sort(), ['id', 'kind']);
    assert.equal(sent[0].payload.kind, 'booking');
    assert.equal(sent[0].device.endpoint, subscription.endpoint);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_pending').get().n, 0);
    retired = true;
    await notices.booking(id, owner.id, 1, nowIso());
    notices.kick();
    for (let i = 0; i < 20 && sent.length < 2; i++) await sleep(10);
    assert.equal(sent.length, 2);
    assert.equal((await notices.feed(session, null)).push.active, false);
    assert.equal(await notices.subscribe(session, subscription), 200);
    await notices.booking(id, owner.id, 1, nowIso());
    db.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_pending').get().n, 0);
    assert.equal((await notices.feed(session, null)).push.active, false);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
