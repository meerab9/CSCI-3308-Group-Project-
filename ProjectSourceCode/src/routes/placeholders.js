// Add someone to GitMatch by their GitHub username before they've joined.
// Mounted at /api in app.js. See lib/placeholders.js.
//
//   POST /api/placeholders  { github }  -> 201 { user } | 200 { user } | 200 { existing } | 4xx/5xx { error }

const express = require('express');
const { addPlaceholder } = require('../lib/placeholders');

const router = express.Router();

router.post('/placeholders', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Sign in to add people.' });
  try {
    const { status, body } = await addPlaceholder(req.session.user.username, (req.body || {}).github);
    res.status(status).json(body);
  } catch (err) {
    console.error('Add from GitHub:', err);
    res.status(500).json({ error: 'Could not add this person.' });
  }
});

module.exports = router;
