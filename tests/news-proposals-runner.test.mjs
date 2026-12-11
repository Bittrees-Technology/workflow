import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createNewsProposalSource } from '../scripts/services/news-proposal-source.mjs';

test('Acer entry point parks invalid approved projections and recovers original delivery', async t => {
  const root = '/disposable/news-proposals';
  const original = { time: '2026-12-07T08:30:00.000001Z', cid: 'b' + 'a'.repeat(50) };
  const position = { time: '2026-12-07T08:30:00.000002Z', cid: 'b' + 'b'.repeat(50) };
  const reference = { articleId: 'c'.repeat(64), cid: position.cid };
  const valid = {
    ...reference, title: 'Synthetic briefing', publication: 'Synthetic publisher', authors: [],
    publishedAt: null, createdAt: '2026-12-07T08:30:00Z', sourceUrl: 'https://example.org/article',
    summary: 'Synthetic summary', points: ['Synthetic evidence'],
  };
  const files = new Map([
    [`${root}/cursor.json`, JSON.stringify(original)],
    [`${root}/config.json`, JSON.stringify({ token: 'synthetic-only' })],
  ]);
  let onConfigRead = () => {};
  t.mock.method(fs, 'readFile', async file => {
    if (!files.has(file)) throw Object.assign(Error('Missing fixture file'), { code: 'ENOENT' });
    if (file === `${root}/config.json`) onConfigRead();
    return files.get(file);
  });
  t.mock.method(fs, 'writeFile', async (file, value) => files.set(file, value));
  t.mock.method(fs, 'rename', async (from, to) => { files.set(to, files.get(from)); files.delete(from); });
  const errorLog = t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  let candidate = { position, reference, approvalCheckedAt: Date.now(), projection: { ...valid, context: ' ', privateMarker: 'never print this' } };
  const sourceKey = 'newsFixture' + randomUUID();
  globalThis[sourceKey] = async () => candidate;
  const env = {
    NEWS_PROPOSALS_ROOT: root,
    NEWS_PROPOSALS_SOURCE_MODULE: 'data:text/javascript,' + encodeURIComponent(
      `export const readNextApprovedProjection = cursor => globalThis[${JSON.stringify(sourceKey)}](cursor)`,
    ),
    PG_MODULE: 'data:text/javascript,throw%20Error("Archive%20scan%20forbidden")',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const exitCode = process.exitCode;
  Object.assign(process.env, env);
  t.after(() => {
    delete globalThis[sourceKey];
    process.exitCode = exitCode;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const submitted = [];
  const sink = new Set();
  const send = t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'https://workflow.bittrees.org/api/triggers/news-briefing');
    assert.equal(request.method, 'POST');
    const body = JSON.parse(request.body);
    submitted.push(body);
    const duplicate = sink.has(body.cid);
    sink.add(body.cid);
    if (!duplicate) throw Error('Fixture lost the reply after accepting the CID');
    return Response.json({ accepted: true, proposals: [{ created: 0 }] });
  });
  const run = async () => {
    process.exitCode = 0;
    await import(new URL(`../scripts/services/news-proposals.mjs?restart=${randomUUID()}`, import.meta.url));
    const code = process.exitCode;
    process.exitCode = 0;
    return code;
  };
  const cursor = () => JSON.parse(files.get(`${root}/cursor.json`));
  const status = () => JSON.parse(files.get(`${root}/status.json`));
  assert.equal(await run(), 1);
  assert.deepEqual(status().issues, [
    { field: 'projection', code: 'unrecognized_keys' },
    { field: 'projection.context', code: 'too_small' },
  ]);
  assert.doesNotMatch(JSON.stringify([...files.values(), ...errorLog.mock.calls.map(call => call.arguments)]), /privateMarker|never print this/);
  const parked = files.get(`${root}/status.json`);
  assert.equal(await run(), 1);
  assert.equal(files.get(`${root}/status.json`), parked);
  assert.equal(errorLog.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(cursor(), original);

  candidate = { ...candidate, projection: { ...valid, cid: original.cid } };
  assert.equal(await run(), 1);
  assert.deepEqual(status().issues, [{ field: 'projection', code: 'reference_mismatch' }]);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(cursor(), original);

  const projectionId = randomUUID();
  const { articleId, cid, ...display } = valid;
  let at = Date.now();
  t.mock.method(Date, 'now', () => at);
  let mode, displayReads = 0;
  globalThis[sourceKey] = createNewsProposalSource({
    readNextReference: async () => ({ position, reference }),
    resolveCurrentFeedHandoff: async (requestedItem, requestedCid) => {
      assert.deepEqual({ articleId: requestedItem, cid: requestedCid }, reference);
      if (mode === 'unavailable') throw Error('private source failure detail');
      return {
        status: mode === 'pending' ? 'deferred' : 'eligible',
        confirmation: {
          ...reference, visibility: mode === 'pending' ? 'pending' : 'public', projectionId,
          articleId: mode === 'wrong-item' ? 'd'.repeat(64) : articleId,
          currentFeedCid: mode === 'wrong-current' ? original.cid : cid,
          checkedAt: mode === 'stale' ? at - 15_000 : at,
        },
        readApprovedDisplay(key) {
          displayReads++;
          assert.deepEqual(key, { articleId, cid, projectionId });
          return {
            ...key, projectionId: mode === 'wrong-projection' ? randomUUID() : projectionId,
            get display() {
              assert.notEqual(mode, 'wrong-projection', 'Do not read display after an identity mismatch');
              return { ...display, internalOnly: 'private projection annotation' };
            },
          };
        },
      };
    },
  });
  for (const [scenario, code, expectedDisplayReads] of [
    ['unavailable', 'source_unavailable', 0],
    ['pending', 'publication_unapproved', 0],
    ['wrong-item', 'reference_mismatch', 0],
    ['wrong-current', 'reference_mismatch', 0],
    ['stale', 'approval_expired', 0],
    ['wrong-projection', 'display_unverified', 1],
  ]) {
    mode = scenario;
    assert.equal(await run(), 1);
    assert.deepEqual(status().issues, [{ field: 'approval', code }], scenario);
    assert.equal(displayReads, expectedDisplayReads);
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual(cursor(), original);
  }
  mode = 'current';
  onConfigRead = () => { at += 15_000; };
  assert.equal(await run(), 1);
  assert.deepEqual(status().issues, [{ field: 'approval', code: 'approval_expired' }]);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(cursor(), original);
  onConfigRead = () => {};

  assert.equal(await run(), 1);
  assert.deepEqual(cursor(), original);
  assert.equal(await run(), 0);
  assert.deepEqual(cursor(), position);
  assert.deepEqual(submitted, [valid, valid]);
  assert.equal(sink.size, 1);
  assert.equal(await run(), 0);
  assert.equal(send.mock.callCount(), 2);
  assert.deepEqual(cursor(), position);

  delete process.env.NEWS_PROPOSALS_SOURCE_MODULE;
  const readsBeforeDisable = displayReads;
  assert.equal(await run(), 1);
  assert.equal(displayReads, readsBeforeDisable);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(status().error, 'approved_projection_source_unconfigured');
});
