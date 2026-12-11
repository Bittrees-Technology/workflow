import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { newsBriefingWorkflows } from '../lib/news-briefings.mjs';
import { receiveBriefing } from '../lib/news-trigger.mjs';
import {
  MAX_NEWS_CHECKS, NEWS_RECHECK_MS, prepareNewsReviewFixture,
} from '../staging/dao-pilot/news-review-consumer.mjs';
import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from '../staging/dao-pilot/namespace.mjs';

const now = Date.parse('2026-12-07T08:00:00Z');
const scope = { source: DAO_PILOT_SOURCE, namespace: DAO_PILOT_NAMESPACE };
const reference = { articleId: 'a'.repeat(64), cid: 'b' + 'a'.repeat(50) };
const projectionId = '00000000-0000-4000-8000-000000000051';
const display = {
  title: 'Synthetic public item', publication: 'Example publisher', authors: [],
  publishedAt: null, createdAt: '2026-12-07T07:59:00Z', sourceUrl: 'https://example.org/item',
  summary: 'Synthetic public overview', points: ['Verify a public statement.'],
  context: 'Review the scope of the comparison.', limitations: 'The available data covers one year.',
};
const input = (at = now) => ({
  ...scope, enabled: true, now: at, reference,
  confirmation: { ...scope, ...reference, checkedAt: at, visibility: 'public', currentFeedCid: reference.cid, projectionId },
});
const publicDisplay = (fields = display) => () => ({ ...reference, projectionId, display: fields });
const visibility = (value, at = now) => ({ ...scope, ...reference, checkedAt: at, visibility: value });
const noRead = () => assert.fail('Unexpected content read');

test('default-off and unverified exact item/CID checks never read display', () => {
  const reads = [];
  const recordRead = value => { reads.push(value); return publicDisplay()(); };
  assert.deepEqual(prepareNewsReviewFixture({ ...input(), enabled: false }, recordRead), { disposition: 'disabled' });
  for (const change of [
    { articleId: 'b'.repeat(64) }, { cid: 'b' + 'c'.repeat(50) },
    { checkedAt: now - 30_001 }, { checkedAt: now + 1 },
    { namespace: 'another-pilot' }, { source: 'production' },
  ]) {
    const request = input();
    Object.assign(request.confirmation, change);
    const invalid = prepareNewsReviewFixture(request, recordRead);
    assert.equal(invalid.hold.reason, 'confirmation-unverified');
  }
  assert.equal(prepareNewsReviewFixture({ ...input(), source: 'production' }, recordRead).disposition, 'invalid-fixture');
  assert.deepEqual(reads, []);
});

test('verified draft, withdrawal and superseded public CID are definitive exclusions for this event', () => {
  const reads = [];
  const recordRead = value => { reads.push(value); return publicDisplay()(); };
  for (const status of ['draft', 'withdrawn']) {
    assert.deepEqual(prepareNewsReviewFixture({ ...input(), confirmation: visibility(status) }, recordRead),
      { disposition: 'excluded', reason: status, reference });
  }
  const request = input();
  request.confirmation.currentFeedCid = 'b' + 'b'.repeat(50);
  assert.deepEqual(prepareNewsReviewFixture(request, recordRead),
    { disposition: 'excluded', reason: 'superseded-feed-revision', reference });
  assert.deepEqual(reads, []);
});

test('a later exact confirmation can admit a pending CID using an opaque saved hold', () => {
  let calls = 0;
  const read = value => {
    calls++;
    assert.deepEqual(value, { ...reference, projectionId });
    const fields = { ...display };
    Object.defineProperty(fields, 'privateSource', { enumerable: true, get: noRead });
    fields.workflowId = 'private-workflow';
    return publicDisplay(fields)();
  };
  const waiting = prepareNewsReviewFixture({ ...input(), confirmation: visibility('pending') }, read);
  assert.equal(waiting.hold.reason, 'pending-publication');
  assert.equal(waiting.retryAt, now + NEWS_RECHECK_MS);
  assert.deepEqual(Object.keys(waiting.hold).sort(),
    ['attempts', 'checkedAt', 'namespace', 'parked', 'reason', 'reference', 'source']);
  const saved = JSON.parse(JSON.stringify(waiting.hold));
  assert.deepEqual(prepareNewsReviewFixture({ ...input(now + 1), hold: saved }, read), waiting);
  assert.equal(calls, 0);

  const later = prepareNewsReviewFixture({ ...input(waiting.retryAt), hold: saved }, read);
  assert.equal(calls, 1);
  assert.deepEqual(later, { disposition: 'ready', payload: { ...reference, ...display } });
});

