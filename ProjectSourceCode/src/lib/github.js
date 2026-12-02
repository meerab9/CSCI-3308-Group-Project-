// Public GitHub data for the matching algorithm: which languages each user
// writes and what topics their repos are tagged with.
//
// Results are cached in the github_stats table for a day. A user seen for the
// first time is fetched while the page waits (capped per request, with a
// timeout); a stale entry is served as-is and refreshed in the background.
//
// Auth: GITHUB_TOKEN if set, otherwise the OAuth app's client ID/secret, which
// raises GitHub's limit from 60 to 5,000 requests an hour. Tests never call
// GitHub (NODE_ENV=test) and only read the cache.

const { db } = require('../db');

const CACHE_HOURS = 24;
const MAX_WAIT_FETCHES = 12; // new logins fetched per request; the rest next time
const TIMEOUT_MS = 4000;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const inFlight = new Map();

function authHeader() {
  if (process.env.GITHUB_TOKEN) return `Bearer ${process.env.GITHUB_TOKEN}`;
  const { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } = process.env;
  if (id && secret) return 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64');
  return null;
}

// "Octocat" / "https://github.com/octocat" -> "octocat", or null if invalid.
function toLogin(github) {
  const v = (github || '').trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/^@/, '').replace(/\/+$/, '');
  return LOGIN_RE.test(v) ? v.toLowerCase() : null;
}

// One API call: the user's 100 most recently pushed repos (forks skipped).
async function fetchFromGithub(login) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'GitMatch' };
  const auth = authHeader();
  if (auth) headers.Authorization = auth;

  const res = await fetch(
    `https://api.github.com/users/${encodeURIComponent(login)}/repos?per_page=100&sort=pushed&type=owner`,
    { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }
  );
  if (res.status === 404) return { login, found: false, languages: {}, topics: [], repo_count: 0 };
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${login}`);

  const repos = (await res.json()).filter(r => !r.fork);
  const languages = {};
  const topics = new Set();
  for (const repo of repos) {
    if (repo.language) languages[repo.language] = (languages[repo.language] || 0) + 1;
    (repo.topics || []).forEach(t => topics.add(t));
  }
  return { login, found: true, languages, topics: [...topics], repo_count: repos.length };
}

async function refresh(login) {
  if (inFlight.has(login)) return inFlight.get(login);
  const job = fetchFromGithub(login)
    .then(stats =>
      db.none(
        `INSERT INTO github_stats (login, found, languages, topics, repo_count, fetched_at)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, NOW())
         ON CONFLICT (login) DO UPDATE SET
           found = EXCLUDED.found, languages = EXCLUDED.languages, topics = EXCLUDED.topics,
           repo_count = EXCLUDED.repo_count, fetched_at = NOW()`,
        [login, stats.found, JSON.stringify(stats.languages), JSON.stringify(stats.topics), stats.repo_count]
      ).then(() => stats)
    )
    .catch(err => {
      console.warn('GitHub stats:', err.message);
      return null;
    })
    .finally(() => inFlight.delete(login));
  inFlight.set(login, job);
  return job;
}

// { githubFieldValue -> stats } for every user that has a usable GitHub
// username. Users with no data (yet) are simply missing from the map.
async function getGithubStats(githubValues) {
  const logins = [...new Set(githubValues.map(toLogin).filter(Boolean))];
  if (!logins.length) return new Map();

  const rows = await db.any(
    `SELECT login, found, languages, topics, repo_count,
            fetched_at < NOW() - make_interval(hours => $2) AS stale
       FROM github_stats WHERE login IN ($1:csv)`,
    [logins, CACHE_HOURS]
  );
  const byLogin = new Map(rows.map(r => [r.login, r]));

  if (process.env.NODE_ENV !== 'test') {
    const missing = logins.filter(l => !byLogin.has(l));
    const fetched = await Promise.all(missing.slice(0, MAX_WAIT_FETCHES).map(refresh));
    fetched.filter(Boolean).forEach(s => byLogin.set(s.login, s));
    rows.filter(r => r.stale).forEach(r => refresh(r.login)); // background
  }

  const result = new Map();
  for (const value of githubValues) {
    const stats = byLogin.get(toLogin(value));
    if (stats && stats.found && stats.repo_count > 0) result.set(value, stats);
  }
  return result;
}

module.exports = { getGithubStats, toLogin };
