#!/usr/bin/env node
'use strict';
// Maintenance commands: backup, restore, check. Local only - not exposed over HTTP.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const CONFIG = require('./config');
const CONSENT = require('./consent');
const { createStorage } = require('./storage');

const REQUIRED_TABLES = ['users', 'sessions', 'clubs', 'coaches', 'packages', 'slots', 'bookings', 'booking_sessions', 'profile'];

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function inspect(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const version = Number(db.prepare('PRAGMA user_version').get().user_version || 0);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    const required = [...REQUIRED_TABLES, ...(version >= 5 ? ['booking_guardians', 'booking_messages'] : []),
      ...(version >= 6 ? ['notifications', 'push_subscriptions', 'push_pending'] : [])];
    const missing = required.filter((t) => !tables.includes(t));
    const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    const counts = {};
    for (const t of ['users', 'clubs', 'coaches', 'bookings']) {
      if (tables.includes(t)) counts[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    }
    return { version, missing, integrity, counts, size: fs.statSync(file).size };
  } finally {
    db.close();
  }
}

function backupTo(target) {
  if (!fs.existsSync(CONFIG.dbPath)) throw new Error(`مفيش قاعدة بيانات على المسار: ${CONFIG.dbPath}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) throw new Error(`الملف موجود بالفعل: ${target}`);
  const db = new DatabaseSync(CONFIG.dbPath);
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
  const info = inspect(target);
  if (info.integrity !== 'ok' || info.missing.length) {
    throw new Error(`النسخة الاحتياطية مش سليمة: ${info.integrity} ${info.missing.join(',')}`);
  }
  return { target, ...info };
}

async function postgresMaintenance(command) {
  if (!['check', 'purge'].includes(command)) {
    throw new Error('PostgreSQL: use pg_dump or pg_restore from a trusted off-host machine. SQLite file commands do not apply.');
  }
  const store = createStorage(CONFIG);
  try {
    if (command === 'check') {
      const version = await store.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
      const tables = await store.prepare('SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()').all();
      const missing = [...REQUIRED_TABLES, 'meta', 'audit_log', 'booking_messages', 'booking_guardians', 'notifications', 'push_subscriptions', 'push_pending']
        .filter((name) => !tables.some((row) => row.table_name === name));
      console.log(JSON.stringify({ backend: 'postgres', version: version?.value, missing }, null, 2));
      if (!version || missing.length) process.exitCode = 1;
      return;
    }
    const months = CONSENT.retentionMonths();
    const cutoff = new Date(Date.now() - months * 30 * 24 * 60 * 60 * 1000).toISOString();
    const applied = process.argv.includes('--apply');
    const result = await store.transaction(async () => {
      const booking = await store.prepare('SELECT COUNT(*) AS n FROM bookings WHERE created_at < ?').get(cutoff);
      const profile = await store.prepare('SELECT COUNT(*) AS n FROM profile WHERE updated_at < ?').get(cutoff);
      if (applied) {
        await store.prepare('DELETE FROM bookings WHERE created_at < ?').run(cutoff);
        await store.prepare('DELETE FROM profile WHERE updated_at < ?').run(cutoff);
      }
      return { backend: 'postgres', cutoff, applied, bookings: booking.n, profiles: profile.n };
    });
    console.log(JSON.stringify(result));
  } finally { await store.close(); }
}

async function main() {
  const [, , command, arg] = process.argv;
  if (!command || command === 'help' || command === '--help') {
    if (CONFIG.databaseUrl) {
      console.log('AquaMatch PostgreSQL maintenance: check | purge [--apply]. Use pg_dump or pg_restore off-host.');
      return;
    }
    console.log(`AquaMatch maintenance

  node src/cli.js check                 فحص قاعدة البيانات الحالية
  node src/cli.js backup [file]         نسخة احتياطية (افتراضي: ${path.relative(process.cwd(), path.join(CONFIG.backupDir, 'aquamatch-<time>.db'))})
  node src/cli.js restore <file>        استرجاع نسخة (بياخد نسخة أمان من الحالية الأول)
  node src/cli.js purge [--apply]       حذف البيانات الأقدم من مدة الاحتفاظ (بدون --apply = معاينة)

قاعدة البيانات: ${CONFIG.dbPath}`);
    return;
  }

  if (CONFIG.databaseUrl) return postgresMaintenance(command);

  if (command === 'check') {
    if (!fs.existsSync(CONFIG.dbPath)) throw new Error(`مفيش قاعدة بيانات على المسار: ${CONFIG.dbPath}`);
    const info = inspect(CONFIG.dbPath);
    console.log(JSON.stringify({ file: CONFIG.dbPath, ...info }, null, 2));
    if (info.integrity !== 'ok' || info.missing.length) process.exitCode = 1;
    return;
  }

  if (command === 'backup') {
    const target = arg ? path.resolve(arg) : path.join(CONFIG.backupDir, `aquamatch-${stamp()}.db`);
    const out = backupTo(target);
    console.log(`تم إنشاء نسخة احتياطية: ${out.target}`);
    console.log(`  الحجم: ${(out.size / 1024).toFixed(1)} KB • الإصدار: ${out.version} • الفحص: ${out.integrity}`);
    console.log(`  ${JSON.stringify(out.counts)}`);
    return;
  }

  if (command === 'restore') {
    if (!arg) throw new Error('حدد ملف النسخة: node src/cli.js restore <file>');
    const source = path.resolve(arg);
    if (!fs.existsSync(source)) throw new Error(`مفيش ملف على المسار: ${source}`);
    const info = inspect(source);
    if (info.integrity !== 'ok') throw new Error(`ملف النسخة تالف: ${info.integrity}`);
    if (info.missing.length) throw new Error(`ملف النسخة ناقص جداول: ${info.missing.join(', ')}`);

    if (fs.existsSync(CONFIG.dbPath)) {
      const safety = path.join(CONFIG.backupDir, `pre-restore-${stamp()}.db`);
      const made = backupTo(safety);
      console.log(`نسخة أمان من الحالية: ${made.target}`);
    }
    fs.copyFileSync(source, CONFIG.dbPath);
    for (const suffix of ['-wal', '-shm']) {
      const side = CONFIG.dbPath + suffix;
      if (fs.existsSync(side)) fs.rmSync(side);
    }
    console.log(`تم الاسترجاع من ${source} إلى ${CONFIG.dbPath}`);
    console.log('لو السيرفر شغّال، اقفله وشغّله تاني عشان يقرأ الملف الجديد.');
    return;
  }


  if (command === 'purge') {
    const apply = process.argv.includes('--apply');
    const months = CONSENT.retentionMonths();
    const cutoff = new Date(Date.now() - months * 30 * 24 * 60 * 60 * 1000).toISOString();
    const db = new DatabaseSync(CONFIG.dbPath);
    try {
      const bookings = db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE created_at < ?').get(cutoff).n;
      const profiles = db.prepare('SELECT COUNT(*) AS n FROM profile WHERE updated_at < ?').get(cutoff).n;
      console.log(`مدة الاحتفاظ: ${months} شهر • قبل ${cutoff}`);
      console.log(`حجوزات أقدم من المدة: ${bookings} • ملفات سباحين أقدم من المدة: ${profiles}`);
      if (!apply) {
        console.log('دي معاينة بس. للتنفيذ: node src/cli.js purge --apply');
        return;
      }
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM bookings WHERE created_at < ?').run(cutoff);
        db.prepare('DELETE FROM profile WHERE updated_at < ?').run(cutoff);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      console.log('تم الحذف حسب سياسة الاحتفاظ.');
    } finally {
      db.close();
    }
    return;
  }

  throw new Error(`أمر غير معروف: ${command}`);
}

main().catch((err) => {
  console.error('خطأ:', CONFIG.databaseUrl && err.code ? err.code : err.message);
  process.exitCode = 1;
});
