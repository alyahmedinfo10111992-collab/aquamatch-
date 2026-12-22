'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { packagePlan, DEMO_PASSWORD } = require('./db');
const { createStorage, initialize, isUnique } = require('./storage');
const V = require('./validation');
const IMPORTER = require('./importer');
const A = require('./auth');
const CONSENT = require('./consent');
const { filterContacts } = require('./contact-filter');
const { createMessages, MAX_MESSAGE } = require('./messages');
const { createNotifications, configuredPush } = require('./notifications');

const CONFIG = require('./config');

const ROOT = CONFIG.root;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DB_PATH = CONFIG.dbPath;
const PORT = CONFIG.port;
const HOST = CONFIG.host;
const FIXED_TODAY = CONFIG.fixedToday;
const SECURE_COOKIES = CONFIG.secureCookies;
const TRUST_PROXY = CONFIG.trustProxy;
// Test panels (the XSS input demo) are off unless someone explicitly turns them on.
const DEV_TOOLS = CONFIG.devTools;

const db = createStorage(CONFIG);
const ready = startDatabase();
async function startDatabase() {
  for (let attempt = 1; ; attempt++) {
    try { return await initialize(db, CONFIG); }
    catch (error) {
      const transient = /^(?:08|57P0)/.test(error.code || '') || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN'].includes(error.code)
        || /connection.*(?:timeout|terminated)|timeout exceeded/i.test(error.message);
      if (db.kind !== 'postgres' || attempt >= 3 || !transient) throw error;
      console.warn(`[db] Postgres not ready; retry ${attempt}/2.`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}
// Keep the failure visible without an unhandled rejection before listen.
ready.catch(() => {});

const MAX_BODY = 64 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join('; ');

const today = () => FIXED_TODAY || V.todayIn('Africa/Cairo');
const nowIso = () => new Date().toISOString();
const newRef = () => 'AQ-' + crypto.randomBytes(4).toString('hex').toUpperCase();

function securityHeaders(res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // Only meaningful over TLS; set when the deployment terminates HTTPS in front of us.
  if (SECURE_COOKIES) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

// Behind a reverse proxy the socket address is the proxy, so X-Forwarded-For is
// only honoured when the deployment says to trust it.
function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return String(req.socket.remoteAddress || 'local');
}

function sendJson(res, status, payload, extraHeaders) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  securityHeaders(res);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    Vary: 'Cookie',
    ...(extraHeaders || {})
  };
  res.writeHead(status, headers);
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '');
    if (!type.includes('application/json')) {
      reject(Object.assign(new Error('unsupported_media_type'), { status: 415, message: 'Content-Type must be application/json' }));
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413, message: 'Body too large' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('bad_json'), { status: 400, message: 'Body must be a JSON object' }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('bad_json'), { status: 400, message: 'Invalid JSON' }));
      }
    });
    req.on('error', reject);
  });
}

const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.resetAt < now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  b.count += 1;
  return b.count > limit;
}

async function audit(actor, action, detail) {
  try {
    await db.prepare('INSERT INTO audit_log (at, actor, action, detail) VALUES (?, ?, ?, ?)').run(nowIso(), actor, action, detail);
  } catch { /* never break a request over the log */ }
}

// ---------- sessions ----------
async function currentSession(req) {
  const cookies = A.parseCookies(req.headers.cookie);
  const sid = cookies[A.COOKIE_NAME];
  if (!sid || sid.length !== 64) return null;
  const row = await db.prepare(`SELECT s.id, s.csrf, s.expires_at AS expiresAt, u.id AS userId, u.email, u.name,
      u.role, u.coach_id AS coachId
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND u.active = 1`).get(sid);
  if (!row) return null;
  if (row.expiresAt < nowIso()) {
    await db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
    return null;
  }
  return {
    id: row.id,
    csrf: row.csrf,
    user: { id: row.userId, email: row.email, name: row.name, role: row.role, coachId: row.coachId }
  };
}

