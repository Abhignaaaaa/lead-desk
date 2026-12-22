import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

test('1. digest includes late-night IST leads (00:00-05:30 IST) even when server TZ is UTC', () => {
  // Simulate AWS Lambda where TZ defaults to UTC.
  const script = `
    import assert from 'node:assert/strict';
    import { openDb, migrate } from './server/db.js';
    import { createMailer } from './server/lib/mailer.js';
    import { runDigest } from './server/lib/digest.js';

    const db = openDb(':memory:');
    migrate(db);
    // 2026-12-21 00:30 IST = 2026-12-20T19:00:00.000Z
    db.prepare(
      'INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)'
    ).run('Night Owl', 'night@mail.example', 'Late night enquiry', '2026-12-20T19:00:00.000Z');

    const mailer = createMailer(db, { delayMs: 0 });
    // Scheduler runs at 2026-12-22 09:00 IST
    const result = await runDigest(db, mailer, new Date('2026-12-22T09:00:00+05:30'));
    assert.equal(result.date, '2026-12-21');
    assert.equal(result.count, 1);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    stdio: 'pipe',
  });
});

test('2. leadsToday persists across Lambda cold starts / instances and uses IST day boundary', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = new Date('2026-12-22T10:00:00+05:30');
  // Lead created at 00:15 IST on 2026-12-22 (which is 2026-12-21T18:45:00.000Z in UTC)
  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'Early IST',
    'early@mail.example',
    'Hello',
    '2026-12-21T18:45:00.000Z',
  );
  // Lead created yesterday in IST (2026-12-21 23:45 IST = 2026-12-21T18:15:00.000Z)
  db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)').run(
    'Yesterday IST',
    'yesterday@mail.example',
    'Old',
    '2026-12-21T18:15:00.000Z',
  );

  // Fresh app instance (simulating Lambda cold start / another instance)
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock: () => now });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/stats`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.leadsToday, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('3. GET /api/leads avoids N+1 queries and returns owner_name and notes_count', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  for (let i = 0; i < 50; i++) {
    const { lastInsertRowid } = t.db
      .prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)')
      .run(`Lead ${i}`, `lead${i}@mail.example`, 'Hello', 'sales', 1);
    t.db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lastInsertRowid, 1, 'Note 1', 'Note 1');
  }

  let prepareCount = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    prepareCount += 1;
    return origPrepare(sql);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 50);
  assert.equal(res.body[0].owner_name, 'User 1');
  assert.equal(res.body[0].notes_count, 1);
  // 1 query for requireUser + 1 query for leads list (no N+1)
  assert.ok(prepareCount <= 2, `Expected <= 2 queries, got ${prepareCount}`);
  await t.close();
});

test('4. manager only sees and accesses leads in their own team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  const salesLeadId = Number(
    t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
      'Sales Lead',
      's@mail.example',
      'Hi',
      'sales',
    ).lastInsertRowid,
  );
  const accountsLeadId = Number(
    t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
      'Accounts Lead',
      'a@mail.example',
      'Invoice',
      'accounts',
    ).lastInsertRowid,
  );

  const listRes = await t.request('/api/leads', { userId: 2 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    listRes.body.map((l) => l.id),
    [salesLeadId],
  );

  const detailRes = await t.request(`/api/leads/${accountsLeadId}`, { userId: 2 });
  assert.equal(detailRes.status, 404);

  const noteRes = await t.request(`/api/leads/${accountsLeadId}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Unauthorized note' },
  });
  assert.equal(noteRes.status, 404);
  await t.close();
});

test('5. notes inserted with body (pre-003 or seeded) are backfilled and returned as non-empty text', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    t.db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run(
      'Lead With Note',
      'n@mail.example',
      'Hi',
      'sales',
    ).lastInsertRowid,
  );
  // Seeded / pre-003 note only populates `body`, leaving `content` NULL
  t.db
    .prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)')
    .run(leadId, 1, 'Called customer, awaiting reply');

  const res = await t.request(`/api/leads/${leadId}`, { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.notes.length, 1);
  assert.equal(res.body.notes[0].text, 'Called customer, awaiting reply');
  await t.close();
});

test('6. concurrent/retried enquiry submissions with same submission_id create only one lead and one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Double Tap',
    email: 'double@mail.example',
    message: 'Interested in pricing',
    submission_id: 'sub-uuid-1234',
  };

  const [res1, res2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  assert.ok([200, 201].includes(res1.status));
  assert.ok([200, 201].includes(res2.status));
  assert.equal(res1.body.id, res2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  // Separate submissions without submission_id still create distinct leads
  const res3 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Another', email: 'another@mail.example', message: 'Hi' },
  });
  const res4 = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Another 2', email: 'another2@mail.example', message: 'Hi' },
  });
  assert.equal(res3.status, 201);
  assert.equal(res4.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 3);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 3);
  await t.close();
});
