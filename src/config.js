'use strict';
// Single place for deployment configuration. Everything is an environment
// variable with a safe default, so the same build runs locally and on a host.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function bool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value));
}

const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
if (process.env.RENDER === 'true' && !DATABASE_URL) {
  throw new Error('DATABASE_URL is required on Render. Configure Neon before deploying.');
}
const DATA_DIR = process.env.AQUAMATCH_DATA_DIR
  ? path.resolve(process.env.AQUAMATCH_DATA_DIR)
  : path.join(ROOT, 'data');

const CONFIG = {
  root: ROOT,
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: DATABASE_URL,
  demoAccounts: !DATABASE_URL,
  seedCatalog: !DATABASE_URL || bool(process.env.AQUAMATCH_SEED_DEMO),
  dataDir: DATA_DIR,
  dbPath: process.env.AQUAMATCH_DB ? path.resolve(process.env.AQUAMATCH_DB) : path.join(DATA_DIR, 'aquamatch.db'),
  backupDir: process.env.AQUAMATCH_BACKUP_DIR
    ? path.resolve(process.env.AQUAMATCH_BACKUP_DIR)
    : path.join(DATA_DIR, 'backups'),
  port: Number(process.env.PORT || 4173),
  host: process.env.HOST || (DATABASE_URL ? '0.0.0.0' : '127.0.0.1'),
  secureCookies: bool(process.env.AQUAMATCH_SECURE_COOKIES),
  devTools: bool(process.env.AQUAMATCH_DEV_TOOLS),
  trustProxy: bool(process.env.AQUAMATCH_TRUST_PROXY),
  fixedToday: (process.env.AQUAMATCH_TODAY || '').trim()
};

if (!DATABASE_URL) fs.mkdirSync(CONFIG.dataDir, { recursive: true });

module.exports = CONFIG;
