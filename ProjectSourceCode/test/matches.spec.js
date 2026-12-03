const chai = require('chai');
const chaiHttp = require('chai-http');
const app = require('../src/app');
const { db } = require('../src/db');
const { randomUUID } = require('node:crypto');
const { rankMatches } = require('../src/lib/matching');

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
      profile_picture: null,
      github: 'octocat',
      school: 'CU Boulder',
      major: 'CS',
      location: 'Boulder',
      bio: 'Hi',
      looking_for: 'study',
      is_placeholder: false,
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

  it('returns matches with a score and reasons', async () => {
    const res = await agent.get('/api/matches');
    expect(res).to.have.status(200);
    const match = res.body.matches.find(m => m.username === other);
    expect(match.score).to.be.a('number').within(0, 100);
    expect(match.reasons).to.be.an('array');
    expect(res.body.me).to.include.keys('tech_count', 'interest_count', 'github_connected');
  });
});

describe('Matching algorithm (rankMatches)', () => {
  const user = (username, fields = {}) => ({
    username, github: null, school: null, major: null, location: null, looking_for: 'both',
    skills: [], interests: [], cs_interests: [], other_interests: [], projects: [], ...fields,
  });
  const me = user('me', { skills: ['Python', 'React'], cs_interests: ['AI'], school: 'CU Boulder', looking_for: 'study' });

  it('ranks people with more in common higher', () => {
    const ranked = rankMatches(me, [
      user('stranger', { skills: ['Haskell'], interests: ['Knitting'] }),
      user('twin', { skills: ['python', 'React'], cs_interests: ['ai'], school: 'CU Boulder' }),
      user('partial', { skills: ['Python'] }),
    ]);
    expect(ranked.map(m => m.username)).to.deep.equal(['twin', 'partial', 'stranger']);
    expect(ranked[0].score).to.be.greaterThan(80);
    expect(ranked[2].score).to.equal(0);
  });

  it('explains why two people matched', () => {
    const [match] = rankMatches(me, [user('twin', { skills: ['Python'], school: 'CU Boulder' })]);
    expect(match.reasons).to.include('You both use Python');
    expect(match.reasons).to.include('Both at CU Boulder');
    expect(match.shared.tech).to.deep.equal(['Python']);
  });

  it('treats aliases like JS and JavaScript as the same skill', () => {
    const [match] = rankMatches(user('a', { skills: ['JS'] }), [user('b', { skills: ['javascript'] })]);
    expect(match.shared.tech).to.have.length(1);
  });

  it('marks down study-only vs friends-only', () => {
    const shared = { skills: ['Python', 'React'], cs_interests: ['AI'] };
    const ranked = rankMatches(me, [
      user('friends_only', { ...shared, looking_for: 'friends' }),
      user('study_too', { ...shared, looking_for: 'study' }),
    ]);
    expect(ranked[0].username).to.equal('study_too');
    expect(ranked[1].score).to.be.lessThan(ranked[0].score);
  });

  it('uses GitHub languages when both users have them', () => {
    const gh = new Map([
      ['me_gh', { languages: { Rust: 5, Go: 2 }, topics: [] }],
      ['rusty', { languages: { Rust: 7 }, topics: [] }],
      ['webby', { languages: { PHP: 4 }, topics: [] }],
    ]);
    const ranked = rankMatches(user('me', { github: 'me_gh' }), [
      user('webdev', { github: 'webby' }),
      user('rustacean', { github: 'rusty' }),
    ], gh);
    expect(ranked[0].username).to.equal('rustacean');
    expect(ranked[0].github_languages).to.deep.equal(['Rust']);
    expect(ranked[0].breakdown.github).to.be.greaterThan(80);
  });

  it('gives an empty profile a score of 0 instead of crashing', () => {
    const [match] = rankMatches(user('empty'), [user('also_empty')]);
    expect(match.score).to.equal(0);
    expect(match.reasons).to.deep.equal([]);
  });
});