async function startSession(userId) {
  const id = A.newSessionId();
  const csrf = A.newCsrfToken();
  const created = nowIso();
  const expires = new Date(Date.now() + A.SESSION_TTL_MS).toISOString();
  await db.prepare('INSERT INTO sessions (id, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, userId, csrf, created, expires);
  return { id, csrf };
}

function publicUser(user) {
  return { id: user.id, email: user.email, name: user.name, role: user.role, coachId: user.coachId };
}

function csrfOk(req, session) {
  if (!session) return false;
  const given = String(req.headers['x-csrf-token'] || '');
  return A.safeEqual(given, session.csrf);
}

// ---------- reads ----------
const push = configuredPush(SECURE_COOKIES);
const notifications = createNotifications(db, { today, nowIso, push });
const threads = createMessages(db, { today, nowIso, audit, notifications });
async function listClubs() {
  return await db.prepare(`SELECT c.id, c.name, c.area, c.pool_type AS poolType, c.features,
      (SELECT COUNT(*) FROM coaches x WHERE x.club_id = c.id AND x.active = 1) AS coachCount
    FROM clubs c ORDER BY c.id`).all();
}

async function listCoaches(user) {
  const coaches = await db.prepare(`SELECT co.id, co.club_id AS clubId, cl.name AS clubName, co.name, co.specialty,
      co.level, co.experience_years AS experience, co.rating, co.price_per_session AS pricePerSession, co.bio
    FROM coaches co JOIN clubs cl ON cl.id = co.club_id WHERE co.active = 1 ORDER BY co.id`).all();
  const pkgs = await db.prepare('SELECT id, coach_id AS coachId, title, sessions, price, tag FROM packages WHERE active = 1 ORDER BY id').all();
  const slots = await db.prepare('SELECT id, coach_id AS coachId, weekday, time_label AS timeLabel, capacity FROM slots WHERE active = 1 ORDER BY id').all();
  for (const c of coaches) {
    c.packages = pkgs.filter((p) => p.coachId === c.id);
    c.slots = slots.filter((s) => s.coachId === c.id);
    if (user.role !== 'admin') {
      for (const key of ['name', 'specialty', 'bio']) c[key] = filterContacts(c[key]);
      c.packages = c.packages.map((p) => ({ ...p, title: filterContacts(p.title), tag: filterContacts(p.tag) }));
      c.slots = c.slots.map((s) => ({ ...s, timeLabel: filterContacts(s.timeLabel) }));
    }
    c.minPrice = c.packages.length ? Math.min(...c.packages.map((p) => p.price)) : c.pricePerSession;
  }
  return coaches;
}

async function bookedCounts() {
  const rows = await db.prepare(`SELECT slot_id AS slotId, session_date AS sessionDate, COUNT(*) AS n
    FROM booking_sessions WHERE status = 'scheduled' GROUP BY slot_id, session_date`).all();
  const map = new Map();
  for (const r of rows) map.set(`${r.slotId}|${r.sessionDate}`, r.n);
  return map;
}

async function availabilityFor(coachId, weeks = 3) {
  const coach = await db.prepare('SELECT id FROM coaches WHERE id = ? AND active = 1').get(coachId);
  if (!coach) return null;
  const slots = await db.prepare(`SELECT id, weekday, time_label AS timeLabel, capacity
    FROM slots WHERE coach_id = ? AND active = 1 ORDER BY weekday, id`).all(coachId);
  const counts = await bookedCounts();
  const start = today();
  return slots.map((slot) => {
    const dates = [];
    for (let i = 0; i <= weeks * 7; i++) {
      const d = V.addDays(start, i);
      if (V.weekdayOf(d) !== slot.weekday) continue;
      const taken = counts.get(`${slot.id}|${d}`) || 0;
      dates.push({ date: d, taken, remaining: Math.max(0, slot.capacity - taken) });
      if (dates.length >= weeks) break;
    }
    return { ...slot, timeLabel: filterContacts(slot.timeLabel), dates };
  });
}

function bookingScope(user) {
  if (user.role === 'admin') return { where: '1=1', params: [] };
  if (user.role === 'coach' && user.coachId) return { where: 'b.coach_id = ?', params: [user.coachId] };
  return { where: 'b.user_id = ?', params: [user.id] };
}

async function listBookings(user) {
  const scope = bookingScope(user);
  const isCoach = user.role === 'coach';
  // Keep contact fields out of the coach's SELECT, not just out of the page.
  const privateFields = isCoach ? '' : `b.user_id AS userId, b.swimmer_dob AS swimmerDob,
      b.guardian_name AS guardianName, b.guardian_phone AS guardianPhone, u.name AS accountName,`;
  const rows = await db.prepare(`SELECT b.id, b.public_ref AS ref, b.start_date AS startDate,
      b.sessions_count AS sessionsCount, b.swimmer_name AS swimmerName,
      b.swimmer_age AS swimmerAge, b.is_minor AS isMinor, ${privateFields}
      b.guardian_consent AS guardianConsent, b.consent_version AS consentVersion,
      b.consent_retention_months AS consentRetentionMonths,
      b.notes, b.total_price AS totalPrice, b.status, b.created_at AS createdAt,
      co.name AS coachName, cl.name AS clubName, p.title AS packageTitle,
      s.time_label AS timeLabel
    FROM bookings b
    JOIN coaches co ON co.id = b.coach_id
    JOIN clubs cl ON cl.id = co.club_id
    JOIN packages p ON p.id = b.package_id
    JOIN slots s ON s.id = b.slot_id
    JOIN users u ON u.id = b.user_id
    WHERE ${scope.where}
    ORDER BY b.created_at DESC, b.id DESC`).all(...scope.params);

  const sessionsByBooking = new Map();
  const sessions = await db.prepare(`SELECT bs.booking_id AS bookingId, bs.session_date AS date, bs.status
    FROM booking_sessions bs JOIN bookings b ON b.id = bs.booking_id WHERE ${scope.where} ORDER BY bs.session_date`).all(...scope.params);
  for (const { bookingId, ...session } of sessions) {
    if (!sessionsByBooking.has(bookingId)) sessionsByBooking.set(bookingId, []);
    sessionsByBooking.get(bookingId).push(session);
  }
  return rows.map((r) => ({
    ...r,
    ...(isCoach ? { notes: filterContacts(r.notes), swimmerName: filterContacts(r.swimmerName) } : {}),
    coachName: filterContacts(r.coachName),
    packageTitle: filterContacts(r.packageTitle),
    timeLabel: filterContacts(r.timeLabel),
    isMinor: !!r.isMinor,
    guardianConsent: !!r.guardianConsent,
    sessions: sessionsByBooking.get(r.id) || []
  }));
}

async function getProfile(userId) {
  const row = await db.prepare(`SELECT name, dob, age, is_minor AS isMinor, level, phone,
      guardian_name AS guardianName, guardian_phone AS guardianPhone,
      guardian_consent AS guardianConsent, consent_version AS consentVersion,
      consent_retention_months AS consentRetentionMonths, updated_at AS updatedAt
    FROM profile WHERE user_id = ?`).get(userId);
  if (!row) return null;
  return { ...row, isMinor: !!row.isMinor, guardianConsent: !!row.guardianConsent };
}

async function statsFor(user) {
  if (user.role === 'admin') {
    const c = await db.prepare(`SELECT (SELECT COUNT(*) FROM clubs) AS clubs,
      (SELECT COUNT(*) FROM coaches WHERE active = 1) AS coaches,
      (SELECT COUNT(*) FROM bookings WHERE status = 'confirmed') AS bookings,
      (SELECT COUNT(*) FROM users) AS users`).get();
    return { ...c };
  }
  const bookings = await listBookings(user);
  return { bookings: bookings.filter((b) => b.status === 'confirmed').length };
}

// ---------- writes ----------
async function createBooking(input, user, ip) {
  try {
    const outcome = await db.transaction(async () => {
      const coachId = Number(input.coachId);
      const coach = await db.prepare('SELECT id FROM coaches WHERE id = ? AND active = 1').get(coachId);
      const pkg = coach ? await db.prepare('SELECT id, coach_id AS coachId, price, sessions FROM packages WHERE id = ? AND active = 1').get(Number(input.packageId)) : null;
      const pkgForCoach = pkg && pkg.coachId === coachId ? pkg : null;
      const slot = coach ? await db.prepare('SELECT id, coach_id AS coachId, weekday, capacity, time_label AS timeLabel FROM slots WHERE id = ? AND active = 1').get(Number(input.slotId)) : null;
      const slotForCoach = slot && slot.coachId === coachId ? slot : null;

      const result = V.validateBooking(input, { coach, pkg: pkgForCoach, slot: slotForCoach, today: today() });
      if (!result.ok) return { status: 400, body: { error: 'validation_failed', errors: result.errors } };
      const v = result.value;

      // Every date the package occupies is checked before anything is written.
      const counts = await bookedCounts();
      const conflicts = [];
      for (const date of v.schedule) {
        const taken = counts.get(`${v.slotId}|${date}`) || 0;
        if (taken >= slotForCoach.capacity) conflicts.push({ date, reason: 'full' });
      }
      if (conflicts.length) {
        return {
          status: 409,
          body: {
            error: 'slot_full',
            errors: { startDate: `المواعيد دي اتملت: ${conflicts.map((c) => c.date).join('، ')} — اختر تاريخ بداية تاني` },
            conflicts
          }
        };
      }

      const duplicate = await db.prepare(`SELECT bs.session_date AS date
        FROM booking_sessions bs JOIN bookings b ON b.id = bs.booking_id
        WHERE bs.slot_id = ? AND bs.status = 'scheduled' AND b.status = 'confirmed'
          AND b.swimmer_name = ? AND b.swimmer_dob = ? AND bs.session_date IN (${v.schedule.map(() => '?').join(',')})`)
        .all(v.slotId, v.swimmerName, v.swimmerDob, ...v.schedule);
      if (duplicate.length) {
        return {
          status: 409,
          body: {
            error: 'duplicate_booking',
            errors: { swimmerName: `السباح ده عنده حجز في ${duplicate.length} من التواريخ المطلوبة` },
            conflicts: duplicate.map((d) => ({ date: d.date, reason: 'duplicate' }))
          }
        };
      }

      const ts = nowIso();
      const ref = newRef();
      const info = await db.prepare(`INSERT INTO bookings
        (public_ref, user_id, coach_id, package_id, slot_id, start_date, sessions_count, swimmer_name, swimmer_dob,
         swimmer_age, is_minor, guardian_name, guardian_phone, guardian_consent, consent_version,
         consent_retention_months, contact_phone, notes, total_price, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`)
        .run(ref, user.id, v.coachId, v.packageId, v.slotId, v.startDate, v.sessionsCount, v.swimmerName, v.swimmerDob,
          v.swimmerAge, v.isMinor ? 1 : 0, v.guardianName, v.guardianPhone, v.guardianConsent ? 1 : 0, v.consentVersion,
          v.isMinor ? CONSENT.retentionMonths() : null, v.contactPhone, v.notes, v.totalPrice, ts, ts);
      const bookingId = Number(info.lastInsertRowid);
      const insSession = db.prepare('INSERT INTO booking_sessions (booking_id, slot_id, session_date, status) VALUES (?, ?, ?, \'scheduled\')');
      for (const date of v.schedule) await insSession.run(bookingId, v.slotId, date);
      await notifications.booking(bookingId, user.id, v.coachId, ts);

      await audit(user.email, 'booking_created', `ref=${ref} user=${user.id} coach=${v.coachId} slot=${v.slotId} sessions=${v.sessionsCount} price=${v.totalPrice} ip=${ip}`);
      return { status: 201, body: { ok: true, id: bookingId, ref, sessions: v.schedule, totalPrice: v.totalPrice } };
    });
    if (outcome.status === 201) notifications.kick();
    return outcome;
  } catch (err) {
    if (isUnique(err)) {
      return { status: 409, body: { error: 'duplicate_booking', errors: { swimmerName: 'فيه تعارض في المواعيد، جرّب تاني' } } };
    }
    throw err;
  }
}

function ownsBooking(user, row) {
  if (user.role === 'admin') return true;
  if (user.role === 'coach') return row.coach_id === user.coachId;
  return row.user_id === user.id;
}

async function cancelBooking(id, user, ip) {
  return db.transaction(async () => {
    const row = await db.prepare('SELECT id, public_ref AS ref, user_id, coach_id, status FROM bookings WHERE id = ?').get(id);
    if (!row) return { status: 404, body: { error: 'not_found' } };
    if (!ownsBooking(user, row)) return { status: 403, body: { error: 'forbidden' } };
    if (row.status === 'cancelled') return { status: 409, body: { error: 'already_cancelled' } };

      await db.prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?').run('cancelled', nowIso(), id);
      await db.prepare("UPDATE booking_sessions SET status = 'cancelled' WHERE booking_id = ?").run(id);
    await audit(user.email, 'booking_cancelled', `ref=${row.ref} by=${user.email} ip=${ip}`);
    return { status: 200, body: { ok: true, id, status: 'cancelled' } };
  });
}

async function deleteBooking(id, user, ip) {
  // A coach may cancel their bookings, but cannot erase the admin's thread history.
  if (user.role === 'coach') return { status: 403, body: { error: 'forbidden' } };
  const row = await db.prepare('SELECT id, public_ref AS ref, user_id, coach_id, status FROM bookings WHERE id = ?').get(id);
  if (!row) return { status: 404, body: { error: 'not_found' } };
  if (!ownsBooking(user, row)) return { status: 403, body: { error: 'forbidden' } };
  if (row.status !== 'cancelled') return { status: 409, body: { error: 'must_cancel_first', message: 'لازم تلغي الحجز الأول قبل الحذف من السجل' } };
  await db.prepare('DELETE FROM bookings WHERE id = ?').run(id);
  await audit(user.email, 'booking_deleted', `ref=${row.ref} by=${user.email} ip=${ip}`);
  return { status: 200, body: { ok: true, id } };
}

async function saveProfile(input, user, ip) {
  const result = V.validateProfile(input, today());
  if (!result.ok) return { status: 400, body: { error: 'validation_failed', errors: result.errors } };
  const v = result.value;
  await db.prepare(`INSERT INTO profile (user_id, name, dob, age, is_minor, level, phone, guardian_name, guardian_phone,
      guardian_consent, consent_version, consent_retention_months, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, dob=excluded.dob, age=excluded.age,
      is_minor=excluded.is_minor, level=excluded.level, phone=excluded.phone,
      guardian_name=excluded.guardian_name, guardian_phone=excluded.guardian_phone,
      guardian_consent=excluded.guardian_consent, consent_version=excluded.consent_version,
      consent_retention_months=excluded.consent_retention_months,
      updated_at=excluded.updated_at`)
    .run(user.id, v.name, v.dob, v.age, v.isMinor ? 1 : 0, v.level, v.phone, v.guardianName, v.guardianPhone,
      v.guardianConsent ? 1 : 0, v.consentVersion, v.isMinor ? CONSENT.retentionMonths() : null, nowIso());
  await audit(user.email, 'profile_saved', `user=${user.id} minor=${v.isMinor} ip=${ip}`);
  return { status: 200, body: { ok: true, profile: await getProfile(user.id) } };
}

// Withdrawing consent: the account keeps working, the swimmer's data does not.
async function deleteMyData(user, ip) {
  const owned = (await db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE user_id = ?').get(user.id)).n;
  await db.transaction(async () => {
    await db.prepare('DELETE FROM bookings WHERE user_id = ?').run(user.id);
    await db.prepare('DELETE FROM profile WHERE user_id = ?').run(user.id);
  });
  await audit(user.email, 'data_deleted', `user=${user.id} bookings=${owned} ip=${ip}`);
  return { status: 200, body: { ok: true, deletedBookings: owned } };
}

async function adminCreateClub(input, actor) {
  return db.transaction(async () => {
    const name = V.cleanText(input.name, 80);
    const area = V.cleanText(input.area, 60);
    const poolType = V.cleanText(input.poolType, 120);
    const features = V.cleanText(input.features, 300);
    const errors = {};
    if (name.length < 3) errors.name = 'اسم النادي مطلوب';
    if (area.length < 2) errors.area = 'المنطقة مطلوبة';
    if (poolType.length < 3) errors.poolType = 'نوع المسبح مطلوب';
    if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };
    if ((await db.prepare('SELECT id FROM clubs WHERE name = ?').get(name))) {
      return { status: 409, body: { error: 'duplicate', errors: { name: 'النادي موجود بالفعل' } } };
    }
    const info = await db.prepare('INSERT INTO clubs (name, area, pool_type, features, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, area, poolType, features, nowIso());
    await audit(actor, 'admin_club_created', `id=${info.lastInsertRowid} name=${name}`);
    return { status: 201, body: { ok: true, id: Number(info.lastInsertRowid) } };
  });
}

async function adminCreateCoach(input, actor) {
  const errors = {};
  const name = V.cleanText(input.name, 60);
  const specialty = V.cleanText(input.specialty, 60);
  const level = V.cleanText(input.level, 20);
  const bio = V.cleanText(input.bio, 400);
  const clubId = Number(input.clubId);
  const experience = Number(input.experience);
  const price = Number(input.pricePerSession);

  if (name.length < 3) errors.name = 'اسم المدرب مطلوب';
  if (!specialty) errors.specialty = 'التخصص مطلوب';
  if (!V.LEVELS.includes(level)) errors.level = 'المستوى غير معروف';
  if (!Number.isInteger(experience) || experience < 0 || experience > 60) errors.experience = 'سنوات الخبرة غير صحيحة';
  if (!Number.isInteger(price) || price < 50 || price > 5000) errors.pricePerSession = 'السعر بين 50 و 5000';
  if (bio.length < 10) errors.bio = 'نبذة قصيرة جداً';
  if (!(await db.prepare('SELECT id FROM clubs WHERE id = ?').get(clubId))) errors.clubId = 'النادي غير موجود';
  if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };

  const ts = nowIso();
  return db.transaction(async () => {
    const info = await db.prepare(`INSERT INTO coaches (club_id, name, specialty, level, experience_years, rating,
      price_per_session, bio, active, created_at) VALUES (?, ?, ?, ?, ?, 5.0, ?, ?, 1, ?)`)
      .run(clubId, name, specialty, level, experience, price, bio, ts);
    const coachId = Number(info.lastInsertRowid);
    const insPkg = db.prepare('INSERT INTO packages (coach_id, title, sessions, price, tag, active) VALUES (?, ?, ?, ?, ?, 1)');
    for (const p of packagePlan(price)) await insPkg.run(coachId, p[0], p[1], p[2], p[3]);
    await audit(actor, 'admin_coach_created', `id=${coachId} name=${name}`);
    return { status: 201, body: { ok: true, id: coachId } };
  });
}

async function adminCreatePackage(input, actor) {
  const errors = {};
  const coachId = Number(input.coachId);
  const title = V.cleanText(input.title, 60);
  const sessions = Number(input.sessions);
  const price = Number(input.price);
  const tag = V.cleanText(input.tag, 30);
  if (!(await db.prepare('SELECT id FROM coaches WHERE id = ?').get(coachId))) errors.coachId = 'المدرب غير موجود';
  if (title.length < 3) errors.title = 'عنوان الباقة مطلوب';
  if (!Number.isInteger(sessions) || sessions < 1 || sessions > 60) errors.sessions = 'عدد الحصص غير صحيح';
  if (!Number.isInteger(price) || price < 1 || price > 100000) errors.price = 'السعر غير صحيح';
  if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };
  const info = await db.prepare('INSERT INTO packages (coach_id, title, sessions, price, tag, active) VALUES (?, ?, ?, ?, ?, 1)')
    .run(coachId, title, sessions, price, tag);
  await audit(actor, 'admin_package_created', `id=${info.lastInsertRowid} coach=${coachId}`);
  return { status: 201, body: { ok: true, id: Number(info.lastInsertRowid) } };
}

