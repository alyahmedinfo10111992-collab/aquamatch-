'use strict';
// Bulk import for clubs, coaches, packages and weekly slots.
//
// Matching order: a stable id first (only when the file came from this same
// database), then the name as a fallback for rows without an id. The preview
// says which record each row would touch, and re-importing an untouched export
// changes nothing.
const crypto = require('node:crypto');
const V = require('./validation');

const LIMITS = { clubs: 200, coaches: 500, packagesPerCoach: 50, slotsPerCoach: 50 };

async function getInstanceId(db) {
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'instance_id'").get();
  if (row && row.value) return row.value;
  const created = crypto.randomUUID();
  await db.prepare("INSERT INTO meta (key, value) VALUES ('instance_id', ?)").run(created);
  return created;
}

function asInt(value, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function parseWeekday(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 && value <= 6 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[0-6]$/.test(trimmed)) return Number(trimmed);
    const idx = V.DAY_NAMES.indexOf(trimmed);
    return idx >= 0 ? idx : null;
  }
  return null;
}

function emptySummary() {
  return {
    clubs: { create: 0, update: 0, unchanged: 0, error: 0 },
    coaches: { create: 0, update: 0, unchanged: 0, error: 0 },
    packages: { create: 0, update: 0, unchanged: 0, error: 0 },
    slots: { create: 0, update: 0, unchanged: 0, error: 0 }
  };
}

const same = (a, b) => String(a === null || a === undefined ? '' : a) === String(b === null || b === undefined ? '' : b);

function clubMatches(row, v) {
  return same(row.name, v.name) && same(row.area, v.area)
    && same(row.poolType, v.poolType) && same(row.features, v.features);
}

function coachMatches(row, v, clubId) {
  return same(row.clubId, clubId) && same(row.name, v.name) && same(row.specialty, v.specialty)
    && same(row.level, v.level) && same(row.experience, v.experience)
    && same(row.pricePerSession, v.pricePerSession) && same(row.bio, v.bio);
}

function packageMatches(row, v) {
  return same(row.sessions, v.sessions) && same(row.price, v.price) && same(row.tag, v.tag);
}

function slotMatches(row, v) {
  return same(row.capacity, v.capacity) && same(row.weekday, v.weekday) && same(row.timeLabel, v.timeLabel);
}

function pickMatch(byId, byName, trustIds, rawId) {
  if (trustIds && rawId !== undefined && rawId !== null && rawId !== '') {
    const id = Number(rawId);
    if (Number.isInteger(id) && byId.has(id)) return { row: byId.get(id), by: 'id' };
  }
  if (byName) return { row: byName, by: 'name' };
  return { row: null, by: null };
}

function describe(kind, row) {
  if (!row) return null;
  if (kind === 'club') return `نادي #${row.id} — ${row.name}`;
  if (kind === 'coach') return `مدرب #${row.id} — ${row.name}`;
  if (kind === 'package') return `باقة #${row.id} — ${row.title}`;
  return `موعد #${row.id} — ${row.timeLabel}`;
}

