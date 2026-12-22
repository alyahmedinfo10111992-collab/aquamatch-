'use strict';
// Pure validation helpers. No I/O, no DOM. Every rule the brief requires is
// enforced here so the HTTP layer and the tests share one implementation.

const EG_PHONE = /^01[0125][0-9]{8}$/;
const MIN_AGE = 4;
const MAX_AGE = 100;
const MAX_NOTES = 500;
const { CONSENT_VERSION } = require('./consent');
const LEVELS = ['مبتدئ', 'متوسط', 'متقدم', 'بطولات'];
const DAY_NAMES = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function stripControl(value) {
  return String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  let out = stripControl(value).replace(/\s+/g, ' ').trim();
  if (typeof maxLen === 'number' && out.length > maxLen) out = out.slice(0, maxLen);
  return out;
}

// "Today" in the user's timezone, as YYYY-MM-DD. Age and date rules must not
// flip a day early or late because the server runs in UTC.
function todayIn(timeZone = 'Africa/Cairo', now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);
}

function parseIsoDate(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}

function ageOn(dob, today) {
  const birth = parseIsoDate(dob);
  const ref = parseIsoDate(today);
  if (!birth || !ref) return null;
  let age = ref.y - birth.y;
  if (ref.m < birth.m || (ref.m === birth.m && ref.d < birth.d)) age -= 1;
  return age;
}

function weekdayOf(isoDate) {
  const p = parseIsoDate(isoDate);
  if (!p) return null;
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
}

function addDays(isoDate, days) {
  const p = parseIsoDate(isoDate);
  if (!p) return null;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

// Weekly recurrence: a package of N sessions occupies N dates on the slot weekday.
function scheduleDates(startDate, count) {
  const p = parseIsoDate(startDate);
  if (!p || !Number.isInteger(count) || count < 1) return [];
  const out = [];
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d));
  for (let i = 0; i < count; i++) {
    out.push(dt.toISOString().slice(0, 10));
    dt.setUTCDate(dt.getUTCDate() + 7);
  }
  return out;
}

function normalizePhone(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/[\s\-().]/g, '');
  if (s.startsWith('+20')) s = '0' + s.slice(3);
  else if (s.startsWith('0020')) s = '0' + s.slice(4);
  else if (s.startsWith('20') && s.length === 12) s = '0' + s.slice(2);
  return s;
}

function isValidPhone(raw) {
  return EG_PHONE.test(normalizePhone(raw));
}

function validateProfile(input, today) {
  const errors = {};
  const src = input && typeof input === 'object' ? input : {};
  const name = cleanText(src.name, 60);
  if (name.length < 3) errors.name = 'الاسم لازم يكون 3 حروف على الأقل';

  const dob = cleanText(src.dob, 10);
  const age = ageOn(dob, today);
  if (!dob) errors.dob = 'تاريخ الميلاد مطلوب';
  else if (age === null) errors.dob = 'صيغة تاريخ الميلاد غير صحيحة';
  else if (parseIsoDate(dob) && dob > today) errors.dob = 'تاريخ الميلاد في المستقبل';
  else if (age < MIN_AGE) errors.dob = `الحد الأدنى للعمر ${MIN_AGE} سنوات`;
  else if (age > MAX_AGE) errors.dob = 'تاريخ الميلاد غير منطقي';

  const level = cleanText(src.level, 20) || 'مبتدئ';
  if (!LEVELS.includes(level)) errors.level = 'المستوى غير معروف';

  const isMinor = age !== null && age < 18;
  let phone = '';
  let guardianName = '';
  let guardianPhone = '';
  let guardianConsent = false;

  if (isMinor) {
    guardianName = cleanText(src.guardianName, 60);
    if (guardianName.length < 3) errors.guardianName = 'اسم ولي الأمر مطلوب للقُصّر';
    guardianPhone = normalizePhone(src.guardianPhone);
    if (!EG_PHONE.test(guardianPhone)) errors.guardianPhone = 'رقم ولي أمر مصري غير صحيح (11 رقم)';
    if (src.guardianConsent !== true) errors.guardianConsent = 'موافقة ولي الأمر مطلوبة للقُصّر';
    guardianConsent = src.guardianConsent === true;
  } else if (age !== null) {
    phone = normalizePhone(src.phone);
    if (!EG_PHONE.test(phone)) errors.phone = 'رقم هاتف مصري غير صحيح (11 رقم)';
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    value: {
      name,
      dob,
      age,
      isMinor,
      level,
      phone,
      guardianName,
      guardianPhone,
      guardianConsent,
      consentVersion: isMinor ? CONSENT_VERSION : null
    }
  };
}

