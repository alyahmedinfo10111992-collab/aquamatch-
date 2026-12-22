'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 6;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS clubs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  area TEXT NOT NULL,
  pool_type TEXT NOT NULL,
  features TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS coaches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  club_id INTEGER NOT NULL REFERENCES clubs(id),
  name TEXT NOT NULL,
  specialty TEXT NOT NULL,
  level TEXT NOT NULL,
  experience_years INTEGER NOT NULL,
  rating REAL NOT NULL DEFAULT 4.8,
  price_per_session INTEGER NOT NULL CHECK (price_per_session > 0),
  bio TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS packages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coach_id INTEGER NOT NULL REFERENCES coaches(id),
  title TEXT NOT NULL,
  sessions INTEGER NOT NULL CHECK (sessions > 0),
  price INTEGER NOT NULL CHECK (price > 0),
  tag TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  coach_id INTEGER NOT NULL REFERENCES coaches(id),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  time_label TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 6 CHECK (capacity > 0),
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('swimmer','coach','admin')),
  name TEXT NOT NULL,
  coach_id INTEGER REFERENCES coaches(id),
  active INTEGER NOT NULL DEFAULT 1,
  password_changed_at TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions(user_id);

-- One row per booking. A booking owns its session dates in booking_sessions.
CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_ref TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  coach_id INTEGER NOT NULL REFERENCES coaches(id),
  package_id INTEGER NOT NULL REFERENCES packages(id),
  slot_id INTEGER NOT NULL REFERENCES slots(id),
  start_date TEXT NOT NULL,
  sessions_count INTEGER NOT NULL CHECK (sessions_count > 0),
  swimmer_name TEXT NOT NULL,
  swimmer_dob TEXT NOT NULL,
  swimmer_age INTEGER NOT NULL,
  is_minor INTEGER NOT NULL,
  guardian_name TEXT NOT NULL DEFAULT '',
  guardian_phone TEXT NOT NULL DEFAULT '',
  guardian_consent INTEGER NOT NULL DEFAULT 0,
  consent_version TEXT,
  consent_retention_months INTEGER,
  contact_phone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  total_price INTEGER NOT NULL CHECK (total_price >= 0),
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_bookings_user ON bookings(user_id, status);
CREATE INDEX IF NOT EXISTS ix_bookings_coach ON bookings(coach_id, status);

-- One explicitly linked guardian account per minor booking. Names and phone
-- numbers are never used as credentials or matched to give thread access.
CREATE TABLE IF NOT EXISTS booking_guardians (
  booking_id INTEGER PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ix_booking_guardians_user ON booking_guardians(user_id);

CREATE TABLE IF NOT EXISTS booking_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  sender_role TEXT NOT NULL CHECK (sender_role IN ('swimmer','guardian','coach')),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_booking_messages_thread ON booking_messages(booking_id, id);

-- The inbox is separate from push and works without a device subscription.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('booking','message')),
  created_at TEXT NOT NULL,
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_notifications_user ON notifications(user_id, id DESC);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  vapid_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_push_session ON push_subscriptions(session_id);

CREATE TABLE IF NOT EXISTS push_pending (
  subscription_id INTEGER NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  PRIMARY KEY (subscription_id, notification_id)
);
CREATE INDEX IF NOT EXISTS ix_push_due ON push_pending(next_at);

CREATE TABLE IF NOT EXISTS booking_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  slot_id INTEGER NOT NULL REFERENCES slots(id),
  session_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','cancelled')),
  UNIQUE (booking_id, session_date)
);

-- A seat is one swimmer in one slot on one date.
CREATE UNIQUE INDEX IF NOT EXISTS ux_seat
  ON booking_sessions(slot_id, session_date, booking_id)
  WHERE status = 'scheduled';

CREATE INDEX IF NOT EXISTS ix_sessions_slot ON booking_sessions(slot_id, session_date, status);

