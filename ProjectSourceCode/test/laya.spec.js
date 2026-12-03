// Tests for the Laya hooks (src/lib/laya.js) against a fake Laya service, so
// no model is needed. Covers: messages and intros the service blocks are not
// saved, "review" ones are sent and recorded in laya_flags, a down or slow
// service changes nothing, and CS areas reach the match profiles.

const http = require('node:http');
const chai = require('chai');
const chaiHttp = require('chai-http');
const bcrypt = require('bcryptjs');
const { randomUUID } = require('node:crypto');
const app = require('../src/app');
const { db } = require('../src/db');
const laya = require('../src/lib/laya');

chai.use(chaiHttp);
const { expect } = chai;

describe('Laya hooks', () => {
  const tag = randomUUID().slice(0, 8);
  const password = 'TestPassword123!';
  const alice = `laya_alice_${tag}`; // connected with bob
  const bob = `laya_bob_${tag}`;
  const carol = `laya_carol_${tag}`; // no connection with alice
  const everyone = [alice, bob, carol];
  const API_KEY = 'test-key';

  // Fake service: verdict depends on a word in the text.
  let server;
  let down = false;
  const seen = [];
  function verdictFor(text) {
    if (/BLOCKME/.test(text)) return 'block';
    if (/FLAGME/.test(text)) return 'review';
    return 'allow';
  }

  before(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => {
        if (down) { res.writeHead(500); return res.end(); }
        if (req.headers.authorization !== `Bearer ${API_KEY}`) { res.writeHead(401); return res.end(); }
        const body = JSON.parse(raw);
        seen.push({ path: req.url, body });
        let out;
        if (req.url === '/v1/screen') {
          const verdict = verdictFor(body.text);
          out = { verdict, flagged: verdict === 'allow' ? [] : ['harassment'], labels: {}, severity: 0 };
        } else if (req.url === '/v1/interest-areas') {
          out = { results: body.items.map(item => ({ item, area: /neural/i.test(item) ? 'machine learning' : null, confidence: 0.9 })) };
        } else if (req.url === '/v1/project-areas') {
          out = { results: body.projects.map(p => ({ name: p.name, area: 'web development', confidence: 0.9 })) };
        } else { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.LAYA_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.LAYA_API_KEY = API_KEY;

    await db.none('DELETE FROM users WHERE username IN ($1:csv)', [everyone]);
    const hash = await bcrypt.hash(password, 10);
    for (const username of everyone) {
      await db.none('INSERT INTO users (username, password) VALUES ($1, $2)', [username, hash]);
    }
    await db.none("INSERT INTO connections (requester, addressee, status) VALUES ($1, $2, 'accepted')", [alice, bob]);
  });

  afterEach(() => { down = false; });

  after(async () => {
    delete process.env.LAYA_URL;
    delete process.env.LAYA_API_KEY;
    await new Promise(resolve => server.close(resolve));
    await db.none('DELETE FROM laya_flags WHERE sender IN ($1:csv)', [everyone]).catch(() => {});
    await db.none('DELETE FROM users WHERE username IN ($1:csv)', [everyone]);
  });

  async function loggedInAs(username) {
    const agent = chai.request.agent(app);
    const res = await agent.post('/api/auth/login').send({ username, password });
    expect(res).to.have.status(200);
    return agent;
  }

  const waitFor = async (check, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check().catch(() => false)) return true; // table may not exist yet
      await new Promise(r => setTimeout(r, 25));
    }
    return false;
  };

  it('does not save a message the service blocks, and tells the sender why', async () => {
    const agent = await loggedInAs(alice);
    const res = await agent.post(`/api/messages/${bob}`).send({ body: 'BLOCKME you idiot' });
    agent.close();

    expect(res).to.have.status(400);
    expect(res.body.error).to.equal(laya.BLOCKED_MESSAGE);
    const saved = await db.any('SELECT 1 FROM messages WHERE sender = $1', [alice]);
    expect(saved).to.have.length(0);
    expect(await waitFor(async () =>
      (await db.any("SELECT 1 FROM laya_flags WHERE sender = $1 AND verdict = 'block'", [alice])).length === 1
    )).to.equal(true);
  });

  it('sends a message flagged for review and records it', async () => {
    const agent = await loggedInAs(alice);
    const res = await agent.post(`/api/messages/${bob}`).send({ body: 'FLAGME maybe rude' });
    agent.close();

    expect(res).to.have.status(201);
    expect(await waitFor(async () =>
      (await db.any("SELECT 1 FROM laya_flags WHERE sender = $1 AND kind = 'message' AND verdict = 'review'", [alice])).length === 1
    )).to.equal(true);
  });

  it('sends normally when the service is down', async () => {
    down = true;
    const agent = await loggedInAs(alice);
    const res = await agent.post(`/api/messages/${bob}`).send({ body: 'Study at 5?' });
    agent.close();
    expect(res).to.have.status(201);
  });

  it('blocks a connection request whose intro the service blocks', async () => {
    const agent = await loggedInAs(alice);
    const res = await agent.post(`/api/connections/${carol}`).send({ message: 'BLOCKME' });
    agent.close();

    expect(res).to.have.status(400);
    const rows = await db.any('SELECT 1 FROM connections WHERE requester = $1 AND addressee = $2', [alice, carol]);
    expect(rows).to.have.length(0);
  });

  it('does not call the service for a request with no intro', async () => {
    const before = seen.length;
    const agent = await loggedInAs(carol);
    const res = await agent.post(`/api/connections/${bob}`).send({});
    agent.close();
    expect(res).to.have.status(201);
    expect(seen.length).to.equal(before);
  });

  it('adds CS areas from interests and projects to match profiles', async () => {
    await db.none("UPDATE users SET cs_interests = 'neural nets, hiking' WHERE username = $1", [alice]);
    await db.none(
      `INSERT INTO projects (username, project_name, description, technologies)
       VALUES ($1, 'Site', 'My portfolio', ARRAY['HTML'])`, [alice]
    );
    const agent = await loggedInAs(carol); // alice is a candidate for carol (no connection)
    // First load classifies in the background; a later load sees the stored areas.
    await agent.get('/api/matches/data');
    let areas = null;
    await waitFor(async () => {
      const res = await agent.get('/api/matches/data');
      const row = res.body.candidates.find(c => c.username === alice);
      areas = row && row.ai_areas;
      return areas && areas.length === 2;
    }, 4000);
    agent.close();
    expect(areas).to.deep.equal(['machine learning', 'web development']);
  });

  it('only sends Laya items it has not classified before', async () => {
    // alice's 'neural nets', 'hiking' and project 'Site' were classified above.
    await db.none("UPDATE users SET cs_interests = 'neural nets, hiking, databases' WHERE username = $1", [alice]);
    const before = seen.length;
    const agent = await loggedInAs(carol);
    await agent.get('/api/matches/data');
    const items = () => seen.slice(before).filter(c => c.path === '/v1/interest-areas').flatMap(c => c.body.items);
    const sent = await waitFor(async () => items().includes('databases'), 4000);
    agent.close();

    // Other people in the database may be classified too; only alice's items matter.
    expect(sent).to.equal(true);
    expect(items()).to.not.include('neural nets');
    expect(items()).to.not.include('hiking');
    const projects = seen.slice(before).filter(c => c.path === '/v1/project-areas').flatMap(c => c.body.projects);
    expect(projects.map(p => p.name)).to.not.include('Site');
  });

  it('is a no-op when LAYA_URL is not set', async () => {
    const saved = process.env.LAYA_URL;
    delete process.env.LAYA_URL;
    try {
      expect(await laya.screen('BLOCKME')).to.equal(null);
      const users = [{ username: alice }];
      await laya.attachAreas(users);
      expect(users[0]).to.not.have.property('ai_areas');
    } finally {
      process.env.LAYA_URL = saved;
    }
  });
});