async function adminCreateSlot(input, actor) {
  const errors = {};
  const coachId = Number(input.coachId);
  const weekday = Number(input.weekday);
  const timeLabel = V.cleanText(input.timeLabel, 40);
  const capacity = Number(input.capacity);
  if (!(await db.prepare('SELECT id FROM coaches WHERE id = ?').get(coachId))) errors.coachId = 'المدرب غير موجود';
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) errors.weekday = 'اليوم غير صحيح';
  if (timeLabel.length < 3) errors.timeLabel = 'وقت الحصة مطلوب';
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 50) errors.capacity = 'السعة بين 1 و 50';
  if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };
  const info = await db.prepare('INSERT INTO slots (coach_id, weekday, time_label, capacity, active) VALUES (?, ?, ?, ?, 1)')
    .run(coachId, weekday, timeLabel, capacity);
  await audit(actor, 'admin_slot_created', `id=${info.lastInsertRowid} coach=${coachId}`);
  return { status: 201, body: { ok: true, id: Number(info.lastInsertRowid) } };
}

// ---------- auth routes ----------
async function register(input, req, res, ip) {
  if (rateLimited(`register|${ip}`, 10, 15 * 60 * 1000)) {
    return sendJson(res, 429, { error: 'rate_limited', message: 'محاولات كتير، جرّب بعد شوية' });
  }
  const result = A.validateRegistration(input);
  if (!result.ok) return sendJson(res, 400, { error: 'validation_failed', errors: result.errors });
  const { email, password, name } = result.value;
  if ((await db.prepare('SELECT id FROM users WHERE email = ?').get(email))) {
    return sendJson(res, 409, { error: 'email_taken', errors: { email: 'البريد ده مسجل بالفعل' } });
  }
  // Public sign-up always creates a swimmer. Staff accounts are not self-service.
  const info = await db.prepare('INSERT INTO users (email, password_hash, role, name, coach_id, created_at) VALUES (?, ?, ?, ?, NULL, ?) ON CONFLICT(email) DO NOTHING')
    .run(email, A.hashPassword(password), 'swimmer', name, nowIso());
  if (!info.changes) return sendJson(res, 409, { error: 'email_taken', errors: { email: 'البريد ده مسجل بالفعل' } });
  const userId = Number(info.lastInsertRowid);
  const session = await startSession(userId);
  await audit(email, 'user_registered', `id=${userId} ip=${ip}`);
  sendJson(res, 201, {
    ok: true,
    user: { id: userId, email, name, role: 'swimmer', coachId: null },
    csrf: session.csrf
  }, { 'Set-Cookie': A.sessionCookie(session.id, { secure: SECURE_COOKIES }) });
}

