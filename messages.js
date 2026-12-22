'use strict';

const { filterContacts } = require('./contact-filter');
const CONSENT = require('./consent');
const { ageOn } = require('./validation');

const MAX_MESSAGE = 1200;
const PAGE_SIZE = 50;
const fail = (status, error, message) => ({ status, body: { error, message } });
const success = (body, status = 200) => ({ status, body });

function createMessages(db, { today, nowIso, audit, notifications }) {
  const find = db.prepare(`SELECT b.id, b.public_ref AS ref, b.user_id, b.coach_id, b.status,
    b.swimmer_name AS swimmerName, b.swimmer_dob AS dob, b.is_minor, b.guardian_consent,
    b.consent_version, co.name AS coachName, g.user_id AS guardianId, u.email AS guardianEmail
    FROM bookings b JOIN coaches co ON b.coach_id = co.id
    LEFT JOIN booking_guardians g ON g.booking_id = b.id LEFT JOIN users u ON u.id = g.user_id WHERE b.id = ?`);
  const linked = db.prepare(`SELECT b.id, b.public_ref AS ref, b.swimmer_name AS swimmerName,
    b.swimmer_dob AS dob, b.is_minor, b.status, co.name AS coachName
    FROM booking_guardians g JOIN bookings b ON b.id = g.booking_id JOIN coaches co ON co.id = b.coach_id
    WHERE g.user_id = ? ORDER BY b.created_at DESC, b.id DESC`);
  const page = db.prepare(`SELECT id, sender_role AS senderRole, body, created_at AS createdAt
    FROM booking_messages WHERE booking_id = ? AND id < ? ORDER BY id DESC LIMIT ?`);
  const insert = db.prepare('INSERT INTO booking_messages (booking_id, sender_role, body, created_at) VALUES (?, ?, ?, ?)');
  const isMinor = (row) => {
    const age = ageOn(row.dob, today());
    return Boolean(row.is_minor) && age !== null && age < 18;
  };
  const needsConsent = (row) => Boolean(row.is_minor) && (!row.guardian_consent || !CONSENT.MESSAGING_CONSENT_VERSIONS.includes(row.consent_version));
  const summary = (row) => ({ id: row.id, ref: row.ref, status: row.status,
    swimmerName: filterContacts(row.swimmerName), coachName: filterContacts(row.coachName), isMinor: isMinor(row) });
  const missing = () => fail(404, 'not_found', 'المحادثة مش متاحة للحساب ده.');
  const permission = (user, row) => {
    if (!row) return null;
    if (user.role === 'admin') return 'admin';
    if (user.role === 'coach' && user.coachId === row.coach_id) return 'coach';
    if (user.role === 'swimmer' && user.id === row.user_id) return 'swimmer';
    if (user.role === 'swimmer' && isMinor(row) && user.id === row.guardianId) return 'guardian';
    return null;
  };

  return {
    async linkedFor(user) {
      return user.role === 'swimmer' ? (await linked.all(user.id)).filter(isMinor).map(summary) : [];
    },
    async read(id, user, cursor) {
      const row = await find.get(id);
      const viewerRole = permission(user, row);
      if (!viewerRole) return missing();
      if (cursor !== null && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) < 1)) {
        return fail(400, 'invalid_cursor', 'تعذّر فتح الرسائل الأقدم.');
      }
      const rows = await page.all(id, cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor), PAGE_SIZE + 1);
      const older = rows.length > PAGE_SIZE;
      const messages = rows.slice(0, PAGE_SIZE).reverse();
      const pendingConsent = needsConsent(row);
      return success({
        booking: summary(row), viewerRole, messages, before: older ? messages[0].id : null,
        pendingConsent,
        canConsent: pendingConsent && viewerRole === 'swimmer' && row.status === 'confirmed',
        canPost: viewerRole !== 'admin' && !pendingConsent && row.status === 'confirmed',
        ...(viewerRole === 'admin' ? { guardianEmail: row.guardianEmail || '' } : {})
      });
    },
    async post(id, user, input) {
      const outcome = await db.transaction(async () => {
        const row = await find.get(id);
        const senderRole = permission(user, row);
        if (!senderRole) return missing();
        if (senderRole === 'admin') return fail(403, 'read_only', 'حساب الإدارة للقراءة فقط.');
        if (row.status !== 'confirmed') return fail(409, 'booking_cancelled', 'الحجز ملغي. الرسائل القديمة متاحة للقراءة فقط.');
        if (needsConsent(row)) return fail(409, 'guardian_consent_required', 'يلزم تحديث موافقة ولي الأمر الأول.');
        const text = typeof input?.text === 'string' ? input.text.trim() : '';
        if (!text || text.length > MAX_MESSAGE) return fail(400, 'invalid_message', `اكتب رسالة من 1 إلى ${MAX_MESSAGE} حرف.`);
        const body = filterContacts(text).trim();
        if (!body || body.length > 2000) return fail(400, 'invalid_message', 'اكتب رسالة أقصر ومن غير بيانات تواصل.');
        const createdAt = nowIso();
        const saved = await insert.run(id, senderRole, body, createdAt);
        await notifications.message(row, senderRole, createdAt);
        return success({ message: { id: Number(saved.lastInsertRowid), senderRole, body, createdAt }, filtered: body !== text }, 201);
      });
      if (outcome.status === 201) notifications.kick();
      return outcome;
    },
    async renewConsent(id, user, input) {
      const row = await find.get(id);
      if (permission(user, row) !== 'swimmer') return missing();
      if (!row.is_minor || row.status !== 'confirmed' || input?.checked !== true || input?.version !== CONSENT.CONSENT_VERSION) {
        return fail(400, 'consent_required', 'راجع نص الموافقة الحالي ووافق عليه بصفتك ولي الأمر.');
      }
      if (needsConsent(row)) {
        await db.prepare('UPDATE bookings SET guardian_consent = 1, consent_version = ?, consent_retention_months = ?, updated_at = ? WHERE id = ?')
          .run(CONSENT.CONSENT_VERSION, CONSENT.retentionMonths(), nowIso(), id);
        await audit(user.email, 'booking_consent_renewed', `booking=${id} version=${CONSENT.CONSENT_VERSION}`);
      }
      return success({ ok: true });
    },
    async setGuardian(id, user, input, remove = false) {
      const outcome = await db.transaction(async () => {
        if (user.role !== 'admin') return fail(403, 'forbidden', 'ربط حساب ولي الأمر للإدارة فقط.');
        const row = await find.get(id);
        if (!row) return missing();
        if (remove) {
          await db.prepare('DELETE FROM booking_guardians WHERE booking_id = ?').run(id);
          if (row.guardianId) await notifications.unlinkGuardian(id, row.guardianId);
          if (row.guardianId) await audit(user.email, 'booking_guardian_removed', `booking=${id} user=${row.guardianId}`);
          return success({ ok: true });
        }
        if (!isMinor(row) || needsConsent(row)) return fail(409, 'guardian_not_eligible', 'الربط متاح لحجز قاصر بموافقة سارية لولي الأمر.');
        if (input?.verified !== true) return fail(400, 'guardian_verification_required', 'اتحقق من هوية ولي الأمر وملكية الحساب قبل الربط.');
        const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
        const account = await db.prepare("SELECT id FROM users WHERE email = ? AND active = 1 AND role = 'swimmer'").get(email);
        if (!account || account.id === row.user_id) return fail(400, 'guardian_account_invalid', 'اختار حساب منفصل ومفعّل لولي الأمر.');
        if (row.guardianId && row.guardianId !== account.id) return fail(409, 'guardian_already_linked', 'شيل الربط الحالي قبل ربط حساب مختلف.');
        if (!row.guardianId) {
          await db.prepare('INSERT INTO booking_guardians (booking_id, user_id) VALUES (?, ?)').run(id, account.id);
          await notifications.guardianLinked(id, account.id);
        }
        if (!row.guardianId) await audit(user.email, 'booking_guardian_linked', `booking=${id} user=${account.id}`);
        return success({ ok: true });
      });
      if (!remove && outcome.status === 200) notifications.kick();
      return outcome;
    }
  };
}

module.exports = { createMessages, MAX_MESSAGE };
