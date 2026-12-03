// GitHub-only people ("placeholders"): anyone can add someone to GitMatch by
// their GitHub username before that person has joined. The placeholder is a
// users row with username "gh:<login>" and is_placeholder = true (see
// init_data/004_placeholders.sql), built from their public GitHub profile and
// repos, so it shows up in everyone's Matches and is scored like anyone else.
//
// Nobody can log in as a placeholder (no password, no sign-in identity), so it
// can receive connection requests but never accept or send them. When the
// real person proves they own the GitHub account (signing up with GitHub or
// "Connect with GitHub"), claimPlaceholder() moves everything to their real
// account and deletes the placeholder. They can also remove it instead
// (removePlaceholder), which stops anyone adding them again.

const { db } = require('../db');
const { toLogin, fetchPublicProfile, listRepos, repoToProject, isTechnology } = require('./github');

const PREFIX = 'gh:';
const MAX_ADDS_PER_DAY = 20;
const MAX_PROJECTS = 10;
const STALE_DAYS = 90;

const placeholderUsername = login => PREFIX + login.toLowerCase();
const isPlaceholderUsername = username => String(username || '').startsWith(PREFIX);
const cut = (value, max) => (value ? String(value).trim().slice(0, max) || null : null);

// The real account that has verified this GitHub account, if any.
function verifiedOwner(t, login, githubId) {
  return t.oneOrNone(
    `SELECT u.username FROM users u
       JOIN user_identities i ON i.username = u.username AND i.provider = 'github'
      WHERE NOT u.is_placeholder
        AND (lower(u.github) = lower($1) OR ($2::text IS NOT NULL AND i.provider_id = $2::text))
      LIMIT 1`,
    [login, githubId == null ? null : String(githubId)]
  );
}

function findPlaceholder(t, login, githubId) {
  return t.oneOrNone(
    `SELECT username, github, github_id FROM users
      WHERE is_placeholder AND (username = $1 OR ($2::bigint IS NOT NULL AND github_id = $2::bigint))
      LIMIT 1`,
    [placeholderUsername(login), githubId == null ? null : githubId]
  );
}

// Adds someone by GitHub username. Returns { status, body } for the route:
//   201 { user }      a new placeholder
//   200 { user }      a placeholder someone already added
//   200 { existing }  they're already on GitMatch under this username
//   400 / 403 / 404 / 429 / 502 { error }
async function addPlaceholder(adder, rawLogin) {
  const login = toLogin(rawLogin);
  if (!login) return { status: 400, body: { error: 'Enter a GitHub username, like octocat.' } };

  const owner = await verifiedOwner(db, login, null);
  if (owner) return { status: 200, body: { existing: owner.username } };
  const known = await findPlaceholder(db, login, null);
  if (known) return { status: 200, body: { user: { username: known.username, github: known.github } } };

  const { n } = await db.one(
    `SELECT COUNT(*)::int AS n FROM users
      WHERE is_placeholder AND added_by = $1 AND created_at > NOW() - INTERVAL '1 day'`,
    [adder]
  );
  if (n >= MAX_ADDS_PER_DAY) {
    return { status: 429, body: { error: `You can add up to ${MAX_ADDS_PER_DAY} people a day. Try again tomorrow.` } };
  }

  let profile;
  try {
    profile = await fetchPublicProfile(login);
  } catch (err) {
    console.warn('Add from GitHub:', err.message);
    return { status: 502, body: { error: "Couldn't reach GitHub. Please try again in a minute." } };
  }
  if (!profile) return { status: 404, body: { error: `There's no GitHub user named @${login}.` } };

  const optedOut = await db.oneOrNone('SELECT 1 FROM placeholder_optouts WHERE github_id = $1', [profile.id]);
  if (optedOut) return { status: 403, body: { error: `@${profile.login} asked not to be added to GitMatch.` } };

  // Renamed on GitHub since someone added or verified them?
  const ownerById = await verifiedOwner(db, profile.login, profile.id);
  if (ownerById) return { status: 200, body: { existing: ownerById.username } };
  const knownById = await findPlaceholder(db, profile.login, profile.id);
  if (knownById) return { status: 200, body: { user: { username: knownById.username, github: knownById.github } } };

  let repos = [];
  try {
    repos = await listRepos(profile.login);
  } catch (err) {
    console.warn('Add from GitHub (repos):', err.message); // still add them, just without projects
  }
  const projects = repos.filter(r => !r.archived).slice(0, MAX_PROJECTS).map(repoToProject);

  const username = placeholderUsername(profile.login);
  const created = await db.tx(async t => {
    const row = await t.oneOrNone(
      `INSERT INTO users (username, password, profile_picture, github, full_name, bio, location,
                          is_placeholder, github_id, added_by)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, true, $7, $8)
       ON CONFLICT DO NOTHING
       RETURNING username`,
      [username, cut(profile.avatar_url, 255), profile.login, cut(profile.name, 100), cut(profile.bio, 1000),
        cut(profile.location, 100), profile.id, adder]
    );
    if (!row) return false; // added by someone else a moment ago
    // Oldest first so the most recently pushed repo is the newest project.
    for (const p of projects.reverse()) {
      await t.none(
        `INSERT INTO projects (username, project_name, description, project_url, technologies, created_at)
         VALUES ($1, $2, $3, $4, $5, clock_timestamp())`,
        [username, p.project_name, p.description, p.project_url, p.technologies]
      );
    }
    return true;
  });

  return {
    status: created ? 201 : 200,
    body: { user: { username, github: profile.login, full_name: profile.name, projects: projects.length } },
  };
}