CREATE TABLE IF NOT EXISTS profile (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  dob TEXT NOT NULL,
  age INTEGER NOT NULL,
  is_minor INTEGER NOT NULL,
  level TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  guardian_name TEXT NOT NULL DEFAULT '',
  guardian_phone TEXT NOT NULL DEFAULT '',
  guardian_consent INTEGER NOT NULL DEFAULT 0,
  consent_version TEXT,
  consent_retention_months INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
`;

function dropEverything(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  db.exec('PRAGMA foreign_keys = OFF');
  for (const t of tables) db.exec(`DROP TABLE IF EXISTS "${t.name}"`);
  db.exec('PRAGMA foreign_keys = ON');
}

function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const current = Number(db.prepare('PRAGMA user_version').get().user_version || 0);
  if (current > SCHEMA_VERSION) {
    db.close();
    throw new Error(`Database schema ${current} is newer than supported schema ${SCHEMA_VERSION}`);
  }
  // v4 and v5 upgrades only add tables and indexes; preserve existing records.
  if (current && current < 4) {
    console.warn(`[db] schema ${current} -> ${SCHEMA_VERSION}: resetting the demo database`);
    dropEverything(db);
  }
  db.exec(SCHEMA);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  // Every database gets a stable identity, so an export can only update the
  // records it actually came from.
  if (!db.prepare("SELECT value FROM meta WHERE key = 'instance_id'").get()) {
    db.prepare("INSERT INTO meta (key, value) VALUES ('instance_id', ?)").run(require('node:crypto').randomUUID());
  }
  return db;
}

// Synthetic seed data only: demo clubs, demo coaches, demo prices, demo accounts.
const SEED_CLUBS = [
  ['نادي الغابة - مصر الجديدة', 'مصر الجديدة', 'مسبح أوليمبي 50م + تدريبي', 'مياه معالجة بالأوزون، تدفئة شتوية، مدرجات أولياء الأمور'],
  ['نادي هليوبوليس', 'مصر الجديدة', 'مسبح أوليمبي 50م ومغطى 25م', 'مجمع حمامات سباحة دولي، فريق إنقاذ معتمد'],
  ['النادي الأهلي - مدينة نصر', 'مدينة نصر', 'مجمع سباحة أوليمبي', 'حارات مخصصة للتدريب التنافسي والأكاديميات'],
  ['نادي الشمس', 'مصر الجديدة', 'مسبح أوليمبي 50م', 'مساحات واسعة، برامج تأهيل وسباحة أطفال'],
  ['مركز شباب الجزيرة', 'الزمالك', 'مسبح نصف أوليمبي 25م', 'أسعار اقتصادية، إشراف تدريبي متخصص']
];

const SEED_COACHES = [
  [0, 'كابتن كريم المنشاوي', 'إعداد بطولات وسباقات', 'بطولات', 11, 4.9, 300,
    'مدرب معتمد من الاتحاد المصري للسباحة، متخصص في تحسين أزمنة السباقات والانطلاقات والدورانات.',
    [[6, 'السبت 6:00 م'], [1, 'الإثنين 6:00 م'], [3, 'الأربعاء 7:30 م']]],
  [0, 'كابتن سارة عبد العزيز', 'سباحة أطفال', 'مبتدئ', 7, 4.9, 220,
    'متخصصة في كسر رهبة الماء للأطفال من سن 4 سنوات وتأسيس مهارات الطفو والتنفس بأسلوب تربوي ممتع.',
    [[0, 'الأحد 4:30 م'], [2, 'الثلاثاء 4:30 م'], [4, 'الخميس 5:00 م']]],
  [1, 'كابتن محمود الشاذلي', 'تطوير تكنيك', 'متوسط', 9, 4.8, 280,
    'خبير تصحيح أخطاء الأداء في السباحة الحرة والظهر والصدر والفراشة باستخدام التحليل الحركي.',
    [[6, 'السبت 7:00 م'], [2, 'الثلاثاء 7:00 م'], [5, 'الجمعة 11:00 ص']]],
  [2, 'كابتن نورهان طارق', 'تأسيس وتعليم مبتدئين', 'مبتدئ', 6, 4.7, 240,
    'تدريب الكبار والمبتدئين من الصفر حتى إجادة السباحة في المياه العميقة بثقة وأمان تام.',
    [[1, 'الإثنين 5:00 م'], [3, 'الأربعاء 5:00 م'], [6, 'السبت 12:00 م']]],
  [3, 'كابتن أحمد فؤاد', 'إنقاذ ولياقة مائية', 'متقدم', 14, 4.9, 260,
    'محاضر إنقاذ دولي ومعد بدني للسباحين، برامج لياقة مائية متقدمة ورفع كفاءة التحمل الدوري التنفسي.',
    [[0, 'الأحد 7:30 م'], [3, 'الأربعاء 8:00 م'], [5, 'الجمعة 1:00 م']]],
  [4, 'كابتن يارا حسام', 'تأسيس وتعليم مبتدئين', 'مبتدئ', 5, 4.8, 180,
    'مدربة سباحة معتمدة تقدم حصصاً فردية وجماعية صغيرة لتعليم أساسيات السباحة بأسلوب مبسط.',
    [[6, 'السبت 4:00 م'], [1, 'الإثنين 4:00 م'], [4, 'الخميس 4:00 م']]]
];

// Demo accounts. Synthetic, local only, and documented in the README.
const DEMO_PASSWORD = 'Demo12345!';
const SEED_USERS = [
  ['admin@aquamatch.local', 'admin', 'مسؤول المنصة (تجريبي)', null],
  ['coach1@aquamatch.local', 'coach', 'كابتن كريم المنشاوي', 1],
  ['swimmer1@aquamatch.local', 'swimmer', 'يوسف أحمد', null],
  ['swimmer2@aquamatch.local', 'swimmer', 'مريم حسن', null]
];

function packagePlan(pricePerSession) {
  return [
    ['باقة 8 حصص شهرياً', 8, Math.round(pricePerSession * 8 * 0.9), 'الأكثر طلباً'],
    ['باقة 12 حصة مكثفة', 12, Math.round(pricePerSession * 12 * 0.85), 'توفير 15%'],
    ['تدريب خاص (1-on-1)', 4, Math.round(pricePerSession * 4 * 1.15), 'تركيز فردي']
  ];
}

module.exports = { openDb, SCHEMA, SEED_CLUBS, SEED_COACHES, SEED_USERS, DEMO_PASSWORD, packagePlan, SCHEMA_VERSION };
