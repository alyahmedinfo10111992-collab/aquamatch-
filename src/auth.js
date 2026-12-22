'use strict';
// Password hashing, sessions and role checks. No third-party crypto.
const crypto = require('node:crypto');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, saltBytes: 16 };
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE_NAME = 'aq_sid';
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

function hashPassword(password) {
  const salt = crypto.randomBytes(SCRYPT.saltBytes);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const [, N, r, p, saltHex, hashHex] = parts;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(N), r: Number(r), p: Number(p)
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// Equalise timing between "unknown user" and "wrong password".
const DUMMY_HASH = hashPassword('not-a-real-password');
function burnTime(password) {
  verifyPassword(password, DUMMY_HASH);
}

function newSessionId() {
  return crypto.randomBytes(32).toString('hex');
}

function newCsrfToken() {
  return crypto.randomBytes(24).toString('hex');
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  });
  return out;
}

function sessionCookie(sessionId, { secure = false, maxAgeMs = SESSION_TTL_MS } = {}) {
  const attrs = [
    `${COOKIE_NAME}=${sessionId}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

function validatePassword(password) {
  if (typeof password !== 'string' || !password) return 'كلمة المرور مطلوبة';
  if (password.length < MIN_PASSWORD) return `كلمة المرور ${MIN_PASSWORD} حروف على الأقل`;
  if (password.length > MAX_PASSWORD) return 'كلمة المرور طويلة جداً';
  if (!/[a-zA-Z]/.test(password)) return 'لازم تحتوي على حرف واحد على الأقل';
  if (!/[0-9]/.test(password)) return 'لازم تحتوي على رقم واحد على الأقل';
  return null;
}

// Readable random password for staff accounts: always has a letter and a digit.
function generatePassword(length = 14) {
  const letters = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const all = letters + digits;
  const out = [letters[crypto.randomInt(letters.length)], digits[crypto.randomInt(digits.length)]];
  while (out.length < length) out.push(all[crypto.randomInt(all.length)]);
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}

function validateRegistration(input) {
  const errors = {};
  const email = String((input && input.email) || '').trim().toLowerCase();
  const password = String((input && input.password) || '');
  const name = String((input && input.name) || '').replace(/\s+/g, ' ').trim();

  if (!EMAIL_RE.test(email) || email.length > 120) errors.email = 'بريد إلكتروني غير صحيح';
  if (name.length < 3 || name.length > 60) errors.name = 'الاسم لازم يكون من 3 إلى 60 حرف';
  const pwProblem = validatePassword(password);
  if (pwProblem) errors.password = pwProblem;

  return { ok: Object.keys(errors).length === 0, errors, value: { email, password, name } };
}

module.exports = {
  SESSION_TTL_MS, COOKIE_NAME, MIN_PASSWORD,
  hashPassword, verifyPassword, burnTime, newSessionId, newCsrfToken,
  parseCookies, sessionCookie, clearCookie, safeEqual, validateRegistration, EMAIL_RE,
  validatePassword, generatePassword
};