async function plan(db, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { fatal: 'الملف لازم يكون JSON فيه clubs و/أو coaches' };
  }
  const clubsRaw = Array.isArray(data.clubs) ? data.clubs : [];
  const coachesRaw = Array.isArray(data.coaches) ? data.coaches : [];
  if (!clubsRaw.length && !coachesRaw.length) return { fatal: 'مفيش أي بيانات: لازم clubs أو coaches' };
  if (clubsRaw.length > LIMITS.clubs) return { fatal: `أقصى عدد أندية ${LIMITS.clubs}` };
  if (coachesRaw.length > LIMITS.coaches) return { fatal: `أقصى عدد مدربين ${LIMITS.coaches}` };

  const instance = await getInstanceId(db);
  const payloadInstance = typeof data.instance === 'string' ? data.instance : null;
  const trustIds = !!payloadInstance && payloadInstance === instance;

  const clubs = await db.prepare('SELECT id, name, area, pool_type AS poolType, features FROM clubs').all();
  const clubById = new Map(clubs.map((c) => [c.id, c]));
  const clubByName = new Map(clubs.map((c) => [c.name, c]));

  const clubItems = [];
  const seenNames = new Set();
  clubsRaw.forEach((raw, i) => {
    const errors = {};
    const name = V.cleanText(raw && raw.name, 80);
    const area = V.cleanText(raw && raw.area, 60);
    const poolType = V.cleanText(raw && raw.poolType, 120);
    const features = V.cleanText(raw && raw.features, 300);
    if (name.length < 3) errors.name = 'اسم النادي مطلوب (3 حروف على الأقل)';
    if (area.length < 2) errors.area = 'المنطقة مطلوبة';
    if (poolType.length < 3) errors.poolType = 'نوع المسبح مطلوب';
    if (name && seenNames.has(name)) errors.name = 'النادي مكرر في الملف';
    if (name) seenNames.add(name);

    const value = { name, area, poolType, features };
    const match = Object.keys(errors).length ? { row: null, by: null } : pickMatch(clubById, name ? clubByName.get(name) : null, trustIds, raw && raw.id);
    let action = 'create';
    if (Object.keys(errors).length) action = 'error';
    else if (match.row) action = clubMatches(match.row, value) ? 'unchanged' : 'update';

    clubItems.push({
      kind: 'club', index: i, key: name || `#${i + 1}`, action, errors, value,
      existingId: match.row ? match.row.id : null,
      matchedBy: match.by,
      target: describe('club', match.row)
    });
  });

  const clubIdByName = new Map(clubs.map((c) => [c.name, c.id]));
  for (const item of clubItems) {
    if (item.value.name && item.action !== 'error') clubIdByName.set(item.value.name, item.existingId);
  }

  const coaches = await db.prepare(`SELECT co.id, co.name, co.specialty, co.level, co.experience_years AS experience,
      co.price_per_session AS pricePerSession, co.bio, co.club_id AS clubId, cl.name AS clubName
    FROM coaches co JOIN clubs cl ON cl.id = co.club_id`).all();
  const coachById = new Map(coaches.map((c) => [c.id, c]));
  const coachByNameAndClub = new Map(coaches.map((c) => [`${c.name}|${c.clubName}`, c]));

  const coachItems = [];
  for (const [i, raw] of coachesRaw.entries()) {
    const errors = {};
    const name = V.cleanText(raw && raw.name, 60);
    const specialty = V.cleanText(raw && raw.specialty, 60);
    const level = V.cleanText(raw && raw.level, 20);
    const bio = V.cleanText(raw && raw.bio, 400);
    const experience = asInt(raw && raw.experience, 0, 60);
    const pricePerSession = asInt(raw && raw.pricePerSession, 50, 5000);
    const clubKey = V.cleanText(raw && (raw.club || raw.clubName), 80);

    if (name.length < 3) errors.name = 'اسم المدرب مطلوب (3 حروف على الأقل)';
    if (!specialty) errors.specialty = 'التخصص مطلوب';
    if (!V.LEVELS.includes(level)) errors.level = `المستوى لازم يكون واحد من: ${V.LEVELS.join(' / ')}`;
    if (experience === null) errors.experience = 'سنوات الخبرة رقم من 0 إلى 60';
    if (pricePerSession === null) errors.pricePerSession = 'سعر الحصة رقم من 50 إلى 5000';
    if (bio.length < 10) errors.bio = 'نبذة قصيرة جداً (10 حروف على الأقل)';
    if (!clubKey || !clubIdByName.has(clubKey)) errors.club = 'النادي مش موجود في الملف ولا في قاعدة البيانات';

    const value = { name, specialty, level, bio, experience, pricePerSession, clubKey };
    const nameMatch = name && clubKey ? coachByNameAndClub.get(`${name}|${clubKey}`) : null;
    const match = Object.keys(errors).length ? { row: null, by: null } : pickMatch(coachById, nameMatch, trustIds, raw && raw.id);
    let action = 'create';
    if (Object.keys(errors).length) action = 'error';
    else if (match.row) action = coachMatches(match.row, value, clubIdByName.get(clubKey)) ? 'unchanged' : 'update';

    const coachId = match.row ? match.row.id : null;
    const packages = [];
    const slots = [];

    const packagesRaw = Array.isArray(raw && raw.packages) ? raw.packages : [];
    const slotsRaw = Array.isArray(raw && raw.slots) ? raw.slots : [];
    if (packagesRaw.length > LIMITS.packagesPerCoach) errors.packages = `أقصى عدد باقات للمدرب ${LIMITS.packagesPerCoach}`;
    if (slotsRaw.length > LIMITS.slotsPerCoach) errors.slots = `أقصى عدد مواعيد للمدرب ${LIMITS.slotsPerCoach}`;

    const existingPackages = coachId ? await db.prepare('SELECT id, title, sessions, price, tag FROM packages WHERE coach_id = ?').all(coachId) : [];
    const pkgById = new Map(existingPackages.map((p) => [p.id, p]));
    const pkgByTitle = new Map(existingPackages.map((p) => [p.title, p]));
    packagesRaw.forEach((pRaw, pi) => {
      const pErr = {};
      const title = V.cleanText(pRaw && pRaw.title, 60);
      const tag = V.cleanText(pRaw && pRaw.tag, 30);
      const sessions = asInt(pRaw && pRaw.sessions, 1, 60);
      const price = asInt(pRaw && pRaw.price, 1, 100000);
      if (title.length < 3) pErr.title = 'عنوان الباقة مطلوب';
      if (sessions === null) pErr.sessions = 'عدد الحصص من 1 إلى 60';
      if (price === null) pErr.price = 'السعر رقم صحيح';
      const pValue = { title, sessions, price, tag };
      const pMatch = Object.keys(pErr).length ? { row: null, by: null } : pickMatch(pkgById, title ? pkgByTitle.get(title) : null, trustIds, pRaw && pRaw.id);
      let pAction = 'create';
      if (Object.keys(pErr).length) pAction = 'error';
      else if (pMatch.row) pAction = packageMatches(pMatch.row, pValue) ? 'unchanged' : 'update';
      packages.push({
        kind: 'package', index: pi, coachKey: name || `#${i + 1}`, key: title || `#${pi + 1}`,
        action: pAction, errors: pErr, value: pValue,
        existingId: pMatch.row ? pMatch.row.id : null, matchedBy: pMatch.by,
        target: describe('package', pMatch.row)
      });
    });

    const existingSlots = coachId ? await db.prepare('SELECT id, weekday, time_label AS timeLabel, capacity FROM slots WHERE coach_id = ?').all(coachId) : [];
    const slotById = new Map(existingSlots.map((s) => [s.id, s]));
    const slotByKey = new Map(existingSlots.map((s) => [`${s.weekday}|${s.timeLabel}`, s]));
    slotsRaw.forEach((sRaw, si) => {
      const sErr = {};
      const timeLabel = V.cleanText(sRaw && sRaw.timeLabel, 40);
      const weekday = parseWeekday(sRaw && sRaw.weekday);
      const capacity = asInt(sRaw && sRaw.capacity, 1, 50);
      if (timeLabel.length < 3) sErr.timeLabel = 'وقت الحصة مطلوب';
      if (weekday === null) sErr.weekday = 'اليوم لازم رقم 0-6 أو اسم اليوم بالعربي';
      if (capacity === null) sErr.capacity = 'السعة من 1 إلى 50';
      const sValue = { timeLabel, weekday, capacity };
      const sMatch = Object.keys(sErr).length ? { row: null, by: null }
        : pickMatch(slotById, weekday !== null && timeLabel ? slotByKey.get(`${weekday}|${timeLabel}`) : null, trustIds, sRaw && sRaw.id);
      let sAction = 'create';
      if (Object.keys(sErr).length) sAction = 'error';
      else if (sMatch.row) sAction = slotMatches(sMatch.row, sValue) ? 'unchanged' : 'update';
      slots.push({
        kind: 'slot', index: si, coachKey: name || `#${i + 1}`, key: timeLabel || `#${si + 1}`,
        action: sAction, errors: sErr, value: sValue,
        existingId: sMatch.row ? sMatch.row.id : null, matchedBy: sMatch.by,
        target: describe('slot', sMatch.row)
      });
    });

    coachItems.push({
      kind: 'coach', index: i, key: name || `#${i + 1}`, action, errors, value,
      existingId: coachId, matchedBy: match.by, target: describe('coach', match.row),
      packages, slots
    });
  }

  return { clubItems, coachItems, trustIds, instance, payloadInstance };
}

