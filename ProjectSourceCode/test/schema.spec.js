// Tests for the startup schema check (src/lib/schema.js), which lets older or
// empty local databases work without `docker compose down -v`.

const { expect } = require('chai');
const { db } = require('../src/db');
const { ensureSchema } = require('../src/lib/schema');

const columnsOf = async (table) =>
  (await db.any(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table]
  )).map((r) => r.column_name);

describe('Startup schema check', () => {
  it('can run twice in a row without errors (safe on every restart)', async () => {
    await ensureSchema({ attempts: 1 });
    await ensureSchema({ attempts: 1 });
  });

  it('leaves every table and column the app needs in place', async () => {
    await ensureSchema({ attempts: 1 });
    expect(await columnsOf('users')).to.include.members(['username', 'password', 'full_name', 'bio', 'major', 'location']);
    expect(await columnsOf('connections')).to.include.members(['status', 'message', 'responded_at']);
    expect(await columnsOf('messages')).to.include.members(['body', 'read_at']);
    for (const table of ['user_prompts', 'user_identities', 'skills', 'user_skills', 'interests', 'user_interests', 'projects']) {
      expect(await columnsOf(table), `${table} table`).to.not.be.empty;
    }
  });
});
