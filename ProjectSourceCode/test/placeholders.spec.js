// GitHub-only people (src/lib/placeholders.js), passes (routes/passes.js) and
// notifications (routes/notifications.js). GitHub is stubbed: global.fetch
// answers https://api.github.com/users/<login> and /repos from the fixtures
// below and passes anything else to the real fetch.

const chai = require('chai');
const chaiHttp = require('chai-http');
const bcrypt = require('bcryptjs');
const { randomUUID } = require('node:crypto');
const app = require('../src/app');
const { db } = require('../src/db');
const placeholders = require('../src/lib/placeholders');
const laya = require('../src/lib/laya');

chai.use(chaiHttp);
const { expect } = chai;

describe('GitHub-only people', () => {
  const tag = randomUUID().slice(0, 8);
  const password = 'TestPassword123!';
  const alice = `ph_alice_${tag}`;
  const bob = `ph_bob_${tag}`;
  const carol = `ph_carol_${tag}`;   // will claim a placeholder
  const verified = `ph_ver_${tag}`;  // has a verified GitHub account
  const everyone = [alice, bob, carol, verified];

  // Fake GitHub accounts. Logins must look like real ones (lowercase on lookup).
  const n = parseInt(tag.slice(0, 6), 16);
  const GH = {
    [`ghost-${tag}`]: { id: 900000000 + n, name: 'Ghost Coder', bio: 'Writes Rust', location: 'Denver',
      repos: [
        { name: 'kernel', description: 'A toy OS', language: 'Rust', topics: ['os', 'docker', 'palestine'], html_url: `https://github.com/ghost-${tag}/kernel` },
        { name: 'forked', description: 'fork', language: 'C', fork: true, html_url: 'x' },
      ] },
    [`claimme-${tag}`]: { id: 910000000 + n, name: 'Claim Me', repos: [
      { name: 'site', description: 'My site', language: 'JavaScript', topics: [], html_url: `https://github.com/claimme-${tag}/site` },
    ] },
    [`optout-${tag}`]: { id: 920000000 + n, name: 'Private Person', repos: [] },
    [`verified-${tag}`]: { id: 930000000 + n, name: 'Already Here', repos: [] },
  };
  const ghost = `ghost-${tag}`;
  const claimme = `claimme-${tag}`;
  const optout = `optout-${tag}`;
  const verifiedLogin = `verified-${tag}`;
  const phUsers = Object.keys(GH).map(l => `gh:${l}`);

  let realFetch;
  const githubCalls = [];

  before(async () => {
    realFetch = global.fetch;
    global.fetch = async (url, options) => {
      const m = String(url).match(/^https:\/\/api\.github\.com\/users\/([^/?]+)(\/repos)?/);
      if (!m) return realFetch(url, options);
      githubCalls.push(String(url));
      const login = decodeURIComponent(m[1]).toLowerCase();
      const account = GH[login];
      if (!account) return new Response('{"message":"Not Found"}', { status: 404 });
      if (m[2]) {
        const repos = account.repos.map(r => ({ fork: false, archived: false, stargazers_count: 0, pushed_at: '2026-11-01T00:00:00Z', ...r }));
        return new Response(JSON.stringify(repos), { status: 200 });
      }
      return new Response(JSON.stringify({ id: account.id, login, type: 'User', name: account.name,
        bio: account.bio || null, location: account.location || null, avatar_url: `https://avatars.example/${login}` }), { status: 200 });
    };

    await cleanup();
    const hash = await bcrypt.hash(password, 10);
    for (const username of everyone) {
      await db.none('INSERT INTO users (username, password) VALUES ($1, $2)', [username, hash]);
    }
    // `verified` connected GitHub, so adding that login should point to them.
    await db.none('UPDATE users SET github = $1 WHERE username = $2', [verifiedLogin, verified]);
    await db.none("INSERT INTO user_identities (provider, provider_id, username) VALUES ('github', $1, $2)",
      [String(GH[verifiedLogin].id), verified]);
  });

  async function cleanup() {
    await db.none('DELETE FROM users WHERE username IN ($1:csv)', [[...everyone, ...phUsers]]);
    await db.none('DELETE FROM placeholder_optouts WHERE github_id IN ($1:csv)', [Object.values(GH).map(a => a.id)]);
  }

  after(async () => {
    global.fetch = realFetch;
    await cleanup();
  });

  async function loggedInAs(username) {
    const agent = chai.request.agent(app);
    const res = await agent.post('/api/auth/login').send({ username, password });
    expect(res).to.have.status(200);
    return agent;
  }

  describe('adding someone', () => {
    it('requires a session', async () => {
      const res = await chai.request(app).post('/api/placeholders').send({ github: ghost });
      expect(res).to.have.status(401);
    });

    it('creates a gh: profile from their public GitHub, with repos as projects (no forks, no non-tech topics)', async () => {
      const agent = await loggedInAs(alice);
      const res = await agent.post('/api/placeholders').send({ github: `https://github.com/${ghost.toUpperCase()}` });
      agent.close();

      expect(res).to.have.status(201);
      expect(res.body.user.username).to.equal(`gh:${ghost}`);
      const user = await db.one('SELECT * FROM users WHERE username = $1', [`gh:${ghost}`]);
      expect(user).to.include({ is_placeholder: true, full_name: 'Ghost Coder', bio: 'Writes Rust', location: 'Denver', added_by: alice, password: null });
      expect(Number(user.github_id)).to.equal(GH[ghost].id);
      const projects = await db.any('SELECT project_name, technologies FROM projects WHERE username = $1', [`gh:${ghost}`]);
      // Topics that aren't technologies (os, palestine) are dropped.
      expect(projects).to.deep.equal([{ project_name: 'kernel', technologies: ['Rust', 'docker'] }]);
    });

    it('returns the same profile when someone adds them again', async () => {
      const agent = await loggedInAs(bob);
      const res = await agent.post('/api/placeholders').send({ github: ghost });
      agent.close();
      expect(res).to.have.status(200);
      expect(res.body.user.username).to.equal(`gh:${ghost}`);
      const { count } = await db.one("SELECT COUNT(*)::int AS count FROM users WHERE username = $1", [`gh:${ghost}`]);
      expect(count).to.equal(1);
    });

    it('points to the real account when that GitHub user is already on GitMatch', async () => {
      const agent = await loggedInAs(alice);
      const res = await agent.post('/api/placeholders').send({ github: verifiedLogin });
      agent.close();
      expect(res).to.have.status(200);
      expect(res.body).to.deep.equal({ existing: verified });
    });

    it('404s for a GitHub user that does not exist, and 400s for a bad username', async () => {
      const agent = await loggedInAs(alice);
      const missing = await agent.post('/api/placeholders').send({ github: `nobody-${tag}` });
      const bad = await agent.post('/api/placeholders').send({ github: 'not a username!' });
      agent.close();
      expect(missing).to.have.status(404);
      expect(bad).to.have.status(400);
    });

    it('limits how many people one person can add a day', async () => {
      for (let i = 0; i < 20; i += 1) {
        await db.none(
          "INSERT INTO users (username, is_placeholder, github_id, added_by) VALUES ($1, true, $2, $3)",
          [`gh:limit-${tag}-${i}`, 800000000 + n * 100 + i, bob]
        );
      }
      try {
        const agent = await loggedInAs(bob);
        const res = await agent.post('/api/placeholders').send({ github: optout });
        agent.close();
        expect(res).to.have.status(429);
      } finally {
        await db.none("DELETE FROM users WHERE username LIKE $1", [`gh:limit-${tag}-%`]);
      }
    });
  });

  describe('in Matches', () => {
    it('shows up for everyone, marked as not on GitMatch yet', async () => {
      const agent = await loggedInAs(bob);
      const res = await agent.get('/api/matches');
      agent.close();
      expect(res).to.have.status(200);
      const card = res.body.matches.find(m => m.username === `gh:${ghost}`);
      expect(card).to.include({ is_placeholder: true });
      const real = res.body.matches.find(m => m.username === alice);
      expect(real).to.include({ is_placeholder: false });
    });

    it('takes a potential connection as a pending request, and nobody can log in as it', async () => {
      const agent = await loggedInAs(bob);
      const res = await agent.post(`/api/connections/${encodeURIComponent(`gh:${ghost}`)}`).send({ message: 'Love your kernel' });
      agent.close();
      expect(res).to.have.status(201);
      const row = await db.one('SELECT status FROM connections WHERE requester = $1 AND addressee = $2', [bob, `gh:${ghost}`]);
      expect(row.status).to.equal('pending');

      const login = await chai.request(app).post('/api/auth/login').send({ username: `gh:${ghost}`, password: '' });
      expect(login).to.have.status(401);
    });
  });

  describe('passing', () => {
    it('hides someone for good, lists them, and undo brings them back', async () => {
      const agent = await loggedInAs(alice);
      const pass = await agent.post(`/api/passes/${encodeURIComponent(`gh:${ghost}`)}`);
      const passReal = await agent.post(`/api/passes/${bob}`);
      const matches = await agent.get('/api/matches');
      const list = await agent.get('/api/passes');
      const undo = await agent.delete(`/api/passes/${encodeURIComponent(`gh:${ghost}`)}`);
      const after = await agent.get('/api/matches');
      const self = await agent.post(`/api/passes/${alice}`);
      agent.close();

      expect(pass).to.have.status(201);
      expect(passReal).to.have.status(201);
      const shown = matches.body.matches.map(m => m.username);
      expect(shown).to.not.include(`gh:${ghost}`);
      expect(shown).to.not.include(bob);
      expect(list.body.passes.map(p => p.username)).to.have.members([`gh:${ghost}`, bob]);
      expect(undo).to.have.status(200);
      expect(after.body.matches.map(m => m.username)).to.include(`gh:${ghost}`);
      expect(self).to.have.status(400);
      await db.none('DELETE FROM passes WHERE username = $1', [alice]);
    });
  });

  describe('claiming', () => {
    it('hands requests, projects and Laya areas to the real account and tells the senders', async () => {
      const agent = await loggedInAs(alice);
      const add = await agent.post('/api/placeholders').send({ github: claimme });
      expect(add).to.have.status(201);
      const ph = `gh:${claimme}`;
      await agent.post(`/api/connections/${encodeURIComponent(ph)}`).send({ message: 'Hi!' });
      agent.close();
      // bob also asked, but bob and carol are already connected, so no duplicate.
      await db.none("INSERT INTO connections (requester, addressee, status) VALUES ($1, $2, 'pending')", [bob, ph]);
      await db.none("INSERT INTO connections (requester, addressee, status) VALUES ($1, $2, 'accepted')", [bob, carol]);
      await db.none('INSERT INTO passes (username, passed) VALUES ($1, $2)', [verified, ph]);
      await laya.ensureTables();
      await db.none("INSERT INTO laya_areas (username, input_hash, areas) VALUES ($1, $2, ARRAY['web development'])",
        [ph, 'a'.repeat(40)]);

      const result = await db.tx(t => placeholders.claimPlaceholder(t, carol, GH[claimme].id, claimme));

      expect(result.moved).to.equal(1);
      expect(await db.oneOrNone('SELECT 1 FROM users WHERE username = $1', [ph])).to.equal(null);
      const req = await db.one('SELECT status, message FROM connections WHERE requester = $1 AND addressee = $2', [alice, carol]);
      expect(req).to.deep.equal({ status: 'pending', message: 'Hi!' });
      const bobRows = await db.any('SELECT status FROM connections WHERE requester = $1 AND addressee = $2', [bob, carol]);
      expect(bobRows).to.deep.equal([{ status: 'accepted' }]);
      const projects = await db.any('SELECT project_name FROM projects WHERE username = $1', [carol]);
      expect(projects.map(p => p.project_name)).to.deep.equal(['site']);
      const areas = await db.one('SELECT areas FROM laya_areas WHERE username = $1', [carol]);
      expect(areas.areas).to.deep.equal(['web development']);
      expect(await db.oneOrNone('SELECT 1 FROM passes WHERE username = $1 AND passed = $2', [verified, carol])).to.not.equal(null);

      const aliceAgent = await loggedInAs(alice);
      const notes = await aliceAgent.get('/api/notifications');
      const read = await aliceAgent.post('/api/notifications/read');
      const after = await aliceAgent.get('/api/notifications');
      aliceAgent.close();
      expect(notes.body.notifications).to.have.length(1);
      expect(notes.body.notifications[0].body).to.include(`@${carol}`).and.include(`@${claimme}`);
      expect(read.body.marked).to.equal(1);
      expect(after.body.notifications).to.have.length(0);
    });

    it('does nothing when there is no placeholder for that GitHub account', async () => {
      const result = await db.tx(t => placeholders.claimPlaceholder(t, carol, 1, `nothing-${tag}`));
      expect(result.moved).to.equal(0);
    });
  });

  describe('opting out', () => {
    it('removes the placeholder and stops anyone adding them again', async () => {
      const agent = await loggedInAs(alice);
      const add = await agent.post('/api/placeholders').send({ github: optout });
      expect(add).to.have.status(201);
      const info = await placeholders.placeholderFor(GH[optout].id, optout);
      expect(info).to.deep.equal({ username: `gh:${optout}`, requests: 0 });

      expect(await placeholders.removePlaceholder(GH[optout].id, optout)).to.equal(true);
      const again = await agent.post('/api/placeholders').send({ github: optout });
      agent.close();
      expect(await db.oneOrNone('SELECT 1 FROM users WHERE username = $1', [`gh:${optout}`])).to.equal(null);
      expect(again).to.have.status(403);
    });
  });
});