// The placeholder for a GitHub account and how many requests it has waiting,
// or null. Used on the sign-up page to offer "join" or "remove me".
async function placeholderFor(githubId, login) {
  const ph = await findPlaceholder(db, login || '', githubId);
  if (!ph) return null;
  const { n } = await db.one(
    "SELECT COUNT(*)::int AS n FROM connections WHERE addressee = $1 AND status = 'pending'", [ph.username]
  );
  return { username: ph.username, requests: n };
}

const tableExists = async (t, name) => (await t.one('SELECT to_regclass($1) IS NOT NULL AS ok', [name])).ok;

// Moves a placeholder onto the real account that just verified the same
// GitHub account, inside the caller's transaction `t`. Returns how many
// connection requests were handed over (0 if there was no placeholder).
async function claimPlaceholder(t, realUsername, githubId, login) {
  const ph = await findPlaceholder(t, login || '', githubId);
  if (!ph || ph.username === realUsername) return { moved: 0 };
  const from = ph.username;

  // Connection requests: keep each one unless it would duplicate something
  // the real account already has with that person, or it's from themselves.
  const incoming = await t.any(
    'SELECT requester, status, message, created_at FROM connections WHERE addressee = $1', [from]
  );
  const moved = [];
  for (const r of incoming) {
    if (r.requester === realUsername) continue;
    const clash = await t.oneOrNone(
      `SELECT 1 FROM connections
        WHERE (requester = $1 AND addressee = $2) OR (requester = $2 AND addressee = $1)`,
      [r.requester, realUsername]
    );
    if (clash) continue;
    await t.none(
      `INSERT INTO connections (requester, addressee, status, message, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [r.requester, realUsername, r.status, r.message, r.created_at]
    );
    if (r.status === 'pending') moved.push(r.requester);
  }

  // People who passed on the placeholder keep passing on the real person.
  await t.none(
    `INSERT INTO passes (username, passed, created_at)
     SELECT username, $2, created_at FROM passes WHERE passed = $1 AND username <> $2
     ON CONFLICT DO NOTHING`,
    [from, realUsername]
  );

  // Their repos, unless the real account already has the same one.
  await t.none(
    `UPDATE projects SET username = $2
      WHERE username = $1
        AND (project_url IS NULL OR lower(project_url) NOT IN (
              SELECT lower(project_url) FROM projects WHERE username = $2 AND project_url IS NOT NULL))`,
    [from, realUsername]
  );

  // Laya already sorted their projects into areas; keep that.
  if (await tableExists(t, 'public.laya_areas')) {
    await t.none(
      `INSERT INTO laya_areas (username, input_hash, areas, updated_at)
       SELECT $2, input_hash, areas, updated_at FROM laya_areas WHERE username = $1
       ON CONFLICT (username) DO NOTHING`,
      [from, realUsername]
    );
  }

  for (const requester of moved) {
    await t.none(
      'INSERT INTO notifications (username, body, link) VALUES ($1, $2, $3)',
      [requester, `@${realUsername} (GitHub @${login || ph.github}) joined GitMatch and has your connection request.`, '/messages']
    );
  }

  await t.none('DELETE FROM users WHERE username = $1', [from]);
  return { moved: moved.length, from };
}

// The owner of a GitHub account removes their placeholder and stops anyone
// adding them again. Requests to it disappear without telling the senders,
// like a declined request.
async function removePlaceholder(githubId, login) {
  return db.tx(async t => {
    const ph = await findPlaceholder(t, login || '', githubId);
    if (ph) await t.none('DELETE FROM users WHERE username = $1', [ph.username]);
    await t.none('INSERT INTO placeholder_optouts (github_id) VALUES ($1) ON CONFLICT DO NOTHING', [githubId]);
    return Boolean(ph);
  });
}

// Drops non-technology GitHub topics (e.g. "palestine", "status-bar") from
// placeholder projects added before repoToProject filtered them. Run at
// startup; only touches placeholders, never what real users chose.
async function cleanPlaceholderTechnologies() {
  const rows = await db.any(
    `SELECT p.project_id, p.technologies FROM projects p
       JOIN users u ON u.username = p.username
      WHERE u.is_placeholder AND p.technologies IS NOT NULL`
  );
  let changed = 0;
  for (const row of rows) {
    const kept = row.technologies.filter(isTechnology);
    if (kept.length !== row.technologies.length) {
      await db.none('UPDATE projects SET technologies = $2 WHERE project_id = $1', [row.project_id, kept]);
      changed += 1;
    }
  }
  return changed;
}

// Placeholders nobody has reached out to, older than STALE_DAYS. Run at startup.
async function cleanupStalePlaceholders() {
  const res = await db.result(
    `DELETE FROM users u
      WHERE u.is_placeholder
        AND u.created_at < NOW() - make_interval(days => $1)
        AND NOT EXISTS (SELECT 1 FROM connections c WHERE c.addressee = u.username)`,
    [STALE_DAYS]
  );
  return res.rowCount;
}

module.exports = {
  addPlaceholder,
  claimPlaceholder,
  placeholderFor,
  removePlaceholder,
  cleanupStalePlaceholders,
  cleanPlaceholderTechnologies,
  isPlaceholderUsername,
  placeholderUsername,
};
