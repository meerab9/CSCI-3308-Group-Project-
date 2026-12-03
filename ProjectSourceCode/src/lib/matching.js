// The matching algorithm.
//   1. getMatchProfile / getMatchCandidates load each user's datapoints.
//   2. rankMatches scores every candidate against the logged-in user (see the
//      "Scoring" section below) and returns them best match first.
// routes/matches.js adds each user's GitHub data (lib/github.js) and exposes
// the results as JSON.

const { db } = require('../db');
const { isTechnology } = require('./github');

// One row per user. Free-text interests are split into lists in toProfile().
// Passwords, sign-in identities, and profile pictures are left out on purpose.
const PROFILE_SQL = `
  SELECT
    u.username, u.full_name, u.profile_picture, u.github, u.school, u.major, u.location, u.bio,
    u.looking_for, u.cs_interests, u.other_interests, u.is_placeholder,
    COALESCE((SELECT json_agg(s.skill_name ORDER BY s.skill_name)
                FROM user_skills us JOIN skills s ON s.skill_id = us.skill_id
               WHERE us.username = u.username), '[]'::json) AS skills,
    COALESCE((SELECT json_agg(i.interest_name ORDER BY i.interest_name)
                FROM user_interests ui JOIN interests i ON i.interest_id = ui.interest_id
               WHERE ui.username = u.username), '[]'::json) AS interests,
    COALESCE((SELECT json_agg(json_build_object(
                       'project_name', p.project_name,
                       'description', p.description,
                       'project_url', p.project_url,
                       'technologies', p.technologies) ORDER BY p.created_at DESC)
                FROM projects p WHERE p.username = u.username), '[]'::json) AS projects,
    COALESCE((SELECT json_agg(json_build_object(
                       'prompt', up.prompt, 'answer', up.answer) ORDER BY up.prompt_id)
                FROM user_prompts up WHERE up.username = u.username), '[]'::json) AS prompts
  FROM users u`;

// "AI, web dev, " -> ['AI', 'web dev']
function splitList(text) {
  return (text || '').split(',').map(item => item.trim()).filter(Boolean);
}

function toProfile(row) {
  return {
    ...row,
    cs_interests: splitList(row.cs_interests),
    other_interests: splitList(row.other_interests),
  };
}

// The logged-in user's datapoints, or null if the account no longer exists.
async function getMatchProfile(username) {
  const row = await db.oneOrNone(`${PROFILE_SQL} WHERE u.username = $1`, [username]);
  return row && toProfile(row);
}

// Everyone this user could match with: not themselves, nobody they already
// have a connection row with (same rule as the Discover page), and nobody they
// passed on. Includes GitHub-only placeholders (is_placeholder; see
// lib/placeholders.js).
async function getMatchCandidates(username) {
  const rows = await db.any(
    `${PROFILE_SQL}
      WHERE u.username <> $1
        AND NOT EXISTS (
          SELECT 1 FROM connections c
           WHERE (c.requester = $1 AND c.addressee = u.username)
              OR (c.requester = u.username AND c.addressee = $1))
        AND NOT EXISTS (SELECT 1 FROM passes p WHERE p.username = $1 AND p.passed = u.username)
      ORDER BY u.created_at DESC, u.username`,
    [username]
  );
  return rows.map(toProfile);
}


// *****************************************************
// Scoring
// *****************************************************
//
// Each candidate gets up to four sub-scores between 0 and 1:
//
//   tech       skills, project technologies, GitHub languages and repo topics
//   interests  interests, CS interests and other interests
//   github     how similar the mix of languages in the two users' GitHub repos
//              is (cosine similarity of their repo counts per language)
//   context    same school / major / location
//
// tech and interests use IDF-weighted cosine similarity: a shared tag counts
// more the rarer it is among everyone being compared, so sharing "Rust" says
// more than sharing "Python".
//
// The first three are the core score (a weighted average). A part the
// logged-in user has no data for (say, no GitHub) is left out, so you're never
// marked down for your own empty fields; a part only the candidate is missing
// counts as 0, so people with real overlap outrank empty profiles. Context is
// a small bonus on top (15%), since most users share a school. Wanting only
// "study" vs only "friends" costs 40%. The result is shown as a percentage on
// a square-root curve, which spreads out the low end where real overlaps land.

