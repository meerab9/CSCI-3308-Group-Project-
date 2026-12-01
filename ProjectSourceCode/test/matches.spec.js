const chai = require('chai');
const chaiHttp = require('chai-http');
const app = require('../src/app');
const { db } = require('../src/db');
const { randomUUID } = require('node:crypto');

chai.use(chaiHttp);
const { expect } = chai;

describe('Matching API', () => {
  const id = randomUUID().slice(0, 8);
  const me = `match_me_${id}`;
  const other = `match_other_${id}`;
  const connected = `match_conn_${id}`;
  const skill = `skill_${id}`;
  const interest = `interest_${id}`;
  let agent;

  before(async () => {
    agent = chai.request.agent(app);
    await agent.post('/api/auth/register').send({ username: me, password: 'TestPassword123!' });
    await db.none(
      `INSERT INTO users (username, github, school, major, location, bio, cs_interests, other_interests, looking_for)
       VALUES ($1, 'octocat', 'CU Boulder', 'CS', 'Boulder', 'Hi', 'AI, Web Dev,', 'Hiking', 'study')`,
      [other]
    );
    await db.none('INSERT INTO users (username) VALUES ($1)', [connected]);
    await db.none("INSERT INTO connections (requester, addressee, status) VALUES ($1, $2, 'accepted')", [connected, me]);
    await db.none(
      `WITH s AS (INSERT INTO skills (skill_name) VALUES ($2) RETURNING skill_id)
       INSERT INTO user_skills SELECT $1, skill_id FROM s`,
      [other, skill]
    );
    await db.none(
      `WITH i AS (INSERT INTO interests (interest_name) VALUES ($2) RETURNING interest_id)
       INSERT INTO user_interests SELECT $1, interest_id FROM i`,
      [other, interest]
    );
    await db.none(
      "INSERT INTO projects (username, project_name, technologies) VALUES ($1, 'Planner', ARRAY['React'])",
      [other]
    );
    await db.none("INSERT INTO user_prompts (username, prompt, answer) VALUES ($1, 'Q', 'A')", [other]);
  });

  after(async () => {
    agent.close();
    await db.none('DELETE FROM users WHERE username IN ($1:csv)', [[me, other, connected]]);
    await db.none('DELETE FROM skills WHERE skill_name = $1', [skill]);
    await db.none('DELETE FROM interests WHERE interest_name = $1', [interest]);
  });

  it('requires a session', async () => {
    for (const path of ['/api/matches', '/api/matches/data']) {
      const res = await chai.request(app).get(path);
      expect(res).to.have.status(401);
    }
  });

  it('returns every datapoint and no passwords', async () => {
    const res = await agent.get('/api/matches/data');
    expect(res).to.have.status(200);
    expect(res.body.me.username).to.equal(me);
    expect(res.body.me).to.not.have.property('password');

    const profile = res.body.candidates.find(c => c.username === other);
    expect(profile).to.deep.equal({
      username: other,
      full_name: null,
      github: 'octocat',
      school: 'CU Boulder',
      major: 'CS',
      location: 'Boulder',
      bio: 'Hi',
      looking_for: 'study',
      cs_interests: ['AI', 'Web Dev'],
      other_interests: ['Hiking'],
      skills: [skill],
      interests: [interest],
      projects: [{ project_name: 'Planner', description: null, project_url: null, technologies: ['React'] }],
      prompts: [{ prompt: 'Q', answer: 'A' }],
    });
  });

  it('leaves out yourself and existing connections', async () => {
    const res = await agent.get('/api/matches/data');
    const names = res.body.candidates.map(c => c.username);
    expect(names).to.include(other);
    expect(names).to.not.include(me);
    expect(names).to.not.include(connected);
  });

  it('returns matches with a score', async () => {
    const res = await agent.get('/api/matches');
    expect(res).to.have.status(200);
    expect(res.body.matches.find(m => m.username === other)).to.have.property('score');
  });
});