async function login(input, req, res, ip) {
  const email = String((input && input.email) || '').trim().toLowerCase();
  const password = String((input && input.password) || '');
  if (rateLimited(`login|${ip}|${email}`, 10, 15 * 60 * 1000) || rateLimited(`login-ip|${ip}`, 60, 15 * 60 * 1000)) {
    return sendJson(res, 429, { error: 'rate_limited', message: 'محاولات دخول كتير — جرّب بعد ربع ساعة' });
  }
  const user = await db.prepare('SELECT id, email, name, role, coach_id AS coachId, active, password_hash AS hash FROM users WHERE email = ?').get(email);
  if (!user) {
    A.burnTime(password);
    return sendJson(res, 401, { error: 'invalid_credentials', message: 'البريد أو كلمة المرور غلط' });
  }
  if (!A.verifyPassword(password, user.hash)) {
    await audit(email, 'login_failed', `ip=${ip}`);
    return sendJson(res, 401, { error: 'invalid_credentials', message: 'البريد أو كلمة المرور غلط' });
  }
  if (!user.active) {
    await audit(email, 'login_disabled', `ip=${ip}`);
    return sendJson(res, 403, { error: 'account_disabled', message: 'الحساب موقوف — كلّم إدارة المنصة' });
  }
  // A successful sign-in clears that account's failed-attempt budget.
  buckets.delete(`login|${ip}|${email}`);
  await db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), user.id);
  const session = await startSession(user.id);
  await audit(email, 'login', `ip=${ip}`);
  sendJson(res, 200, { ok: true, user: publicUser(user), csrf: session.csrf },
    { 'Set-Cookie': A.sessionCookie(session.id, { secure: SECURE_COOKIES }) });
}

