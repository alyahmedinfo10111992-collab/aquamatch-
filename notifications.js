'use strict';

const webpush = require('web-push');
const { createECDH } = require('node:crypto');
const { ageOn } = require('./validation');

function configuredPush(secureCookies, env = process.env) {
  const { AQUAMATCH_VAPID_PUBLIC: publicKey, AQUAMATCH_VAPID_PRIVATE: privateKey, AQUAMATCH_VAPID_SUBJECT: subject } = env;
  if (![publicKey, privateKey, subject].some(Boolean)) return null;
  try {
    if (!secureCookies || !publicKey || !privateKey || !subject) throw Error();
    const keys = createECDH('prime256v1');
    keys.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    if (keys.getPublicKey().toString('base64url') !== publicKey) throw Error();
    const service = new webpush.WebPushLib();
    service.setVapidDetails(subject, publicKey, privateKey);
    return { publicKey, send: (subscription, payload) => service.sendNotification(subscription, payload, { TTL: 300, timeout: 6000 }) };
  } catch {
    console.warn('[push] Disabled: configure valid matching VAPID keys, a subject, and HTTPS secure cookies.');
    return null;
  }
}

function validateSubscription(input) {
  if (typeof input?.endpoint !== 'string' || input.endpoint.length > 2048) return null;
  const { p256dh, auth } = input.keys || {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string' ||
      !/^[A-Za-z0-9_-]{87}$/.test(p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(auth)) return null;
  let url;
  try { url = new URL(input.endpoint); } catch { return null; }
  const host = url.hostname;
  const approved = host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com' ||
    /^[a-z0-9-]+\.push\.apple\.com$/.test(host);
  if (!approved || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.pathname === '/') return null;
  const point = Buffer.from(p256dh, 'base64url');
  if (point[0] !== 4) return null;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    ecdh.computeSecret(point);
  } catch { return null; }
  return { endpoint: url.href, p256dh, auth };
}

