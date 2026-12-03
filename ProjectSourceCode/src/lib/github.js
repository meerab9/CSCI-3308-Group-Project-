// Public GitHub data:
//   - for the matching algorithm: which languages each user writes and what
//     topics their repos are tagged with (getGithubStats)
//   - for "Import from GitHub": a connected user's repos, turned into profile
//     projects (connectedGithub, listRepos, repoToProject)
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

// One API call: the user's 100 most recently pushed repos, forks skipped.
// Returns null if there's no such GitHub user.
async function ownRepos(login) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'GitMatch' };
  const auth = authHeader();
  if (auth) headers.Authorization = auth;

  const res = await fetch(
    `https://api.github.com/users/${encodeURIComponent(login)}/repos?per_page=100&sort=pushed&type=owner`,
    { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${login}`);
  return (await res.json()).filter(r => !r.fork);
}

// A GitHub user's public profile, or null if there's no such user.
// Used to add GitHub-only people (lib/placeholders.js).
async function fetchPublicProfile(login) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'GitMatch' };
  const auth = authHeader();
  if (auth) headers.Authorization = auth;

  const res = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`,
    { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${login}`);
  const u = await res.json();
  if (u.type && u.type !== 'User') return null; // organizations can't join
  return {
    id: u.id,
    login: u.login,
    name: u.name || null,
    bio: u.bio || null,
    avatar_url: u.avatar_url || null,
    location: u.location || null,
  };
}

async function fetchFromGithub(login) {
  const repos = await ownRepos(login);
  if (!repos) return { login, found: false, languages: {}, topics: [], repo_count: 0 };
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

// ---------- Import from GitHub ----------

// The GitHub username of someone who connected GitHub (signed up with it or
// used "Connect with GitHub"), or null. Only these users can import repos, so
// the repos listed are known to be theirs.
async function connectedGithub(username) {
  const row = await db.oneOrNone(
    `SELECT u.github FROM users u
      WHERE u.username = $1
        AND EXISTS (SELECT 1 FROM user_identities i
                     WHERE i.username = u.username AND i.provider = 'github')`,
    [username]
  );
  const login = row && (row.github || '').trim();
  return login && LOGIN_RE.test(login) ? login : null;
}

// Repos a user can import, most recently pushed first. Leaves out forks and
// the special <login>/<login> profile README repo. Throws if GitHub is down.
async function listRepos(login) {
  const repos = (await ownRepos(login)) || [];
  return repos
    .filter(r => r.name.toLowerCase() !== login.toLowerCase())
    .map(r => ({
      name: r.name,
      description: r.description || '',
      url: r.html_url,
      language: r.language || null,
      topics: r.topics || [],
      stars: r.stargazers_count || 0,
      archived: Boolean(r.archived),
      pushed_at: r.pushed_at,
    }));
}

// GitHub topics that name a technology. Topics are free-form tags, so a repo
// can be tagged "palestine" or "status-bar"; only these count as skills.
const TECH_TOPICS = new Set(`
  python javascript typescript rust go golang java kotlin swift c cpp csharp ruby php scala
  haskell elixir erlang clojure lua perl r julia dart zig nim ocaml fsharp nix bash shell
  powershell sql html css sass scss webassembly wasm solidity matlab assembly verilog vhdl
  react reactjs nextjs vue vuejs nuxt svelte sveltekit angular solidjs remix astro htmx
  express nodejs node deno bun django flask fastapi rails ruby-on-rails laravel spring
  spring-boot dotnet aspnet flutter react-native electron tauri tailwindcss bootstrap jquery
  graphql grpc websocket rest-api unity unreal-engine godot pygame bevy opengl vulkan webgl
  threejs pytorch tensorflow keras scikit-learn pandas numpy jupyter machine-learning
  deep-learning llm nlp computer-vision data-science data-analysis langchain huggingface
  docker kubernetes terraform ansible aws gcp azure serverless linux nixos neovim vim emacs
  github-actions postgresql postgres mysql sqlite mongodb redis firebase supabase prisma
  elasticsearch kafka blockchain ethereum web3 smart-contracts arduino raspberry-pi esp32
  embedded iot robotics ros compiler interpreter operating-system kernel game-engine
  game-development cli tui android ios
`.split(/\s+/).filter(Boolean));

// Keeps languages (GitHub language names are capitalized, like "Rust" or
// "C++") and technology topics; drops every other topic (topics are always
// lowercase slugs).
const isTechnology = t => !/^[a-z0-9-]+$/.test(t) || TECH_TOPICS.has(t);

// A repo from listRepos as a row for the projects table. Its main language
// and technology topics become the project's technologies, which Matches uses.
function repoToProject(repo) {
  const seen = new Set();
  const technologies = [repo.language, ...repo.topics]
    .filter(t => t && isTechnology(t) && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, 10);
  return {
    project_name: repo.name.slice(0, 150),
    description: (repo.description || '').trim().slice(0, 1000) || null,
    project_url: repo.url,
    technologies,
  };
}

module.exports = { getGithubStats, toLogin, connectedGithub, listRepos, repoToProject, fetchPublicProfile, isTechnology };
