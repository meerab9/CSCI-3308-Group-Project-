// "Import from GitHub": lists the signed-in user's public repos and adds the
// ones they pick to their profile as projects. Mounted at / in app.js.
//
//   GET  /github/import   the picker
//   POST /github/import   adds the checked repos (form field "repo", repeated)
//
// People get here right after signing up with GitHub (?next=welcome), after
// "Connect with GitHub" on their profile, or from an "Import" button.
// Only users who connected GitHub can import, so the repos are really theirs,
// and the list is fetched again on POST, so the form can only add repos that
// are on their GitHub account.

const express = require('express');
const { db } = require('../db');
const { connectedGithub, listRepos, repoToProject } = require('../lib/github');

const router = express.Router();

// Where to go when done. "welcome" is the last step of signing up with GitHub.
const NEXT = {
  welcome: '/discover?welcome=1',
  profile: '/profile',
  edit: '/profile/edit',
};

// A few common languages in GitHub's colors; everything else is green.
const LANGUAGE_COLORS = {
  JavaScript: '#f1e05a', TypeScript: '#3178c6', Python: '#3572A5', Java: '#b07219',
  'C++': '#f34b7d', C: '#555555', 'C#': '#178600', Go: '#00ADD8', Rust: '#dea584',
  Ruby: '#701516', PHP: '#4F5D95', Swift: '#F05138', Kotlin: '#A97BFF', HTML: '#e34c26',
  CSS: '#663399', Shell: '#89e051', 'Jupyter Notebook': '#DA5B0B', Dart: '#00B4AB',
  Handlebars: '#f7931e', R: '#198CE7', Scala: '#c22d40', Haskell: '#5e5086',
};

function requireLogin(req, res, next) {
  if (!req.session.user) return res.redirect('/login');
  next();
}

const pickNext = value => (Object.hasOwn(NEXT, value) ? value : 'profile');

// Lowercased URLs of the user's projects, to spot repos already on the profile.
async function projectUrls(username) {
  const rows = await db.any('SELECT project_url FROM projects WHERE username = $1 AND project_url IS NOT NULL', [username]);
  return new Set(rows.map(r => r.project_url.toLowerCase().replace(/\/+$/, '')));
}

const isOnProfile = (urls, repo) => urls.has(repo.url.toLowerCase().replace(/\/+$/, ''));

router.get('/github/import', requireLogin, async (req, res) => {
  const { username } = req.session.user;
  const next = pickNext(req.query.next);
  const welcome = next === 'welcome';

  try {
    const login = await connectedGithub(username);
    if (!login) return res.redirect(welcome ? NEXT.welcome : '/profile/edit');

    let repos = [];
    let failed = false;
    try {
      repos = await listRepos(login);
    } catch (err) {
      console.warn('GitHub import:', err.message);
      failed = true;
    }
    // Nothing to import right after sign-up: go straight to Matches.
    if (welcome && !failed && !repos.length) return res.redirect(NEXT.welcome);

    const urls = await projectUrls(username);
    const view = repos.map(repo => ({
      ...repo,
      onProfile: isOnProfile(urls, repo),
      color: LANGUAGE_COLORS[repo.language] || null,
      updated: repo.pushed_at
        ? new Date(repo.pushed_at).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
        : null,
    }));

    res.render('pages/github-import', {
      login,
      repos: view,
      newCount: view.filter(r => !r.onProfile).length,
      failed,
      welcome,
      next,
      doneUrl: NEXT[next],
      message: req.query.connected ? `GitHub connected as @${login}.` : undefined,
    });
  } catch (err) {
    console.error('GitHub import page:', err);
    res.status(500).send('Unable to load your GitHub repos.');
  }
});

router.post('/github/import', requireLogin, async (req, res) => {
  const { username } = req.session.user;
  const next = pickNext(req.body.next);
  const picked = new Set([].concat(req.body.repo || []).map(String));
  if (!picked.size) return res.redirect(NEXT[next]);

  try {
    const login = await connectedGithub(username);
    if (!login) return res.redirect('/profile/edit');

    let repos;
    try {
      repos = await listRepos(login);
    } catch (err) {
      console.warn('GitHub import:', err.message);
      return res.redirect(`/github/import?next=${next}`); // shows "couldn't reach GitHub"
    }

    const urls = await projectUrls(username);
    const projects = repos.filter(r => picked.has(r.name) && !isOnProfile(urls, r)).map(repoToProject);

    // Oldest first, so the most recently pushed repo ends up newest
    // (profiles list projects newest first).
    await db.tx(async t => {
      for (const p of projects.reverse()) {
        await t.none(
          `INSERT INTO projects (username, project_name, description, project_url, technologies, created_at)
           VALUES ($1, $2, $3, $4, $5, clock_timestamp())`,
          [username, p.project_name, p.description, p.project_url, p.technologies]
        );
      }
    });

    const added = projects.length;
    if (!added || next === 'welcome') return res.redirect(NEXT[next]);
    res.redirect(`${NEXT[next]}?imported=${added}`);
  } catch (err) {
    console.error('GitHub import:', err);
    res.status(500).send('Unable to import your GitHub projects.');
  }
});

module.exports = router;
