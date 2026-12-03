// Tests for Connect with GitHub + Import from GitHub (routes/githubImport.js,
// lib/github.js). GitHub itself is never called: fetch is swapped for a fake
// that returns the repos below.

const chai = require('chai');
const chaiHttp = require('chai-http');
const app = require('../src/app');
const { db } = require('../src/db');
const { randomUUID } = require('node:crypto');
const { repoToProject } = require('../src/lib/github');

chai.use(chaiHttp);
const { expect } = chai;

describe('Import from GitHub', () => {
  const id = randomUUID().slice(0, 8);
  const me = `gh_me_${id}`;
  const stranger = `gh_other_${id}`;
  const login = `octo-${id}`;
  const repo = (name, extra = {}) => ({
    name,
    html_url: `https://github.com/${login}/${name}`,
    description: null,
    language: null,
    topics: [],
    stargazers_count: 0,
    fork: false,
    archived: false,
    pushed_at: '2026-11-01T00:00:00Z',
    ...extra,
  });
  const REPOS = [
    repo('planner', { description: ' A study planner ', language: 'JavaScript', topics: ['react', 'javascript', 'nodejs'], stargazers_count: 4 }),
    repo('raytracer', { language: 'Rust' }),
    repo('someone-elses-lib', { fork: true }),
    repo(login, { description: 'My profile README' }),
  ];

  let agent;
  let strangerAgent;
  let realFetch;

  before(async () => {
    realFetch = global.fetch;
    global.fetch = async (url, options) => {
      if (String(url).startsWith(`https://api.github.com/users/${login}/repos`)) {
        return new Response(JSON.stringify(REPOS), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return realFetch(url, options);
    };

    agent = chai.request.agent(app);
    strangerAgent = chai.request.agent(app);
    await agent.post('/api/auth/register').send({ username: me, password: 'TestPassword123!' });
    await strangerAgent.post('/api/auth/register').send({ username: stranger, password: 'TestPassword123!' });

    // "Connect with GitHub" leaves exactly this behind (see /auth/github/callback).
    await db.none('UPDATE users SET github = $1 WHERE username = $2', [login, me]);
    await db.none("INSERT INTO user_identities (provider, provider_id, username) VALUES ('github', $1, $2)", [`test-${id}`, me]);
  });

  after(async () => {
    global.fetch = realFetch;
    agent.close();
    strangerAgent.close();
    await db.none('DELETE FROM users WHERE username IN ($1:csv)', [[me, stranger]]);
  });

  it('only keeps topics that are technologies', () => {
    const { technologies } = repoToProject({
      name: 'wm', url: 'u', description: '', language: 'Rust',
      topics: ['palestine', 'status-bar', 'nix', 'docker', 'windows'],
    });
    expect(technologies).to.deep.equal(['Rust', 'nix', 'docker']);
  });

  it('turns a repo into a project, using its language and topics as technologies', () => {
    const project = repoToProject({
      name: 'planner', url: 'https://github.com/x/planner', description: ' A study planner ',
      language: 'JavaScript', topics: ['react', 'javascript', 'nodejs'],
    });
    expect(project).to.deep.equal({
      project_name: 'planner',
      description: 'A study planner',
      project_url: 'https://github.com/x/planner',
      technologies: ['JavaScript', 'react', 'nodejs'],
    });
    expect(repoToProject({ name: 'x', url: 'u', description: '', language: null, topics: [] }).description).to.equal(null);
  });

  it('sends signed-out people to log in', async () => {
    const res = await chai.request(app).get('/github/import').redirects(0);
    expect(res).to.redirectTo(/\/login$/);
  });

  it("sends people who haven't connected GitHub to the edit page, or on to Matches after sign-up", async () => {
    let res = await strangerAgent.get('/github/import').redirects(0);
    expect(res).to.redirectTo(/\/profile\/edit$/);
    res = await strangerAgent.get('/github/import?next=welcome').redirects(0);
    expect(res).to.redirectTo(/\/discover\?welcome=1$/);
  });

  it('lists your own repos, but not forks or your profile README repo', async () => {
    const res = await agent.get('/github/import?connected=1');
    expect(res).to.have.status(200);
    expect(res.text).to.include(`GitHub connected as @${login}.`);
    expect(res.text).to.include('value="planner"').and.to.include('value="raytracer"');
    expect(res.text).to.not.include('someone-elses-lib');
    expect(res.text).to.not.include(`value="${login}"`);
  });

  it('adds the picked repos as projects, ignoring repos that are not on your GitHub', async () => {
    const res = await agent
      .post('/github/import')
      .type('form')
      .send({ repo: ['planner', 'raytracer', 'someone-elses-lib', 'not-a-real-repo'], next: 'profile' })
      .redirects(0);
    expect(res).to.redirectTo(/\/profile\?imported=2$/);

    const projects = await db.any(
      'SELECT project_name, description, project_url, technologies FROM projects WHERE username = $1 ORDER BY created_at DESC',
      [me]
    );
    expect(projects).to.deep.equal([
      { project_name: 'planner', description: 'A study planner', project_url: `https://github.com/${login}/planner`, technologies: ['JavaScript', 'react', 'nodejs'] },
      { project_name: 'raytracer', description: null, project_url: `https://github.com/${login}/raytracer`, technologies: ['Rust'] },
    ]);
  });

  it("doesn't add the same repo twice, and marks it as already on your profile", async () => {
    const res = await agent.post('/github/import').type('form').send({ repo: 'planner' }).redirects(0);
    expect(res).to.redirectTo(/\/profile$/);
    const { n } = await db.one("SELECT COUNT(*)::int AS n FROM projects WHERE username = $1 AND project_name = 'planner'", [me]);
    expect(n).to.equal(1);

    const page = await agent.get('/github/import');
    expect(page.text).to.include('On your profile');
  });

  it("can't import for someone who hasn't connected GitHub", async () => {
    await strangerAgent.post('/github/import').type('form').send({ repo: 'planner' });
    const { n } = await db.one('SELECT COUNT(*)::int AS n FROM projects WHERE username = $1', [stranger]);
    expect(n).to.equal(0);
  });

  it('shows the connected account on the profile, with a message after importing', async () => {
    const res = await agent.get('/profile?imported=2');
    expect(res).to.have.status(200);
    expect(res.text).to.include(`@${login}`).and.to.include('Connected');
    expect(res.text).to.include('Added 2 projects from GitHub.');

    const taken = await strangerAgent.get('/profile?github=taken');
    expect(taken.text).to.include('already connected to a different GitMatch account');
  });

  it('keeps the connected GitHub username when the profile is saved', async () => {
    const res = await agent.post('/profile/edit').type('form').send({ github: 'someone-else', looking_for: 'both' }).redirects(0);
    expect(res).to.redirectTo(/\/profile$/);
    const { github } = await db.one('SELECT github FROM users WHERE username = $1', [me]);
    expect(github).to.equal(login);
  });
});