const BUCKET = { club: 'clubs', coach: 'coaches', package: 'packages', slot: 'slots' };

function summarise(items) {
  const summary = emptySummary();
  for (const kind of Object.keys(BUCKET)) {
    const bucket = summary[BUCKET[kind]];
    for (const item of items.filter((x) => x.kind === kind)) bucket[item.action] += 1;
  }
  return summary;
}

function flatten(planned) {
  const out = [...planned.clubItems];
  for (const coach of planned.coachItems) {
    out.push(coach);
    out.push(...coach.packages, ...coach.slots);
  }
  return out;
}

async function preview(db, data) {
  const planned = await plan(db, data);
  if (planned.fatal) return { ok: false, fatal: planned.fatal, items: [], summary: emptySummary() };
  const items = flatten(planned);
  const ok = items.every((i) => i.action !== 'error');
  return {
    ok,
    items,
    summary: summarise(items),
    matchedById: planned.trustIds,
    instance: planned.instance,
    payloadInstance: planned.payloadInstance,
    planned
  };
}

async function applyImport(db, data) {
  return db.transaction(async () => {
    const result = await preview(db, data);
    if (!result.ok || result.fatal) return { ...result, applied: false };

    const { planned } = result;
    const ts = new Date().toISOString();
    const created = { clubs: 0, coaches: 0, packages: 0, slots: 0 };
    const updated = { clubs: 0, coaches: 0, packages: 0, slots: 0 };
    const unchanged = { clubs: 0, coaches: 0, packages: 0, slots: 0 };
    const clubIdByName = new Map((await db.prepare('SELECT id, name FROM clubs').all()).map((c) => [c.name, c.id]));

    for (const item of planned.clubItems) {
      const v = item.value;
      if (item.action === 'unchanged') { unchanged.clubs += 1; continue; }
      if (item.action === 'update') {
        await db.prepare('UPDATE clubs SET name = ?, area = ?, pool_type = ?, features = ? WHERE id = ?')
          .run(v.name, v.area, v.poolType, v.features, item.existingId);
        clubIdByName.set(v.name, item.existingId);
        updated.clubs += 1;
      } else {
        const info = await db.prepare('INSERT INTO clubs (name, area, pool_type, features, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(v.name, v.area, v.poolType, v.features, ts);
        clubIdByName.set(v.name, Number(info.lastInsertRowid));
        created.clubs += 1;
      }
    }

    for (const item of planned.coachItems) {
      const v = item.value;
      const clubId = clubIdByName.get(v.clubKey);
      if (!clubId) throw new Error(`club not resolved: ${v.clubKey}`);
      let coachId = item.existingId;

      if (item.action === 'unchanged') unchanged.coaches += 1;
      else if (item.action === 'update') {
        await db.prepare(`UPDATE coaches SET club_id = ?, name = ?, specialty = ?, level = ?, experience_years = ?,
          price_per_session = ?, bio = ? WHERE id = ?`)
          .run(clubId, v.name, v.specialty, v.level, v.experience, v.pricePerSession, v.bio, coachId);
        updated.coaches += 1;
      } else {
        const info = await db.prepare(`INSERT INTO coaches (club_id, name, specialty, level, experience_years, rating,
          price_per_session, bio, active, created_at) VALUES (?, ?, ?, ?, ?, 5.0, ?, ?, 1, ?)`)
          .run(clubId, v.name, v.specialty, v.level, v.experience, v.pricePerSession, v.bio, ts);
        coachId = Number(info.lastInsertRowid);
        created.coaches += 1;
      }

      for (const pkg of item.packages) {
        if (pkg.action === 'unchanged') { unchanged.packages += 1; continue; }
        const pv = pkg.value;
        if (pkg.action === 'update') {
          await db.prepare('UPDATE packages SET title = ?, sessions = ?, price = ?, tag = ? WHERE id = ?')
            .run(pv.title, pv.sessions, pv.price, pv.tag, pkg.existingId);
          updated.packages += 1;
        } else {
          await db.prepare('INSERT INTO packages (coach_id, title, sessions, price, tag, active) VALUES (?, ?, ?, ?, ?, 1)')
            .run(coachId, pv.title, pv.sessions, pv.price, pv.tag);
          created.packages += 1;
        }
      }

      for (const slot of item.slots) {
        if (slot.action === 'unchanged') { unchanged.slots += 1; continue; }
        const sv = slot.value;
        if (slot.action === 'update') {
          await db.prepare('UPDATE slots SET weekday = ?, time_label = ?, capacity = ? WHERE id = ?')
            .run(sv.weekday, sv.timeLabel, sv.capacity, slot.existingId);
          updated.slots += 1;
        } else {
          await db.prepare('INSERT INTO slots (coach_id, weekday, time_label, capacity, active) VALUES (?, ?, ?, ?, 1)')
            .run(coachId, sv.weekday, sv.timeLabel, sv.capacity);
          created.slots += 1;
        }
      }
    }
    return { ...result, applied: true, created, updated, unchanged };
  });
}

async function exportData(db) {
  const instance = await getInstanceId(db);
  const clubs = await db.prepare('SELECT id, name, area, pool_type AS poolType, features FROM clubs ORDER BY id').all();
  const coaches = await db.prepare(`SELECT co.id, co.name, co.specialty, co.level, co.experience_years AS experience,
      co.price_per_session AS pricePerSession, co.bio, cl.name AS club
    FROM coaches co JOIN clubs cl ON cl.id = co.club_id WHERE co.active = 1 ORDER BY co.id`).all();
  const pkgStmt = db.prepare('SELECT id, title, sessions, price, tag FROM packages WHERE coach_id = ? AND active = 1 ORDER BY id');
  const slotStmt = db.prepare('SELECT id, weekday, time_label AS timeLabel, capacity FROM slots WHERE coach_id = ? AND active = 1 ORDER BY id');
  const details = [];
  for (const c of coaches) details.push({
      id: c.id, name: c.name, club: c.club, specialty: c.specialty, level: c.level,
      experience: c.experience, pricePerSession: c.pricePerSession, bio: c.bio,
      packages: (await pkgStmt.all(c.id)).map((p) => ({ ...p })),
      slots: (await slotStmt.all(c.id)).map((s) => ({ ...s }))
  });
  return { instance, clubs, coaches: details };
}

module.exports = { preview, applyImport, exportData, plan, LIMITS, parseWeekday, getInstanceId };