function validateBooking(input, ctx) {
  const errors = {};
  const src = input && typeof input === 'object' ? input : {};
  const { coach, pkg, slot, today, maxDaysAhead = 120 } = ctx;

  if (!coach) errors.coachId = 'المدرب غير موجود';
  if (coach && !pkg) errors.packageId = 'الباقة غير موجودة لهذا المدرب';
  if (coach && !slot) errors.slotId = 'الموعد غير موجود لهذا المدرب';

  const swimmerName = cleanText(src.swimmerName, 60);
  if (swimmerName.length < 3) errors.swimmerName = 'اسم السباح لازم يكون 3 حروف على الأقل';

  const swimmerDob = cleanText(src.swimmerDob, 10);
  const age = ageOn(swimmerDob, today);
  if (!swimmerDob) errors.swimmerDob = 'تاريخ ميلاد السباح مطلوب';
  else if (age === null) errors.swimmerDob = 'صيغة تاريخ الميلاد غير صحيحة';
  else if (swimmerDob > today) errors.swimmerDob = 'تاريخ الميلاد في المستقبل';
  else if (age < MIN_AGE) errors.swimmerDob = `الحد الأدنى لعمر السباح ${MIN_AGE} سنوات`;
  else if (age > MAX_AGE) errors.swimmerDob = 'تاريخ الميلاد غير منطقي';

  const isMinor = age !== null && age < 18;
  let guardianName = '';
  let guardianPhone = '';
  let guardianConsent = false;
  if (isMinor) {
    guardianName = cleanText(src.guardianName, 60);
    if (guardianName.length < 3) errors.guardianName = 'اسم ولي الأمر مطلوب للسباح القاصر';
    guardianPhone = normalizePhone(src.guardianPhone);
    if (!EG_PHONE.test(guardianPhone)) errors.guardianPhone = 'رقم ولي أمر مصري غير صحيح (11 رقم)';
    if (src.guardianConsent !== true) errors.guardianConsent = 'موافقة ولي الأمر مطلوبة للسباح القاصر';
    guardianConsent = src.guardianConsent === true;
  }

  const contactPhone = normalizePhone(src.contactPhone);
  if (contactPhone && !EG_PHONE.test(contactPhone)) errors.contactPhone = 'رقم تواصل غير صحيح';

  const notes = cleanText(src.notes, MAX_NOTES);
  if (typeof src.notes === 'string' && stripControl(src.notes).trim().length > MAX_NOTES) {
    errors.notes = `الملاحظات أطول من ${MAX_NOTES} حرف`;
  }

  const startDate = cleanText(src.startDate, 10);
  const sessionsCount = pkg ? pkg.sessions : 0;
  if (!parseIsoDate(startDate)) {
    errors.startDate = 'تاريخ أول حصة مطلوب بصيغة YYYY-MM-DD';
  } else if (slot) {
    if (startDate < today) errors.startDate = 'التاريخ في الماضي';
    else if (weekdayOf(startDate) !== slot.weekday) {
      errors.startDate = `اليوم المختار مش ${DAY_NAMES[slot.weekday]}، اختر تاريخ يطابق الموعد`;
    } else {
      const dates = scheduleDates(startDate, sessionsCount);
      const last = dates[dates.length - 1];
      if (last && last > addDays(today, maxDaysAhead)) {
        errors.startDate = `الباقة دي بتاخد ${sessionsCount} أسابيع، فآخر حصة تتعدى ${maxDaysAhead} يوم قدام`;
      }
    }
  }

  return {
    ok: Object.keys(errors).length === 0,
    errors,
    value: {
      coachId: coach ? coach.id : null,
      packageId: pkg ? pkg.id : null,
      slotId: slot ? slot.id : null,
      startDate,
      sessionsCount,
      schedule: scheduleDates(startDate, sessionsCount),
      swimmerName,
      swimmerDob,
      swimmerAge: age,
      isMinor,
      guardianName,
      guardianPhone,
      guardianConsent,
      consentVersion: isMinor ? CONSENT_VERSION : null,
      contactPhone,
      notes,
      // Price always comes from the stored package, never from the request.
      totalPrice: pkg ? pkg.price : 0
    }
  };
}

module.exports = {
  MIN_AGE, MAX_AGE, MAX_NOTES, CONSENT_VERSION, LEVELS, DAY_NAMES, EG_PHONE,
  cleanText, stripControl, todayIn, parseIsoDate, ageOn, weekdayOf, addDays, scheduleDates,
  normalizePhone, isValidPhone, validateProfile, validateBooking
};
