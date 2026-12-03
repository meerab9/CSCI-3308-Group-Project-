// Brings the database up to date every time the server starts.
//
// Why: Postgres only runs src/init_data/*.sql the FIRST time a Docker volume
// is created. Anyone whose local database is older than the latest schema
// (or was left empty by a failed setup) would otherwise get "column does not
// exist" / "relation does not exist" errors until they ran
// `docker compose down -v`. This fixes that automatically, without deleting
// anyone's data, and also sets up a brand-new Render database on first boot.
//
// Everything here is safe to run any number of times: the init_data files use
// CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS, and the upgrades below
// only add what's missing.

const fs = require('fs');
const path = require('path');
const { db } = require('../db');

const INIT_DIR = path.join(__dirname, '..', 'init_data');

// Table/column definitions. Run on every start.
const SCHEMA_FILES = ['001_create.sql', '002_discover_schema.sql', '004_placeholders.sql'];

// Demo users for Discover. Only loaded into a database that has no users yet,
// so deleting a demo user doesn't bring them back on the next restart.
const SAMPLE_DATA_FILE = '003_discover_sample_data.sql';

// Changes made to tables after they were first created. CREATE TABLE IF NOT
// EXISTS skips tables that already exist, so older databases need these.
// "IF EXISTS" makes them no-ops on a brand-new, empty database.
const UPGRADES = `
  ALTER TABLE IF EXISTS users ALTER COLUMN password DROP NOT NULL;
  ALTER TABLE IF EXISTS connections ADD COLUMN IF NOT EXISTS message VARCHAR(300);
  ALTER TABLE IF EXISTS connections ADD COLUMN IF NOT EXISTS responded_at TIMESTAMP;
  ALTER TABLE IF EXISTS messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMP;
`;

const readSql = (file) => fs.readFileSync(path.join(INIT_DIR, file), 'utf8');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The database container can take a few seconds to start, so wait for it.
async function waitForDatabase({ attempts = 30, delayMs = 2000 } = {}) {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      await db.one('SELECT 1 AS ok');
      return;
    } catch (err) {
      if (i === attempts) throw err;
      console.log(`Waiting for the database (attempt ${i}/${attempts}): ${err.message}`);
      await sleep(delayMs);
    }
  }
}

async function ensureSchema(options) {
  await waitForDatabase(options);

  const { exists: hadUsersTable } = await db.one("SELECT to_regclass('public.users') IS NOT NULL AS exists");
  // GitHub-only placeholders ("gh:<login>") don't count: a database with only
  // those still gets the sample users.
  const userCount = hadUsersTable
    ? (await db.one("SELECT COUNT(*)::int AS n FROM users WHERE username NOT LIKE 'gh:%'")).n
    : 0;

  // Upgrades first: 001 creates an index on messages.read_at, which would
  // fail on an older messages table that doesn't have that column yet.
  await db.none(UPGRADES);
  for (const file of SCHEMA_FILES) {
    await db.none(readSql(file));
  }

  if (userCount === 0 && fs.existsSync(path.join(INIT_DIR, SAMPLE_DATA_FILE))) {
    await db.none(readSql(SAMPLE_DATA_FILE));
    console.log('Database was empty: loaded the Discover sample users.');
  }

  console.log('Database schema is up to date.');
}

module.exports = { ensureSchema, waitForDatabase };
