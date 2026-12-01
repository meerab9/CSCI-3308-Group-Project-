// Everything the matching algorithm needs lives in this file:
//   1. getMatchProfile / getMatchCandidates load each user's datapoints.
//   2. rankMatches is where the algorithm itself will go.
// routes/matches.js exposes both as JSON.

const { db } = require('../db');

// One row per user. Free-text interests are split into lists in toProfile().
// Passwords, sign-in identities, and profile pictures are left out on purpose.
const PROFILE_SQL = `
  SELECT
    u.username, u.full_name, u.github, u.school, u.major, u.location, u.bio,
    u.looking_for, u.cs_interests, u.other_interests,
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

// Everyone this user could match with: not themselves, and nobody they already
// have a connection row with (same rule as the Discover page).
async function getMatchCandidates(username) {
  const rows = await db.any(
    `${PROFILE_SQL}
      WHERE u.username <> $1
        AND NOT EXISTS (
          SELECT 1 FROM connections c
           WHERE (c.requester = $1 AND c.addressee = u.username)
              OR (c.requester = u.username AND c.addressee = $1))
      ORDER BY u.created_at DESC, u.username`,
    [username]
  );
  return rows.map(toProfile);
}

// TODO: matching algorithm goes here. Compare `me` with each candidate and
// return the candidates best match first, replacing the null score.
// Until then everyone is returned newest first with score: null.
function rankMatches(me, candidates) {
  return candidates.map(candidate => ({ ...candidate, score: null }));
}

module.exports = { getMatchProfile, getMatchCandidates, rankMatches };
