// Run from the News checkout with its installed tsx loader. Only the existing
// source fixture starts a disposable, socket-only database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test, { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { newsBriefingWorkflows } from '../../lib/news-briefings.mjs';
import { receiveBriefing } from '../../lib/news-trigger.mjs';
import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';
import { prepareNewsReviewFixture } from './news-review-consumer.mjs';

const sourceFixture = pathToFileURL(resolve('scripts/checks/briefing-handoff.ts')).href;
const { runBriefingHandoffFixture } = await import(sourceFixture);
const scope = { source: DAO_PILOT_SOURCE, namespace: DAO_PILOT_NAMESPACE };

test('composed News current-feed accessor to paused Workflows readback', async t => {
  const outbound = mock.method(globalThis, 'fetch', () => assert.fail('Unexpected outbound request'));
  t.after(() => outbound.mock.restore());
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8'));
  for (const workflow of newsBriefingWorkflows) {
    await db.query('INSERT INTO workflow_definitions (id,document) VALUES ($1,$2)', [workflow.id, workflow]);
  }
  const sql = { query: async (statement, args) => (await db.query(statement, args)).rows };
  const apply = prepared => prepared.disposition === 'ready' ? receiveBriefing(sql, prepared.payload) : null;
  const readback = () => sql.query(`
    SELECT id, workflow_id, operation_id, document->>'status' AS status,
      document->>'kind' AS kind, document->>'proposal' AS proposal,
      document#>>'{source,articleId}' AS article_id, document#>>'{source,cid}' AS cid,
      ARRAY(SELECT s->>'status' FROM jsonb_array_elements(document->'steps') s) AS steps
    FROM workflow_runs ORDER BY workflow_id
  `);

  const samples = [];
  await runBriefingHandoffFixture(t, decision => {
    if (decision.status !== 'eligible') return;
    const { articleId, cid, checkedAt } = decision.confirmation;
    const input = {
      ...scope, enabled: true, now: Date.now(), reference: { articleId, cid },
      confirmation: { ...decision.confirmation, ...scope },
    };
    const read = decision.readApprovedDisplay;
    const ready = prepareNewsReviewFixture(input, read);
    const mismatch = prepareNewsReviewFixture({
      ...input, confirmation: { ...input.confirmation, projectionId: randomUUID() },
    }, read);
    let expired;
    const clock = t.mock.method(Date, 'now', () => checkedAt + 15_000);
    try {
      expired = prepareNewsReviewFixture({ ...input, now: Date.now() }, read);
    } finally { clock.mock.restore(); }
    for (const blocked of [mismatch, expired]) {
      assert.equal(blocked.disposition, 'held');
      assert.equal(blocked.hold.reason, 'display-unverified');
      assert.equal(blocked.payload, undefined);
      assert.equal(apply(blocked), null);
    }

    assert.equal(ready.disposition, 'ready');
    assert.ok(Date.now() - checkedAt < 15_000);
    // Submit immediately in the eligible probe, before the upstream fixture
    // proceeds to its independent withdrawal/revocation cases.
    const intake = Promise.all([readback(), apply(ready)]);
    intake.catch(() => {}); // The outer test awaits and reports any rejection.
    samples.push({ ready, mismatch, expired, articleId, cid, intake });
  });
  assert.equal(samples.length, 1, 'Expected exactly one eligible current-feed probe');
  const { ready, mismatch, expired, articleId, cid, intake } = samples[0];
  const [before, first] = await intake;
  assert.equal(before.length, 0);
  assert.equal(first.accepted, true);
  assert.deepEqual(first.proposals.map(result => result.created), [1, 1, 1]);
  const runs = await readback();
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map(run => run.workflow_id),
    ['news-context-followup', 'news-key-point-followup', 'news-limitations-followup']);
  for (const run of runs) {
    assert.equal(run.status, 'paused');
    assert.equal(run.kind, 'human');
    assert.equal(run.proposal, 'true');
    assert.equal(run.article_id, articleId);
    assert.equal(run.cid, cid);
    assert.deepEqual(run.steps, Array(5).fill('pending'));
  }
  const replay = await apply(ready);
  assert.deepEqual(replay.proposals.map(result => result.created), [0, 0, 0]);
  assert.deepEqual(await readback(), runs);
  const jobs = await sql.query('SELECT count(*)::int AS count FROM workflow_device_jobs');
  assert.deepEqual(jobs, [{ count: 0 }]);
  const events = await sql.query('SELECT action, count(*)::int AS count FROM workflow_events GROUP BY action');
  assert.deepEqual(events, [{ action: 'proposal.created', count: 3 }]);
  assert.equal(outbound.mock.callCount(), 0);
  t.diagnostic(JSON.stringify({
    negativeRuns: before.length, mismatch: mismatch.hold.reason, expired: expired.hold.reason,
    pausedHumanRuns: runs.length, pendingSteps: runs.flatMap(run => run.steps).length,
    deviceJobs: jobs[0].count, events, replayCreated: replay.proposals.reduce((n, item) => n + item.created, 0),
  }));
});