const CORE_WEIGHTS = { tech: 0.4, interests: 0.3, github: 0.3 };
const CONTEXT_SHARE = 0.15;
const CONTEXT_WEIGHTS = { school: 0.5, major: 0.3, location: 0.2 };
const LOOKING_FOR_MISMATCH = 0.6;

const ALIASES = {
  js: 'javascript', ts: 'typescript', py: 'python', golang: 'go', 'c sharp': 'c#',
  'node': 'node.js', nodejs: 'node.js', 'react.js': 'react', reactjs: 'react',
  postgres: 'postgresql', ml: 'machine learning', ai: 'artificial intelligence',
  'web dev': 'web development', webdev: 'web development',
};

// "Machine-Learning " -> "machine learning", "JS" -> "javascript"
function normTag(tag) {
  const t = String(tag).toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return ALIASES[t] || t;
}

// Map of normalized tag -> how to display it (first spelling seen wins).
function tagMap(items) {
  const map = new Map();
  for (const item of items) {
    if (!item) continue;
    const key = normTag(item);
    if (key && !map.has(key)) map.set(key, String(item).trim());
  }
  return map;
}

// GitHub languages that say little about what someone builds.
const NOISE_LANGUAGES = new Set([
  'HTML', 'CSS', 'SCSS', 'Less', 'Shell', 'Makefile', 'Dockerfile', 'Batchfile',
  'PowerShell', 'Procfile', 'Roff', 'TeX', 'Jupyter Notebook', 'Nix', 'Vim Script',
]);

function features(user, githubStats) {
  const gh = githubStats.get(user.github) || null;
  return {
    user,
    gh,
    tech: tagMap([
      ...(user.skills || []),
      ...(user.projects || []).flatMap(p => p.technologies || []),
      ...(gh ? Object.keys(gh.languages).filter(l => !NOISE_LANGUAGES.has(l)) : []),
      ...(gh ? gh.topics.filter(isTechnology) : []), // not every topic is a skill
    ]),
    interests: tagMap([
      ...(user.interests || []), ...(user.cs_interests || []), ...(user.other_interests || []),
      // CS areas Laya read from interests and project descriptions (lib/laya.js), if enabled
      ...(user.ai_areas || []),
    ]),
  };
}

// Inverse document frequency of every tag across the whole pool.
function idfTable(pool, field) {
  const df = new Map();
  pool.forEach(f => f[field].forEach((_, tag) => df.set(tag, (df.get(tag) || 0) + 1)));
  const n = pool.length;
  const idf = new Map();
  df.forEach((count, tag) => idf.set(tag, Math.log((n + 1) / (count + 1)) + 1));
  return idf;
}

// IDF-weighted cosine similarity of two tag sets, plus the shared tags
// (rarest first). null when either side has no tags.
function tagSimilarity(a, b, idf) {
  if (!a.size || !b.size) return null;
  const w = tag => (idf.get(tag) || 1) ** 2;
  let dot = 0, na = 0, nb = 0;
  const shared = [];
  a.forEach((_, tag) => {
    na += w(tag);
    if (b.has(tag)) { dot += w(tag); shared.push(tag); }
  });
  b.forEach((_, tag) => { nb += w(tag); });
  shared.sort((x, y) => w(y) - w(x));
  return { score: dot / Math.sqrt(na * nb), shared: shared.map(t => a.get(t)) };
}

// Cosine similarity of two { language: repoCount } maps.
function languageSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  const shared = [];
  for (const [lang, n] of Object.entries(a)) {
    na += n * n;
    if (b[lang]) { dot += n * b[lang]; shared.push(lang); }
  }
  for (const n of Object.values(b)) nb += n * n;
  if (!na || !nb) return null;
  shared.sort((x, y) => a[y] * b[y] - a[x] * b[x]);
  return { score: dot / Math.sqrt(na * nb), shared };
}

const same = (x, y) => Boolean(x && y && String(x).trim().toLowerCase() === String(y).trim().toLowerCase());

function contextSimilarity(me, them) {
  let possible = 0, got = 0;
  const shared = {};
  for (const [field, weight] of Object.entries(CONTEXT_WEIGHTS)) {
    if (!me[field] || !them[field]) continue;
    possible += weight;
    if (same(me[field], them[field])) { got += weight; shared[field] = them[field]; }
  }
  return possible ? { score: got / possible, shared } : null;
}

