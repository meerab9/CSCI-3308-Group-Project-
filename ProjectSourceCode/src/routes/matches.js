// JSON API for matching. Mounted at /api in app.js:
//
//   GET /api/matches        candidates, best match first (unranked until
//                           rankMatches in lib/matching.js is implemented)
//   GET /api/matches/data   the algorithm's raw input: { me, candidates }

const express = require('express');
const { getMatchProfile, getMatchCandidates, rankMatches } = require('../lib/matching');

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
  if (data) res.json({ matches: rankMatches(data.me, data.candidates) });
});

router.get('/matches/data', requireLogin, async (req, res) => {
  const data = await loadMatchData(req, res);
  if (data) res.json(data);
});

module.exports = router;
