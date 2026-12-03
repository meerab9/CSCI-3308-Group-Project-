// JSON API for matching. Mounted at /api in app.js:
//
//   GET /api/matches        { me, matches }: candidates scored by
//                           rankMatches (lib/matching.js), best match first,
//                           and a summary of what "me" was matched on
//   GET /api/matches/data   the algorithm's raw profile input: { me, candidates }

const express = require('express');
const { getMatchProfile, getMatchCandidates, rankMatches, matchInputs } = require('../lib/matching');
const { getGithubStats } = require('../lib/github');
const laya = require('../lib/laya');

const router = express.Router();

function requireLogin(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Sign in to see matches.' });
  }
  next();
}

// Loads { me, candidates }, or sends the error response and returns null.
async function loadMatchData(req, res) {
  try {
    const { username } = req.session.user;
    const [me, candidates] = await Promise.all([getMatchProfile(username), getMatchCandidates(username)]);
    // Adds ai_areas from Laya when it's configured (lib/laya.js); never throws.
    if (me) await laya.attachAreas([me, ...candidates]);
    if (me) return { me, candidates };
    res.status(404).json({ error: 'User not found.' });
  } catch (err) {
    console.error('Matches error:', err);
    res.status(500).json({ error: 'Unable to load matches.' });
  }
  return null;
}

router.get('/matches', requireLogin, async (req, res) => {
  const data = await loadMatchData(req, res);
  if (!data) return;
  const { me, candidates } = data;

  // GitHub is a bonus signal: if it can't be reached, match on profiles alone.
  let githubStats = new Map();
  try {
    githubStats = await getGithubStats([me, ...candidates].map(u => u.github).filter(Boolean));
  } catch (err) {
    console.warn('Matches: GitHub data unavailable:', err.message);
  }

  res.json({
    me: matchInputs(me, githubStats),
    matches: rankMatches(me, candidates, githubStats),
  });
});

router.get('/matches/data', requireLogin, async (req, res) => {
  const data = await loadMatchData(req, res);
  if (data) res.json(data);
});

module.exports = router;
