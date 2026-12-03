// Short notes for the signed-in user, e.g. "@x joined GitMatch and has your
// connection request". Mounted at /api.
//
//   GET  /api/notifications        { notifications: [...unread, newest first] }
//   POST /api/notifications/read   marks them all read

const express = require('express');
const { db } = require('../db');

const router = express.Router();

function requireLogin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Sign in to see notifications.' });
  next();
}

router.get('/notifications', requireLogin, async (req, res) => {
  try {
    const notifications = await db.any(
      `SELECT notification_id, body, link, created_at FROM notifications
        WHERE username = $1 AND read_at IS NULL
        ORDER BY created_at DESC LIMIT 20`,
      [req.session.user.username]
    );
    res.json({ notifications });
  } catch (err) {
    console.error('Notifications:', err);
    res.status(500).json({ error: 'Could not load notifications.' });
  }
});

router.post('/notifications/read', requireLogin, async (req, res) => {
  try {
    const result = await db.result(
      'UPDATE notifications SET read_at = NOW() WHERE username = $1 AND read_at IS NULL',
      [req.session.user.username]
    );
    res.json({ marked: result.rowCount });
  } catch (err) {
    console.error('Notifications read:', err);
    res.status(500).json({ error: 'Could not update notifications.' });
  }
});

module.exports = router;
