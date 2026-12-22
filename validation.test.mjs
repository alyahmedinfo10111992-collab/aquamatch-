import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const V = require('../src/validation.js');

const TODAY = '2026-12-15';

test('age is computed on the Cairo date, not the birthday edge', () => {
  assert.equal(V.ageOn('2008-12-15', TODAY), 18);
  assert.equal(V.ageOn('2008-12-16', TODAY), 17);
  assert.equal(V.ageOn('2022-12-15', TODAY), 4);
  assert.equal(V.ageOn('2022-12-16', TODAY), 3);
});

test('impossible dates are rejected', () => {
  assert.equal(V.ageOn('2023-02-30', TODAY), null);
  assert.equal(V.ageOn('15/12/2000', TODAY), null);
  assert.equal(V.parseIsoDate('2026-13-01'), null);
});

test('Egyptian phone normalisation', () => {
  assert.equal(V.normalizePhone('+20 101 234 5678'), '01012345678');
  assert.equal(V.normalizePhone('00201012345678'), '01012345678');
  assert.equal(V.normalizePhone('0101-234-5678'), '01012345678');
  assert.equal(V.isValidPhone('01012345678'), true);
  assert.equal(V.isValidPhone('02012345678'), false);
  assert.equal(V.isValidPhone('0101234567'), false);
});

test('weekday of a known date', () => {
  assert.equal(V.weekdayOf('2026-12-19'), 6); // Saturday
  assert.equal(V.weekdayOf('2026-12-20'), 0); // Sunday
});

const minor = {
  name: 'عمر أحمد', dob: '2015-03-10', level: 'مبتدئ',
  guardianName: 'أحمد علي', guardianPhone: '01012345678', guardianConsent: true
};

test('consent retention is configuration, not hard-coded prose', () => {
  const C = require('../src/consent.js');
  const before = process.env.AQUAMATCH_RETENTION_MONTHS;
  try {
    process.env.AQUAMATCH_RETENTION_MONTHS = '18';
    const p = C.payload();
    assert.equal(p.retentionMonths, 18);
    assert.equal(p.retentionLabel, '18 شهور');
    assert.match(p.text, /18 شهور/);
    assert.equal(p.sections[3].items[0].includes('12 شهور'), false);

    process.env.AQUAMATCH_RETENTION_MONTHS = 'nonsense';
    assert.equal(C.payload().retentionMonths, 12);
  } finally {
    if (before === undefined) delete process.env.AQUAMATCH_RETENTION_MONTHS;
    else process.env.AQUAMATCH_RETENTION_MONTHS = before;
  }
});

test('profile: minor needs guardian name, phone and consent', () => {
  assert.equal(V.validateProfile(minor, TODAY).ok, true);

  const noConsent = V.validateProfile({ ...minor, guardianConsent: false }, TODAY);
  assert.equal(noConsent.ok, false);
  assert.ok(noConsent.errors.guardianConsent);

  const badPhone = V.validateProfile({ ...minor, guardianPhone: '123' }, TODAY);
  assert.equal(badPhone.ok, false);
  assert.ok(badPhone.errors.guardianPhone);
});

test('profile: under 4 is blocked', () => {
  const r = V.validateProfile({ name: 'طفل', dob: '2024-01-01', level: 'مبتدئ' }, TODAY);
  assert.equal(r.ok, false);
  assert.match(r.errors.dob, /الحد الأدنى/);
});

test('profile: adult needs a valid phone and no guardian', () => {
  const r = V.validateProfile({ name: 'علي أحمد', dob: '2000-05-01', level: 'متقدم', phone: '01123456789' }, TODAY);
  assert.equal(r.ok, true);
  assert.equal(r.value.isMinor, false);
  assert.equal(r.value.guardianConsent, false);

  const missing = V.validateProfile({ name: 'علي أحمد', dob: '2000-05-01', level: 'متقدم' }, TODAY);
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.phone);
});

test('booking: price comes from the package, never from the request', () => {
  const ctx = {
    coach: { id: 1 },
    pkg: { id: 2, price: 2160, sessions: 8 },
    slot: { id: 3, weekday: 6, capacity: 6 },
    today: TODAY
  };
  const r = V.validateBooking({
    swimmerName: 'عمر أحمد', swimmerDob: '2015-03-10', startDate: '2026-12-19',
    guardianName: 'أحمد علي', guardianPhone: '01012345678', guardianConsent: true,
    totalPrice: 1
  }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.value.totalPrice, 2160);
  assert.equal(r.value.sessionsCount, 8);
  assert.equal(r.value.schedule.length, 8);
  assert.equal(r.value.schedule[0], '2026-12-19');
  assert.equal(r.value.schedule[7], '2027-02-06');
});

test('schedule is one date per week for the whole package', () => {
  assert.deepEqual(V.scheduleDates('2026-12-19', 3), ['2026-12-19', '2026-12-26', '2027-01-02']);
  assert.deepEqual(V.scheduleDates('2026-12-19', 0), []);
  assert.deepEqual(V.scheduleDates('not-a-date', 3), []);
});

test('booking: date must match the slot weekday and be in the future', () => {
  const ctx = { coach: { id: 1 }, pkg: { id: 2, price: 100, sessions: 4 }, slot: { id: 3, weekday: 6, capacity: 6 }, today: TODAY };
  const base = { swimmerName: 'عمر أحمد', swimmerDob: '1990-01-01', contactPhone: '01012345678' };

  const wrongDay = V.validateBooking({ ...base, startDate: '2026-12-20' }, ctx);
  assert.equal(wrongDay.ok, false);
  assert.ok(wrongDay.errors.startDate);

  const past = V.validateBooking({ ...base, startDate: '2026-12-12' }, ctx);
  assert.equal(past.ok, false);

  // 24 sessions push the last date past the booking window.
  const tooLong = V.validateBooking({ ...base, startDate: '2026-12-19' }, { ...ctx, pkg: { ...ctx.pkg, sessions: 24 } });
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.errors.startDate);

  const far = V.validateBooking({ ...base, startDate: '2027-06-19' }, ctx);
  assert.equal(far.ok, false);
});

test('booking: control characters are stripped from stored text', () => {
  const ctx = { coach: { id: 1 }, pkg: { id: 2, price: 100, sessions: 4 }, slot: { id: 3, weekday: 6, capacity: 6 }, today: TODAY };
  const r = V.validateBooking({
    swimmerName: 'عمر\u0000\u0007 أحمد', swimmerDob: '1990-01-01', contactPhone: '01012345678',
    startDate: '2026-12-19', notes: 'ملاحظة\u001b[31m'
  }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.value.swimmerName.includes('\u0000'), false);
  assert.equal(r.value.notes.includes('\u001b'), false);
});

test('booking: notes length is capped', () => {
  const ctx = { coach: { id: 1 }, pkg: { id: 2, price: 100, sessions: 4 }, slot: { id: 3, weekday: 6, capacity: 6 }, today: TODAY };
  const r = V.validateBooking({
    swimmerName: 'عمر أحمد', swimmerDob: '1990-01-01', contactPhone: '01012345678',
    startDate: '2026-12-19', notes: 'ا'.repeat(501)
  }, ctx);
  assert.equal(r.ok, false);
  assert.ok(r.errors.notes);
});