function lookingForCompatible(a, b) {
  return !((a === 'study' && b === 'friends') || (a === 'friends' && b === 'study'));
}

const list = (items, max = 3) => items.slice(0, max).join(', ');

function topLanguages(gh, max = 3) {
  if (!gh) return [];
  return Object.entries(gh.languages).sort((x, y) => y[1] - x[1]).slice(0, max).map(([lang]) => lang);
}

function scorePair(mine, theirs, idf) {
  const parts = {
    tech: tagSimilarity(mine.tech, theirs.tech, idf.tech),
    interests: tagSimilarity(mine.interests, theirs.interests, idf.interests),
    github: mine.gh && theirs.gh ? languageSimilarity(mine.gh.languages, theirs.gh.languages) : null,
    context: contextSimilarity(mine.user, theirs.user),
  };

  // Core: weighted average over the parts *I* have data for.
  const mineHas = {
    tech: mine.tech.size > 0,
    interests: mine.interests.size > 0,
    github: Boolean(mine.gh),
  };
  let possible = 0, total = 0;
  for (const [name, weight] of Object.entries(CORE_WEIGHTS)) {
    if (!mineHas[name]) continue;
    possible += weight;
    total += weight * (parts[name] ? parts[name].score : 0);
  }
  const core = possible ? total / possible : 0;
  let raw = parts.context ? (1 - CONTEXT_SHARE) * core + CONTEXT_SHARE * parts.context.score : core;

  const compatible = lookingForCompatible(mine.user.looking_for, theirs.user.looking_for);
  if (!compatible) raw *= LOOKING_FOR_MISMATCH;

  // Human-readable reasons, strongest signal first.
  const reasons = [];
  if (parts.tech && parts.tech.shared.length) reasons.push(`You both use ${list(parts.tech.shared)}`);
  if (parts.github && parts.github.score >= 0.5 && parts.github.shared.length) {
    reasons.push(`Similar GitHub languages (${list(parts.github.shared, 2)})`);
  }
  if (parts.interests && parts.interests.shared.length) reasons.push(`Both into ${list(parts.interests.shared)}`);
  if (parts.context) {
    const { school, major, location } = parts.context.shared;
    if (school) reasons.push(`Both at ${school}`);
    if (major) reasons.push(`Both studying ${major}`);
    if (location && !school) reasons.push(`Both in ${location}`);
  }
  const lf = theirs.user.looking_for;
  if (compatible && lf === mine.user.looking_for && lf !== 'both') {
    reasons.push(lf === 'study' ? 'Both looking for study partners' : 'Both looking for friends');
  }

  return {
    score: Math.round(100 * Math.sqrt(Math.min(1, raw))),
    reasons,
    breakdown: Object.fromEntries(
      Object.entries(parts).map(([name, part]) => [name, part ? Math.round(part.score * 100) : null])
    ),
    shared: {
      tech: parts.tech ? parts.tech.shared : [],
      interests: parts.interests ? parts.interests.shared : [],
    },
  };
}

// Scores every candidate against `me` and returns them best match first.
// githubStats: Map of a user's `github` field -> cached GitHub stats.
function rankMatches(me, candidates, githubStats = new Map()) {
  const mine = features(me, githubStats);
  const pool = [mine, ...candidates.map(c => features(c, githubStats))];
  const idf = { tech: idfTable(pool, 'tech'), interests: idfTable(pool, 'interests') };

  return pool
    .slice(1)
    .map(theirs => ({
      ...theirs.user,
      ...scorePair(mine, theirs, idf),
      github_languages: topLanguages(theirs.gh),
    }))
    .sort((a, b) => b.score - a.score); // stable: ties stay newest first
}

// What the algorithm had to work with for the logged-in user, shown at the
// top of the Matches page so people know what to fill in.
function matchInputs(me, githubStats = new Map()) {
  const f = features(me, githubStats);
  return {
    tech_count: f.tech.size,
    interest_count: f.interests.size,
    github_connected: Boolean(f.gh),
    github_has_username: Boolean(me.github),
    github_languages: topLanguages(f.gh, 5),
  };
}

module.exports = { getMatchProfile, getMatchCandidates, rankMatches, matchInputs, normTag };