// ---------- account lifecycle ----------
async function activeAdminCount() {
  return (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get()).n;
}

async function deleteUserRows(userId) {
  await db.transaction(async () => {
    await db.prepare('DELETE FROM bookings WHERE user_id = ?').run(userId);
    await db.prepare('DELETE FROM profile WHERE user_id = ?').run(userId);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    await db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  });
}

// Changing a password signs the account out everywhere and hands this browser a
// fresh session, so a stolen cookie stops working.
async function changeOwnPassword(input, session, ip) {
  return db.transaction(async () => {
    const current = String((input && input.currentPassword) || '');
    const next = String((input && input.newPassword) || '');
    const row = await db.prepare('SELECT password_hash AS hash FROM users WHERE id = ?').get(session.user.id);
    if (!row || !A.verifyPassword(current, row.hash)) {
      return { status: 400, body: { error: 'invalid_credentials', errors: { currentPassword: 'كلمة المرور الحالية غلط' } } };
    }
    const problem = A.validatePassword(next);
    if (problem) return { status: 400, body: { error: 'validation_failed', errors: { newPassword: problem } } };
    if (current === next) {
      return { status: 400, body: { error: 'validation_failed', errors: { newPassword: 'اختار كلمة مرور مختلفة عن القديمة' } } };
    }
    await db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?')
      .run(A.hashPassword(next), nowIso(), session.user.id);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(session.user.id);
    const fresh = await startSession(session.user.id);
    await audit(session.user.email, 'password_changed', `ip=${ip}`);
    return {
      status: 200,
      body: { ok: true, csrf: fresh.csrf, otherSessionsInvalidated: true },
      cookie: A.sessionCookie(fresh.id, { secure: SECURE_COOKIES })
    };
  });
}

async function deleteOwnAccount(input, user, ip) {
  return db.transaction(async () => {
    const password = String((input && input.password) || '');
    const row = await db.prepare('SELECT password_hash AS hash FROM users WHERE id = ?').get(user.id);
    if (!row || !A.verifyPassword(password, row.hash)) {
      return { status: 400, body: { error: 'invalid_credentials', errors: { password: 'كلمة المرور غلط' } } };
    }
    if (user.role === 'admin' && (await activeAdminCount()) <= 1) {
      return { status: 409, body: { error: 'last_admin', message: 'مش ممكن تحذف آخر حساب أدمن شغّال' } };
    }
    await deleteUserRows(user.id);
    await audit(user.email, 'account_deleted', `self id=${user.id} ip=${ip}`);
    return { status: 200, body: { ok: true }, clearCookie: true };
  });
}

// ---------- staff accounts (admin only) ----------
async function listUsers() {
  return (await db.prepare(`SELECT u.id, u.email, u.name, u.role, u.coach_id AS coachId, u.active,
      u.created_at AS createdAt, u.last_login_at AS lastLoginAt, u.password_changed_at AS passwordChangedAt,
      c.name AS coachName
    FROM users u LEFT JOIN coaches c ON c.id = u.coach_id
    ORDER BY CASE u.role WHEN 'admin' THEN 0 WHEN 'coach' THEN 1 ELSE 2 END, u.id`).all())
    .map((u) => ({ ...u, active: !!u.active }));
}