function createNotifications(db, { nowIso, today, push }) {
  const put = db.prepare('INSERT INTO notifications (user_id, booking_id, kind, created_at) VALUES (?, ?, ?, ?)');
  const enqueue = db.prepare(`INSERT INTO push_pending (notification_id, subscription_id, next_at)
    SELECT ?, sub.id, ? FROM push_subscriptions sub JOIN sessions s ON s.id = sub.session_id
    WHERE s.user_id = ? AND s.expires_at > ? AND sub.vapid_key = ?`);
  const assigned = db.prepare("SELECT id FROM users WHERE coach_id = ? AND role = 'coach' AND active = 1");
  const linked = db.prepare(`SELECT u.id FROM booking_guardians g JOIN users u ON u.id = g.user_id
    WHERE g.booking_id = ? AND u.active = 1 AND u.role = 'swimmer'`);
  // Guardian visibility is checked at read and again before any queued push.
  const permitted = `JOIN bookings b ON b.id = n.booking_id JOIN users u ON u.id = n.user_id
    LEFT JOIN booking_guardians g ON g.booking_id = b.id
    WHERE u.active = 1 AND ((u.role = 'swimmer' AND u.id = b.user_id) OR
      (u.role = 'coach' AND u.coach_id = b.coach_id) OR
      (u.role = 'swimmer' AND u.id = g.user_id AND b.is_minor = 1 AND b.swimmer_dob > ?))`;
  const cutoff = () => {
    const [y, m, d] = today().split('-');
    return `${Number(y) - 18}-${m}-${d}`;
  };
  const feed = db.prepare(`SELECT n.id, n.kind, n.booking_id AS bookingId, n.created_at AS createdAt,
    n.read_at AS readAt FROM notifications n ${permitted} AND n.user_id = ? AND n.id < ? ORDER BY n.id DESC LIMIT 51`);
  const unread = db.prepare(`SELECT COUNT(*) AS count FROM notifications n ${permitted} AND n.user_id = ? AND n.read_at IS NULL`);
  const canDispatch = db.prepare(`SELECT n.kind FROM notifications n ${permitted} AND n.id = ?`);
  const next = db.prepare(`SELECT p.subscription_id AS subId, p.notification_id AS id, p.attempts,
    q.endpoint, q.p256dh, q.auth FROM push_pending p JOIN push_subscriptions q ON q.id = p.subscription_id
    JOIN sessions s ON s.id = q.session_id JOIN notifications n ON n.id = p.notification_id
    WHERE p.next_at <= ? AND s.expires_at > ? AND n.read_at IS NULL AND q.vapid_key = ? ORDER BY p.next_at LIMIT 1`);
  let running = false;
  let timer = null;
  let kickPending = false;
  const due = db.prepare(`SELECT MIN(p.next_at) AS nextAt FROM push_pending p
    JOIN push_subscriptions q ON q.id = p.subscription_id JOIN sessions s ON s.id = q.session_id
    JOIN notifications n ON n.id = p.notification_id WHERE s.expires_at > ? AND n.read_at IS NULL AND q.vapid_key = ?`);
  const forget = db.prepare('DELETE FROM push_pending WHERE subscription_id = ? AND notification_id = ?');

  async function notify(id, kind, users, createdAt) {
    for (const userId of new Set(users)) {
      const row = await put.run(userId, id, kind, createdAt);
      if (push) await enqueue.run(Number(row.lastInsertRowid), createdAt, userId, createdAt, push.publicKey);
    }
  }

  async function dispatch() {
    if (!push || running) return;
    running = true;
    try {
      const now = nowIso();
      await db.prepare('DELETE FROM push_subscriptions WHERE session_id IN (SELECT id FROM sessions WHERE expires_at <= ?) OR vapid_key != ?').run(now, push.publicKey);
      await db.prepare(`DELETE FROM push_pending WHERE notification_id IN (SELECT id FROM notifications
        WHERE read_at IS NOT NULL OR created_at < ?)`).run(new Date(Date.now() - 86400000).toISOString());
      for (let i = 0; i < 20; i++) {
        const job = await next.get(nowIso(), nowIso(), push.publicKey);
        if (!job) break;
        const allowed = await canDispatch.get(cutoff(), job.id);
        if (!allowed) { await forget.run(job.subId, job.id); continue; }
        try {
          // Never include booking refs, names, phone numbers, or message text.
          await push.send({ endpoint: job.endpoint, keys: { p256dh: job.p256dh, auth: job.auth } }, JSON.stringify({ kind: allowed.kind, id: job.id }));
          await forget.run(job.subId, job.id);
        } catch (error) {
          if ([404, 410].includes(error.statusCode)) {
            await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(job.subId);
          } else if (job.attempts < 3 && (!error.statusCode || error.statusCode === 429 || error.statusCode >= 500)) {
            const delay = [60e3, 300e3, 1200e3][job.attempts];
            await db.prepare('UPDATE push_pending SET attempts = attempts + 1, next_at = ? WHERE subscription_id = ? AND notification_id = ?')
              .run(new Date(Date.now() + delay).toISOString(), job.subId, job.id);
          } else {
            await forget.run(job.subId, job.id);
            console.warn('[push] Delivery was not accepted; inbox entry is retained.');
          }
        }
      }
      const nextAt = (await due.get(nowIso(), push.publicKey))?.nextAt;
      if (nextAt) schedule(Math.max(100, Date.parse(nextAt) - Date.now()));
    } finally {
      running = false;
      if (kickPending) { kickPending = false; kick(); }
    }
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      dispatch().catch(() => { console.warn('[push] Queue check failed; will retry.'); schedule(30_000); });
    }, delay);
    timer.unref();
  }

  function kick() {
    if (!push) return;
    if (running) { kickPending = true; return; }
    schedule(0);
  }

  function stop() { clearTimeout(timer); }

  return {
    kick, stop,
    async booking(id, swimmer, coach, createdAt) {
      await notify(id, 'booking', [swimmer, ...(await assigned.all(coach)).map((u) => u.id)], createdAt);
    },
    async message(row, senderRole, createdAt) {
      if (senderRole === 'coach') {
        const age = ageOn(row.dob, today());
        const guardian = row.is_minor && age !== null && age < 18 ? (await linked.get(row.id))?.id : null;
        await notify(row.id, 'message', guardian ? [row.user_id, guardian] : [row.user_id], createdAt);
      } else {
        await notify(row.id, 'message', (await assigned.all(row.coach_id)).map((u) => u.id), createdAt);
      }
    },
    async guardianLinked(id, userId) { await notify(id, 'booking', [userId], nowIso()); },
    async unlinkGuardian(id, userId) {
      await db.prepare('DELETE FROM notifications WHERE booking_id = ? AND user_id = ?').run(id, userId);
    },
    async feed(session, cursor) {
      if (cursor !== null && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) < 1)) return null;
      const limit = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
      const rows = await feed.all(cutoff(), session.user.id, limit);
      const active = push && (await db.prepare('SELECT 1 FROM push_subscriptions WHERE session_id = ? AND vapid_key = ?').get(session.id, push.publicKey));
      return { items: rows.slice(0, 50), before: rows.length > 50 ? rows[49].id : null,
        unread: (await unread.get(cutoff(), session.user.id)).count, push: { publicKey: push?.publicKey || null, active: !!active } };
    },
    async markRead(userId, id) {
      if (id !== null) await db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND id = ? AND read_at IS NULL').run(nowIso(), userId, id);
      else await db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(nowIso(), userId);
    },
    async subscribe(session, input) {
      if (!push) return 503;
      const subscription = validateSubscription(input);
      if (!subscription) return 400;
      const { endpoint, p256dh, auth } = subscription;
      const prior = await db.prepare('SELECT id, session_id AS sessionId, p256dh, auth, vapid_key AS key FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
      if (prior && (prior.p256dh !== p256dh || prior.auth !== auth)) return 409;
      await db.transaction(async () => {
        await db.prepare('DELETE FROM push_subscriptions WHERE session_id = ? AND endpoint != ?').run(session.id, endpoint);
        if (prior && (prior.sessionId !== session.id || prior.key !== push.publicKey)) {
          await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(prior.id);
        }
        await db.prepare('INSERT INTO push_subscriptions (session_id, endpoint, p256dh, auth, vapid_key) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO NOTHING')
          .run(session.id, endpoint, p256dh, auth, push.publicKey);
      });
      return 200;
    },
    async unsubscribe(session) { await db.prepare('DELETE FROM push_subscriptions WHERE session_id = ?').run(session.id); }
  };
}

module.exports = { createNotifications, configuredPush, validateSubscription };
