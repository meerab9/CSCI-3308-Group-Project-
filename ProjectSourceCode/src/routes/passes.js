// Pass on someone in Matches so they stay hidden, and undo it. Mounted at /api.
//
//   GET    /api/passes             { passes: [{ username, full_name, github, profile_picture, is_placeholder, created_at }] }
//   POST   /api/passes/:username   pass on them
//   DELETE /api/passes/:username   undo

const express = require('express');
const { db } = require('../db');

const router = express.Router();

function requireLogin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Sign in to manage passes.' });
  next();
}

router.get('/passes', requireLogin, async (req, res) => {
  try {
    const passes = await db.any(
      `SELECT u.username, u.full_name, u.github, u.profile_picture, u.is_placeholder, p.created_at
         FROM passes p JOIN users u ON u.username = p.passed
        WHERE p.username = $1
        ORDER BY p.created_at DESC`,
      [req.session.user.username]
    );
    res.json({ passes });
  } catch (err) {
    console.error('Passes:', err);
    res.status(500).json({ error: 'Could not load your passes.' });
  }
});

router.post('/passes/:username', requireLogin, async (req, res) => {
  const me = req.session.user.username;
  const other = req.params.username;
  if (other === me) return res.status(400).json({ error: "You can't pass on yourself." });
  try {
    const exists = await db.oneOrNone('SELECT 1 FROM users WHERE username = $1', [other]);
    if (!exists) return res.status(404).json({ error: `No user named @${other}.` });
    await db.none('INSERT INTO passes (username, passed) VALUES ($1, $2) ON CONFLICT DO NOTHING', [me, other]);
    res.status(201).json({ status: 'passed' });
  } catch (err) {
    console.error('Pass:', err);
    res.status(500).json({ error: 'Could not save this pass.' });
  }
});

router.delete('/passes/:username', requireLogin, async (req, res) => {
  try {
    const result = await db.result('DELETE FROM passes WHERE username = $1 AND passed = $2',
      [req.session.user.username, req.params.username]);
    if (!result.rowCount) return res.status(404).json({ error: `You haven't passed on @${req.params.username}.` });
    res.json({ status: 'undone' });
  } catch (err) {
    console.error('Undo pass:', err);
    res.status(500).json({ error: 'Could not undo this pass.' });
  }
});

module.exports = router;