test('temporary source failure is bounded, emits one stable alert and retains the exact item/CID', () => {
  let last;
  let at = now;
  for (let attempt = 1; attempt <= MAX_NEWS_CHECKS; attempt++) {
    last = prepareNewsReviewFixture({ ...input(at), confirmation: null, hold: last?.hold }, noRead);
    assert.equal(last.hold.reason, 'source-unavailable');
    assert.equal(last.hold.attempts, attempt);
    assert.deepEqual(last.hold.reference, reference);
    if (attempt < MAX_NEWS_CHECKS) {
      assert.equal(last.alert, null);
      at = last.retryAt;
    }
  }
  assert.equal(last.hold.parked, true);
  assert.equal(last.retryAt, null);
  assert.match(last.alert.id, /^[a-f0-9]{64}$/);
  const restarted = prepareNewsReviewFixture({ ...input(at + NEWS_RECHECK_MS), hold: structuredClone(last.hold) }, noRead);
  assert.deepEqual(restarted, { ...last, alert: null });
  const foreign = { ...reference, cid: 'b' + 'd'.repeat(50) };
  assert.equal(prepareNewsReviewFixture({ ...input(at), reference: foreign, hold: last.hold }, noRead).disposition, 'invalid-fixture');
});

test('display read must corroborate the exact source decision and does not expose errors', () => {
  for (const change of [{ cid: 'b' + 'd'.repeat(50) }, { projectionId: '00000000-0000-4000-8000-000000000052' }]) {
    const invalid = prepareNewsReviewFixture(input(), () => ({ ...publicDisplay()(), ...change }));
    assert.equal(invalid.hold.reason, 'display-unverified');
    assert.equal(invalid.payload, undefined);
  }
  const privateError = prepareNewsReviewFixture(input(), () => { throw new Error('private-source-failure'); });
  assert.equal(privateError.hold.reason, 'source-unavailable');
  assert.ok(!JSON.stringify(privateError).includes('private-source-failure'));
});

test('invalid HTTP 400-shaped fields park once with field names only, and size is a separate bound', () => {
  for (const [field, value] of [
    ['publication', '   '], ['createdAt', 'unknown'], ['points', Array(5).fill('Synthetic point')],
    ['authors', ['A', 3]], ['sourceUrl', 'file:///local'], ['context', 'x'.repeat(2401)],
  ]) {
    const invalid = prepareNewsReviewFixture(input(), publicDisplay({ ...display, [field]: value }));
    assert.equal(invalid.hold.reason, 'invalid-intake-fields');
    assert.deepEqual(invalid.alert.fields, [field]);
    assert.equal(invalid.retryAt, null);
    assert.equal(invalid.payload, undefined);
    assert.ok(!JSON.stringify(invalid).includes('file:///local'));
    assert.equal(prepareNewsReviewFixture({ ...input(now + NEWS_RECHECK_MS), hold: invalid.hold }, noRead).alert, null);
  }
  const large = prepareNewsReviewFixture(input(), publicDisplay({ ...display, authors: Array(30).fill('é'.repeat(2400)) }));
  assert.equal(large.hold.reason, 'intake-too-large');
  assert.equal(large.retryAt, null);
});

test('existing intake creates only paused human proposals and same-CID replay dispatches nothing', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('Fixture attempted outbound'));
  const db = new PGlite();
  try {
    await db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    for (const workflow of newsBriefingWorkflows) {
      await db.query('INSERT INTO workflow_definitions (id,document) VALUES ($1,$2)', [workflow.id, workflow]);
    }
    const sql = { query: async (statement, args) => (await db.query(statement, args)).rows };
    const ready = prepareNewsReviewFixture(input(), publicDisplay());
    assert.equal(ready.disposition, 'ready');
    const initial = await receiveBriefing(sql, ready.payload);
    assert.deepEqual(initial.proposals.map(p => p.created), [1, 1, 1]);
    const replay = await receiveBriefing(sql, prepareNewsReviewFixture(input(), publicDisplay()).payload);
    assert.deepEqual(replay.proposals.map(p => p.created), [0, 0, 0]);

    const runs = await sql.query('SELECT document FROM workflow_runs');
    assert.equal(runs.length, 3);
    for (const { document } of runs) {
      assert.equal(document.status, 'paused');
      assert.equal(document.kind, 'human');
      assert.equal(document.source.cid, reference.cid);
      assert.ok(document.steps.every(step => step.status === 'pending'));
    }
    assert.deepEqual(await sql.query('SELECT action, count(*)::int AS n FROM workflow_events GROUP BY action'),
      [{ action: 'proposal.created', n: 3 }]);
    assert.deepEqual(await sql.query('SELECT count(*)::int AS n FROM workflow_device_jobs'), [{ n: 0 }]);
    assert.equal(outbound.mock.callCount(), 0);
  } finally {
    await db.close();
  }
});
