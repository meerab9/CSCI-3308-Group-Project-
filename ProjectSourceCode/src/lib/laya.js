// Client for the Laya service (laya-service/ at the repo root, running on a
// Linode). Everything Laya-related in the app goes through this file.
//
//   screen(text)            1 + 2: check a connection intro or chat message
//                           -> { verdict: 'allow' | 'review' | 'block', flagged, ... } or null
//   recordFlag(...)         keeps "review"/"block" results for a moderator to look at
//   attachAreas(users)      3 + 4: adds user.ai_areas, CS areas Laya read from
//                           their interests and project descriptions
//
// Off unless LAYA_URL and LAYA_API_KEY are set. It fails open: if the service
// is down, slow or returns an error, screen() returns null, attachAreas()
// leaves profiles as they were, and the app behaves exactly as without Laya.
//
// Its two tables (laya_flags, laya_areas) are created here on first use, so
// nothing in lib/schema.js or init_data depends on Laya.

const crypto = require('crypto');
const { db } = require('../db');

const SCREEN_TIMEOUT_MS = Number(process.env.LAYA_TIMEOUT_MS || 2500);
const AREAS_TIMEOUT_MS = 20000;   // background work, nobody is waiting on it
const REFRESH_PER_REQUEST = 10;   // profiles re-classified per Matches load, at most

const enabled = () => Boolean(process.env.LAYA_URL && process.env.LAYA_API_KEY);

async function call(path, body, timeoutMs) {
  const url = process.env.LAYA_URL.replace(/\/+$/, '') + path;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.LAYA_API_KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Laya ${path}: HTTP ${res.status}`);
  return res.json();
}

let tablesReady = null;
function ensureTables() {
  tablesReady = tablesReady || db.none(`
    CREATE TABLE IF NOT EXISTS laya_flags (
      flag_id    SERIAL PRIMARY KEY,
      kind       VARCHAR(20) NOT NULL,           -- 'intro' or 'message'
      sender     VARCHAR(50) NOT NULL,
      recipient  VARCHAR(50) NOT NULL,
      body       TEXT NOT NULL,
      verdict    VARCHAR(10) NOT NULL,           -- 'review' (sent) or 'block' (not sent)
      result     JSONB NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS laya_areas (
      username   VARCHAR(50) PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE,
      input_hash CHAR(40) NOT NULL,              -- what the areas were computed from
      areas      TEXT[] NOT NULL DEFAULT '{}',
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );`).catch(err => { tablesReady = null; throw err; });
  return tablesReady;
}

// ---------------------------------------------------------------------------
// 1 + 2. Screening messages
// ---------------------------------------------------------------------------

async function screen(text) {
  if (!enabled() || !text) return null;
  try {
    return await call('/v1/screen', { text: String(text).slice(0, 2000) }, SCREEN_TIMEOUT_MS);
  } catch (err) {
    console.warn('Laya screen skipped:', err.message);
    return null;
  }
}

const isBlocked = result => Boolean(result && result.verdict === 'block');

// Saves review/block results. Never throws and never delays the response.
function recordFlag(kind, sender, recipient, body, result) {
  if (!result || result.verdict === 'allow') return;
  ensureTables()
    .then(() => db.none(
      `INSERT INTO laya_flags (kind, sender, recipient, body, verdict, result)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [kind, sender, recipient, body, result.verdict, result]
    ))
    .catch(err => console.warn('Laya flag not saved:', err.message));
}

const BLOCKED_MESSAGE = "This message wasn't sent because it looks like it breaks the community guidelines. Please reword it.";

// ---------------------------------------------------------------------------
// 3 + 4. CS areas from interests and projects
// ---------------------------------------------------------------------------

const splitList = text => (text || '').split(',').map(s => s.trim()).filter(Boolean);

// What Laya reads for one profile (the matching profile rows from lib/matching.js).
function areaInputs(user) {
  const interests = [
    ...(user.interests || []),
    ...(Array.isArray(user.cs_interests) ? user.cs_interests : splitList(user.cs_interests)),
  ];
  const projects = (user.projects || []).map(p => ({
    name: p.project_name || '',
    description: p.description || '',
    technologies: p.technologies || [],
  }));
  return { interests: [...new Set(interests)].slice(0, 40), projects: projects.slice(0, 60) };
}

const hashOf = inputs => crypto.createHash('sha1').update(JSON.stringify(inputs)).digest('hex');

async function classify(inputs) {
  const areas = new Set();
  if (inputs.interests.length) {
    const { results } = await call('/v1/interest-areas', { items: inputs.interests }, AREAS_TIMEOUT_MS);
    results.forEach(r => r.area && areas.add(r.area));
  }
  if (inputs.projects.length) {
    const { results } = await call('/v1/project-areas', { projects: inputs.projects }, AREAS_TIMEOUT_MS);
    results.forEach(r => r.area && areas.add(r.area));
  }
  return [...areas].sort();
}

const inFlight = new Set();

async function refresh(username, inputs, hash) {
  if (inFlight.has(username)) return;
  inFlight.add(username);
  try {
    const areas = await classify(inputs);
    await db.none(
      `INSERT INTO laya_areas (username, input_hash, areas, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (username) DO UPDATE SET input_hash = $2, areas = $3, updated_at = NOW()`,
      [username, hash, areas]
    );
  } catch (err) {
    console.warn(`Laya areas for @${username} skipped:`, err.message);
  } finally {
    inFlight.delete(username);
  }
}

// Sets user.ai_areas on each profile from the stored results, then re-classifies
// profiles whose interests or projects changed, in the background. A profile
// shows its new areas on the next Matches load. Never throws.
async function attachAreas(users) {
  if (!enabled() || !users.length) return users;
  try {
    await ensureTables();
    const rows = await db.any(
      'SELECT username, input_hash, areas FROM laya_areas WHERE username IN ($1:csv)',
      [users.map(u => u.username)]
    );
    const stored = new Map(rows.map(r => [r.username, r]));
    const stale = [];
    for (const user of users) {
      const row = stored.get(user.username);
      user.ai_areas = row ? row.areas : [];
      const inputs = areaInputs(user);
      const hash = hashOf(inputs);
      const empty = !inputs.interests.length && !inputs.projects.length;
      if (!empty && (!row || row.input_hash !== hash)) stale.push({ user, inputs, hash });
    }
    stale.slice(0, REFRESH_PER_REQUEST).forEach(s => { refresh(s.user.username, s.inputs, s.hash); });
  } catch (err) {
    console.warn('Laya areas unavailable:', err.message);
  }
  return users;
}

module.exports = { enabled, screen, isBlocked, recordFlag, attachAreas, BLOCKED_MESSAGE, areaInputs };
