// Starts the server. All routes/middleware live in app.js so tests can
// import the Express app directly without this file's app.listen() ever
// running (and without binding to port 3000).

const app = require('./app');
const { ensureSchema } = require('./lib/schema');
const { cleanupStalePlaceholders, cleanPlaceholderTechnologies } = require('./lib/placeholders');

const port = process.env.PORT || 3000;

// Safety net: Express 4 doesn't catch errors thrown inside async routes, and
// Node shuts the whole server down on an unhandled promise rejection. Log it
// instead, so one bad request can't take the site down for everyone.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled error (server kept running):', err);
});

// Make sure every table and column exists before taking requests, so older or
// empty local databases (and a fresh Render database) just work.
ensureSchema()
  // GitHub-only placeholders nobody contacted in 90 days (lib/placeholders.js).
  .then(() => cleanupStalePlaceholders())
  .then((n) => { if (n) console.log(`Removed ${n} unused GitHub-only profile(s).`); })
  .then(() => cleanPlaceholderTechnologies())
  .then((n) => { if (n) console.log(`Cleaned topics on ${n} GitHub-only project(s).`); })
  .catch((err) => {
    console.error('Could not update the database schema:', err.message || err);
  })
  .finally(() => {
    app.listen(port, () => {
      console.log(`Server listening on port ${port}`);
    });
  });