async function adminCreateUser(input, actor, ip) {
  return db.transaction(async () => {
    const errors = {};
    const email = String((input && input.email) || '').trim().toLowerCase();
    const name = V.cleanText(input && input.name, 60);
    const role = String((input && input.role) || '');
    if (!A.EMAIL_RE.test(email) || email.length > 120) errors.email = 'بريد إلكتروني غير صحيح';
    if (name.length < 3) errors.name = 'الاسم لازم 3 حروف على الأقل';
    if (!['coach', 'admin'].includes(role)) errors.role = 'الدور لازم يكون مدرب أو أدمن';

    let coachId = null;
    if (role === 'coach') {
      coachId = Number(input && input.coachId);
      if (!(await db.prepare('SELECT id FROM coaches WHERE id = ?').get(coachId))) errors.coachId = 'المدرب غير موجود';
      else if ((await db.prepare('SELECT id FROM users WHERE coach_id = ?').get(coachId))) errors.coachId = 'المدرب ده عنده حساب بالفعل';
    }

    let password = String((input && input.password) || '');
    let generated = null;
    if (password) {
      const problem = A.validatePassword(password);
      if (problem) errors.password = problem;
    } else {
      generated = A.generatePassword();
      password = generated;
    }
    if ((await db.prepare('SELECT id FROM users WHERE email = ?').get(email))) errors.email = 'البريد ده مستخدم بالفعل';
    if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };

    const ts = nowIso();
    const info = await db.prepare(`INSERT INTO users (email, password_hash, role, name, coach_id, active, password_changed_at, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(email, A.hashPassword(password), role, name, role === 'coach' ? coachId : null, ts, ts);
    await audit(actor, 'admin_user_created', `id=${info.lastInsertRowid} role=${role} ip=${ip}`);
    return { status: 201, body: { ok: true, id: Number(info.lastInsertRowid), generatedPassword: generated } };
  });
}

async function adminSetUserPassword(id, input, actor, ip) {
  return db.transaction(async () => {
    const user = await db.prepare('SELECT id, email FROM users WHERE id = ?').get(id);
    if (!user) return { status: 404, body: { error: 'not_found' } };
    let password = String((input && input.password) || '');
    let generated = null;
    if (password) {
      const problem = A.validatePassword(password);
      if (problem) return { status: 400, body: { error: 'validation_failed', errors: { password: problem } } };
    } else {
      generated = A.generatePassword();
      password = generated;
    }
    await db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?')
      .run(A.hashPassword(password), nowIso(), id);
    await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    await audit(actor, 'admin_password_reset', `id=${id} ip=${ip}`);
    return { status: 200, body: { ok: true, generatedPassword: generated, otherSessionsInvalidated: true } };
  });
}

async function adminSetUserActive(id, input, actor, ip) {
  return db.transaction(async () => {
    const user = await db.prepare('SELECT id, role, active FROM users WHERE id = ?').get(id);
    if (!user) return { status: 404, body: { error: 'not_found' } };
    const active = !!(input && input.active === true);
    if (!active && user.role === 'admin' && (await activeAdminCount()) <= 1) {
      return { status: 409, body: { error: 'last_admin', message: 'مش ممكن توقف آخر حساب أدمن شغّال' } };
    }
    await db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    if (!active) await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    await audit(actor, active ? 'admin_user_activated' : 'admin_user_deactivated', `id=${id} ip=${ip}`);
    return { status: 200, body: { ok: true, id, active } };
  });
}

async function adminDeleteUser(id, actor, ip) {
  return db.transaction(async () => {
    const user = await db.prepare('SELECT id, email, role FROM users WHERE id = ?').get(id);
    if (!user) return { status: 404, body: { error: 'not_found' } };
    if (user.role === 'admin' && (await activeAdminCount()) <= 1) {
      return { status: 409, body: { error: 'last_admin', message: 'مش ممكن تحذف آخر حساب أدمن شغّال' } };
    }
    await deleteUserRows(id);
    await audit(actor, 'admin_user_deleted', `id=${id} email=${user.email} ip=${ip}`);
    return { status: 200, body: { ok: true } };
  });
}

// ---------- editing existing records ----------
async function adminUpdateClub(id, input, actor) {
  const row = await db.prepare('SELECT id, name, area, pool_type AS poolType, features FROM clubs WHERE id = ?').get(id);
  if (!row) return { status: 404, body: { error: 'not_found' } };
  const errors = {};
  const name = input.name === undefined ? row.name : V.cleanText(input.name, 80);
  const area = input.area === undefined ? row.area : V.cleanText(input.area, 60);
  const poolType = input.poolType === undefined ? row.poolType : V.cleanText(input.poolType, 120);
  const features = input.features === undefined ? row.features : V.cleanText(input.features, 300);
  if (name.length < 3) errors.name = 'اسم النادي مطلوب';
  if (area.length < 2) errors.area = 'المنطقة مطلوبة';
  if (poolType.length < 3) errors.poolType = 'نوع المسبح مطلوب';
  if (name !== row.name && (await db.prepare('SELECT id FROM clubs WHERE name = ?').get(name))) errors.name = 'الاسم مستخدم لنادي تاني';
  if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };
  await db.prepare('UPDATE clubs SET name = ?, area = ?, pool_type = ?, features = ? WHERE id = ?')
    .run(name, area, poolType, features, id);
  await audit(actor, 'admin_club_updated', `id=${id}`);
  return { status: 200, body: { ok: true, id } };
}

async function adminUpdateCoach(id, input, actor) {
  const row = await db.prepare(`SELECT id, club_id AS clubId, name, specialty, level, experience_years AS experience,
      price_per_session AS pricePerSession, bio, active FROM coaches WHERE id = ?`).get(id);
  if (!row) return { status: 404, body: { error: 'not_found' } };
  const errors = {};
  const name = input.name === undefined ? row.name : V.cleanText(input.name, 60);
  const specialty = input.specialty === undefined ? row.specialty : V.cleanText(input.specialty, 60);
  const level = input.level === undefined ? row.level : V.cleanText(input.level, 20);
  const bio = input.bio === undefined ? row.bio : V.cleanText(input.bio, 400);
  const experience = input.experience === undefined ? row.experience : Number(input.experience);
  const price = input.pricePerSession === undefined ? row.pricePerSession : Number(input.pricePerSession);
  const clubId = input.clubId === undefined ? row.clubId : Number(input.clubId);
  const active = input.active === undefined ? !!row.active : input.active === true;

  if (name.length < 3) errors.name = 'اسم المدرب مطلوب';
  if (!specialty) errors.specialty = 'التخصص مطلوب';
  if (!V.LEVELS.includes(level)) errors.level = 'المستوى غير معروف';
  if (!Number.isInteger(experience) || experience < 0 || experience > 60) errors.experience = 'سنوات الخبرة غير صحيحة';
  if (!Number.isInteger(price) || price < 50 || price > 5000) errors.pricePerSession = 'السعر بين 50 و 5000';
  if (bio.length < 10) errors.bio = 'نبذة قصيرة جداً';
  if (!(await db.prepare('SELECT id FROM clubs WHERE id = ?').get(clubId))) errors.clubId = 'النادي غير موجود';
  if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };

  await db.prepare(`UPDATE coaches SET club_id = ?, name = ?, specialty = ?, level = ?, experience_years = ?,
    price_per_session = ?, bio = ?, active = ? WHERE id = ?`)
    .run(clubId, name, specialty, level, experience, price, bio, active ? 1 : 0, id);
  await audit(actor, 'admin_coach_updated', `id=${id} active=${active}`);
  return { status: 200, body: { ok: true, id, active } };
}

async function adminUpdatePackage(id, input, actor) {
  const row = await db.prepare('SELECT id, title, sessions, price, tag, active FROM packages WHERE id = ?').get(id);
  if (!row) return { status: 404, body: { error: 'not_found' } };
  const errors = {};
  const title = input.title === undefined ? row.title : V.cleanText(input.title, 60);
  const tag = input.tag === undefined ? row.tag : V.cleanText(input.tag, 30);
  const sessions = input.sessions === undefined ? row.sessions : Number(input.sessions);
  const price = input.price === undefined ? row.price : Number(input.price);
  const active = input.active === undefined ? !!row.active : input.active === true;
  if (title.length < 3) errors.title = 'عنوان الباقة مطلوب';
  if (!Number.isInteger(sessions) || sessions < 1 || sessions > 60) errors.sessions = 'عدد الحصص غير صحيح';
  if (!Number.isInteger(price) || price < 1 || price > 100000) errors.price = 'السعر غير صحيح';
  if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };
  await db.prepare('UPDATE packages SET title = ?, sessions = ?, price = ?, tag = ?, active = ? WHERE id = ?')
    .run(title, sessions, price, tag, active ? 1 : 0, id);
  await audit(actor, 'admin_package_updated', `id=${id}`);
  return { status: 200, body: { ok: true, id, active } };
}

async function adminUpdateSlot(id, input, actor) {
  const row = await db.prepare('SELECT id, weekday, time_label AS timeLabel, capacity, active FROM slots WHERE id = ?').get(id);
  if (!row) return { status: 404, body: { error: 'not_found' } };
  const errors = {};
  const weekday = input.weekday === undefined ? row.weekday : Number(input.weekday);
  const timeLabel = input.timeLabel === undefined ? row.timeLabel : V.cleanText(input.timeLabel, 40);
  const capacity = input.capacity === undefined ? row.capacity : Number(input.capacity);
  const active = input.active === undefined ? !!row.active : input.active === true;
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) errors.weekday = 'اليوم غير صحيح';
  if (timeLabel.length < 3) errors.timeLabel = 'وقت الحصة مطلوب';
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 50) errors.capacity = 'السعة بين 1 و 50';
  if (Object.keys(errors).length) return { status: 400, body: { error: 'validation_failed', errors } };
  await db.prepare('UPDATE slots SET weekday = ?, time_label = ?, capacity = ?, active = ? WHERE id = ?')
    .run(weekday, timeLabel, capacity, active ? 1 : 0, id);
  await audit(actor, 'admin_slot_updated', `id=${id}`);
  return { status: 200, body: { ok: true, id, active } };
}

// ---------- static ----------
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!target.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      sendJson(res, 404, { error: 'not_found', path: rel });
      return;
    }
    const ext = path.extname(target).toLowerCase();
    securityHeaders(res);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-store' : rel === '/sw.js' ? 'no-cache' : 'public, max-age=300'
    });
    fs.createReadStream(target).pipe(res);
  });
}

// ---------- router ----------
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  try {
    if (method === 'GET' && pathname === '/healthz') {
      await ready;
      return sendJson(res, 200, { ok: true });
    }
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveStatic(req, res, pathname);
    }

    await ready;

    if (method === 'GET' && pathname === '/api/health') {
      if (!CONFIG.demoAccounts) {
        await db.prepare('SELECT 1 AS ok').get();
        return sendJson(res, 200, { ok: true, demoAccounts: false, ...(CONFIG.seedCatalog ? { demoCatalog: true } : {}) });
      }
      const counts = await db.prepare(`SELECT (SELECT COUNT(*) FROM clubs) AS clubs,
        (SELECT COUNT(*) FROM coaches) AS coaches,
        (SELECT COUNT(*) FROM packages) AS packages,
        (SELECT COUNT(*) FROM slots) AS slots,
        (SELECT COUNT(*) FROM bookings) AS bookings,
        (SELECT COUNT(*) FROM users) AS users`).get();
      return sendJson(res, 200, { ok: true, db: path.basename(DB_PATH), today: today(), counts, demoAccounts: true });
    }

    // Auth endpoints are the only unauthenticated writes.
    if (method === 'POST' && pathname === '/api/auth/register') return await register(await readJsonBody(req), req, res, ip);
    if (method === 'POST' && pathname === '/api/auth/login') return await login(await readJsonBody(req), req, res, ip);

    const session = await currentSession(req);

    if (method === 'GET' && pathname === '/api/auth/me') {
      if (!session) return sendJson(res, 401, { error: 'unauthenticated' });
      return sendJson(res, 200, { user: publicUser(session.user), csrf: session.csrf, today: today() });
    }
    if (method === 'POST' && pathname === '/api/auth/logout') {
      if (session) {
        if (!csrfOk(req, session)) return sendJson(res, 403, { error: 'csrf_failed' });
        await db.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);
        await audit(session.user.email, 'logout', `ip=${ip}`);
      }
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': A.clearCookie() });
    }

    if (!session) return sendJson(res, 401, { error: 'unauthenticated', message: 'لازم تسجل الدخول الأول' });

    // CSRF: every state-changing call must carry the session token.
    if (MUTATING.has(method) && !csrfOk(req, session)) {
      return sendJson(res, 403, { error: 'csrf_failed', message: 'الطلب مرفوض: تحقق CSRF ناقص' });
    }

    const user = session.user;

    if (method === 'POST' && pathname === '/api/auth/password') {
      const out = await changeOwnPassword(await readJsonBody(req), session, ip);
      return sendJson(res, out.status, out.body, out.cookie ? { 'Set-Cookie': out.cookie } : undefined);
    }

    if (method === 'DELETE' && pathname === '/api/auth/account') {
      const out = await deleteOwnAccount(await readJsonBody(req), user, ip);
      return sendJson(res, out.status, out.body, out.clearCookie ? { 'Set-Cookie': A.clearCookie() } : undefined);
    }

    if (method === 'GET' && pathname === '/api/bootstrap') {
      const [coaches, clubs, bookings, guardianThreads, profile, stats] = await Promise.all([
        listCoaches(user), listClubs(), listBookings(user), threads.linkedFor(user), getProfile(user.id), statsFor(user)
      ]);
      return sendJson(res, 200, {
        meta: {
          consentVersion: V.CONSENT_VERSION,
          minAge: V.MIN_AGE,
          maxNotes: V.MAX_NOTES,
          maxMessage: MAX_MESSAGE,
          today: today(),
          levels: V.LEVELS,
          dayNames: V.DAY_NAMES,
          ...(CONFIG.demoAccounts ? { demoPassword: DEMO_PASSWORD } : {}),
          secureCookies: SECURE_COOKIES,
          devTools: DEV_TOOLS,
          passwordPolicy: { min: A.MIN_PASSWORD, needsLetter: true, needsDigit: true },
          roles: ['swimmer', 'coach', 'admin'],
          environment: CONFIG.nodeEnv,
          demoAccounts: CONFIG.demoAccounts,
          consent: CONSENT.payload()
        },
        user: publicUser(user),
        csrf: session.csrf,
        clubs, coaches, bookings, guardianThreads, profile, stats
      });
    }

    if (method === 'GET' && pathname === '/api/consent') {
      return sendJson(res, 200, { consent: CONSENT.payload() });
    }

    if (method === 'GET' && pathname === '/api/notifications') {
      const feed = await notifications.feed(session, url.searchParams.get('before'));
      return feed ? sendJson(res, 200, feed) : sendJson(res, 400, { error: 'invalid_cursor' });
    }
    if (method === 'POST' && pathname === '/api/notifications/read') {
      const body = await readJsonBody(req);
      if (body.all !== true && (!Number.isSafeInteger(body.id) || body.id < 1)) return sendJson(res, 400, { error: 'invalid_notification' });
      await notifications.markRead(user.id, body.all === true ? null : body.id);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/notifications/subscription' && ['PUT', 'DELETE'].includes(method)) {
      if (rateLimited(`push-subscription|${user.id}`, 15, 60 * 1000)) return sendJson(res, 429, { error: 'rate_limited' });
      if (method === 'DELETE') {
        await notifications.unsubscribe(session);
        return sendJson(res, 200, { ok: true });
      }
      const status = await notifications.subscribe(session, await readJsonBody(req));
      return sendJson(res, status, status === 200 ? { ok: true } : { error: status === 503 ? 'push_not_configured' : 'invalid_subscription' });
    }

    if (method === 'GET' && pathname === '/api/coaches') return sendJson(res, 200, { coaches: await listCoaches(user) });
    if (method === 'GET' && pathname === '/api/clubs') return sendJson(res, 200, { clubs: await listClubs() });
    if (method === 'GET' && pathname === '/api/bookings') return sendJson(res, 200, { bookings: await listBookings(user) });
    if (method === 'GET' && pathname === '/api/profile') return sendJson(res, 200, { profile: await getProfile(user.id) });

    if (method === 'GET' && pathname === '/api/availability') {
      const coachId = Number(url.searchParams.get('coachId'));
      const weeks = Math.min(8, Math.max(1, Number(url.searchParams.get('weeks') || 4)));
      if (!Number.isInteger(coachId)) return sendJson(res, 400, { error: 'coachId مطلوب' });
      const data = await availabilityFor(coachId, weeks);
      if (!data) return sendJson(res, 404, { error: 'not_found' });
      return sendJson(res, 200, { coachId, availability: data });
    }

    if (method === 'POST' && pathname === '/api/bookings') {
      if (user.role !== 'swimmer') return sendJson(res, 403, { error: 'forbidden', message: 'الحجز متاح لحساب سباح فقط' });
      if (rateLimited(`booking|${ip}`, 30, 5 * 60 * 1000)) return sendJson(res, 429, { error: 'rate_limited' });
      const out = await createBooking(await readJsonBody(req), user, ip);
      return sendJson(res, out.status, out.body);
    }

    const threadMatch = /^\/api\/bookings\/(\d+)\/messages$/.exec(pathname);
    if (threadMatch && (method === 'GET' || method === 'POST')) {
      const id = Number(threadMatch[1]);
      if (!Number.isSafeInteger(id) || id < 1) return sendJson(res, 404, { error: 'not_found' });
      if (method === 'POST' && rateLimited(`message|${user.id}`, 40, 60 * 1000)) {
        return sendJson(res, 429, { error: 'rate_limited', message: 'استنى شوية قبل ما تبعت رسائل تانية.' });
      }
      const out = method === 'GET' ? await threads.read(id, user, url.searchParams.get('before'))
        : await threads.post(id, user, await readJsonBody(req));
      return sendJson(res, out.status, out.body);
    }

    const consentMatch = /^\/api\/bookings\/(\d+)\/message-consent$/.exec(pathname);
    if (method === 'POST' && consentMatch) {
      const out = await threads.renewConsent(Number(consentMatch[1]), user, await readJsonBody(req));
      return sendJson(res, out.status, out.body);
    }

    const cancelMatch = /^\/api\/bookings\/(\d+)\/cancel$/.exec(pathname);
    if (method === 'POST' && cancelMatch) {
      const out = await cancelBooking(Number(cancelMatch[1]), user, ip);
      return sendJson(res, out.status, out.body);
    }

    const deleteMatch = /^\/api\/bookings\/(\d+)$/.exec(pathname);
    if (method === 'DELETE' && deleteMatch) {
      const out = await deleteBooking(Number(deleteMatch[1]), user, ip);
      return sendJson(res, out.status, out.body);
    }

    if (method === 'DELETE' && pathname === '/api/me/data') {
      const out = await deleteMyData(user, ip);
      return sendJson(res, out.status, out.body);
    }

    if (method === 'PUT' && pathname === '/api/profile') {
      if (rateLimited(`profile|${ip}`, 30, 5 * 60 * 1000)) return sendJson(res, 429, { error: 'rate_limited' });
      const out = await saveProfile(await readJsonBody(req), user, ip);
      return sendJson(res, out.status, out.body);
    }

    if (pathname.startsWith('/api/admin/')) {
      if (user.role !== 'admin') return sendJson(res, 403, { error: 'forbidden', message: 'الإضافة للأدمن بس' });

      const guardianMatch = /^\/api\/admin\/bookings\/(\d+)\/guardian$/.exec(pathname);
      if (guardianMatch && (method === 'PUT' || method === 'DELETE')) {
        const out = await threads.setGuardian(Number(guardianMatch[1]), user, method === 'PUT' ? await readJsonBody(req) : null, method === 'DELETE');
        return sendJson(res, out.status, out.body);
      }
      if (method === 'GET' && pathname === '/api/admin/users') {
        return sendJson(res, 200, { users: await listUsers() });
      }
      if (method === 'POST' && pathname === '/api/admin/users') {
        const out = await adminCreateUser(await readJsonBody(req), user.email, ip);
        return sendJson(res, out.status, out.body);
      }
      const pwMatch = /^\/api\/admin\/users\/(\d+)\/password$/.exec(pathname);
      if (method === 'POST' && pwMatch) {
        const out = await adminSetUserPassword(Number(pwMatch[1]), await readJsonBody(req), user.email, ip);
        return sendJson(res, out.status, out.body);
      }
      const activeMatch = /^\/api\/admin\/users\/(\d+)\/active$/.exec(pathname);
      if (method === 'POST' && activeMatch) {
        const out = await adminSetUserActive(Number(activeMatch[1]), await readJsonBody(req), user.email, ip);
        return sendJson(res, out.status, out.body);
      }
      const userMatch = /^\/api\/admin\/users\/(\d+)$/.exec(pathname);
      if (method === 'DELETE' && userMatch) {
        const out = await adminDeleteUser(Number(userMatch[1]), user.email, ip);
        return sendJson(res, out.status, out.body);
      }
      if (method === 'POST' && pathname === '/api/admin/clubs') {
        const out = await adminCreateClub(await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }
      if (method === 'POST' && pathname === '/api/admin/coaches') {
        const out = await adminCreateCoach(await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }
      if (method === 'POST' && pathname === '/api/admin/packages') {
        const out = await adminCreatePackage(await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }
      if (method === 'POST' && pathname === '/api/admin/slots') {
        const out = await adminCreateSlot(await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }

      if (method === 'GET' && pathname === '/api/admin/export') {
        return sendJson(res, 200, { data: await IMPORTER.exportData(db) });
      }

      if (method === 'POST' && pathname === '/api/admin/import') {
        const body = await readJsonBody(req);
        const mode = body.mode === 'apply' ? 'apply' : 'dry-run';
        if (mode === 'apply') {
          const out = await IMPORTER.applyImport(db, body.data);
          await audit(user.email, 'admin_import', `applied=${out.applied} ok=${out.ok}`);
          return sendJson(res, out.applied ? 200 : 400, out);
        }
        const out = await IMPORTER.preview(db, body.data);
        return sendJson(res, out.fatal ? 400 : 200, out);
      }

      const clubMatch = /^\/api\/admin\/clubs\/(\d+)$/.exec(pathname);
      if (method === 'PATCH' && clubMatch) {
        const out = await adminUpdateClub(Number(clubMatch[1]), await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }
      const coachMatch = /^\/api\/admin\/coaches\/(\d+)$/.exec(pathname);
      if (method === 'PATCH' && coachMatch) {
        const out = await adminUpdateCoach(Number(coachMatch[1]), await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }
      const packageMatch = /^\/api\/admin\/packages\/(\d+)$/.exec(pathname);
      if (method === 'PATCH' && packageMatch) {
        const out = await adminUpdatePackage(Number(packageMatch[1]), await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }
      const slotMatch = /^\/api\/admin\/slots\/(\d+)$/.exec(pathname);
      if (method === 'PATCH' && slotMatch) {
        const out = await adminUpdateSlot(Number(slotMatch[1]), await readJsonBody(req), user.email);
        return sendJson(res, out.status, out.body);
      }

      return sendJson(res, 404, { error: 'not_found' });
    }

    return sendJson(res, 404, { error: 'not_found', path: pathname });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('request failed', pathname, err.code || err.name);
    return sendJson(res, status, { error: status >= 500 ? 'server_error' : (err.message || 'request_error') });
  }
});

if (require.main === module) {
  ready.then(() => {
    if (push) {
      notifications.kick();
      server.once('close', notifications.stop);
    }
    server.listen(PORT, HOST, () => {
      console.log(`AquaMatch listening on ${HOST}:${PORT} (${db.kind})`);
      if (CONFIG.demoAccounts) console.log(`Local demo accounts enabled. Password: ${DEMO_PASSWORD}`);
    });
  }).catch((error) => {
    console.error('AquaMatch startup failed:', error.code || error.name);
    if (/^(?:Invalid first admin|First admin email|Unsupported PostgreSQL)/.test(error.message)) console.error(error.message);
    process.exitCode = 1;
    return db.close();
  });
}

module.exports = { server, db: db.raw || db, storage: db, ready, today };
