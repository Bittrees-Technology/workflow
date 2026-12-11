// One approved News projection per invocation. The source module owns the
// current public-feed check and returns only approved display fields.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { z } from 'zod';
import { briefingEvent } from '../../lib/news-trigger.mjs';
import { isCurrentNewsApproval, newsProposalHold, newsProposalPosition as position, newsProposalReference as reference } from './news-proposal-source.mjs';

const root = process.env.NEWS_PROPOSALS_ROOT || '/srv/storage/bittrees-news-proposals';
const cursorSchema = position.extend({ cid: z.union([reference.shape.cid, z.literal('')]) });
const candidate = z.strictObject({ position, reference, approvalCheckedAt: z.int().nonnegative(), projection: briefingEvent });
const read = async name => JSON.parse(await fs.readFile(`${root}/${name}`, 'utf8'));
const save = async (name, value) => {
  await fs.writeFile(`${root}/${name}.tmp`, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(`${root}/${name}.tmp`, `${root}/${name}`);
};

function order({ time, cid }) {
  // Preserve PostgreSQL microseconds and compare CID only at the same instant.
  return time.replace(/(?:\.(\d{1,6}))?Z$/, (_, fraction = '') => '.' + fraction.padEnd(6, '0') + 'Z') + cid;
}

async function park(cursor, next, issues) {
  const rejectionKey = createHash('sha256').update(JSON.stringify([cursor, next, issues])).digest('hex');
  let previous;
  try { previous = await read('status.json'); }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  if (previous?.rejectionKey !== rejectionKey) {
    await save('status.json', { ok: false, processed: 0, error: 'projection_rejected', rejectionKey, issues });
    console.error(JSON.stringify({ issues }));
  }
  process.exitCode = 1;
}

const succeeded = (cursor, processed = 0) =>
  save('status.json', { ok: true, checkedAt: new Date().toISOString(), processed, cursor });

async function run() {
  const sourceModule = process.env.NEWS_PROPOSALS_SOURCE_MODULE;
  if (!sourceModule) {
    await save('status.json', { ok: false, processed: 0, error: 'approved_projection_source_unconfigured' });
    process.exitCode = 1;
    return;
  }
  const cursor = cursorSchema.parse(await read('cursor.json'));
  const { readNextApprovedProjection } = await import(sourceModule);
  const input = await readNextApprovedProjection(cursor);
  if (input === null) return succeeded(cursor);
  const held = newsProposalHold.safeParse(input);
  if (held.success) return park(cursor, held.data.position, [{ field: 'approval', code: held.data.hold }]);

  const parsed = candidate.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => ({ field: issue.path.join('.') || 'candidate', code: issue.code }));
    issues.sort((a, b) => a.field.localeCompare(b.field) || a.code.localeCompare(b.code));
    const next = position.safeParse(input?.position);
    return park(cursor, next.success ? next.data : null, issues);
  }

  const { position: next, reference: exact, projection, approvalCheckedAt } = parsed.data;
  if (exact.articleId !== projection.articleId || exact.cid !== projection.cid || exact.cid !== next.cid) {
    return park(cursor, next, [{ field: 'projection', code: 'reference_mismatch' }]);
  }
  if (order(next) <= order(cursor)) return succeeded(cursor);
  const expired = () => park(cursor, next, [{ field: 'approval', code: 'approval_expired' }]);
  if (!isCurrentNewsApproval(approvalCheckedAt)) return expired();

  const body = JSON.stringify(projection);
  if (Buffer.byteLength(body) > 24_000) {
    return park(cursor, next, [{ field: 'projection', code: 'request_too_large' }]);
  }
  const config = await read('config.json');
  if (!isCurrentNewsApproval(approvalCheckedAt)) return expired();
  const response = await fetch('https://workflow.bittrees.org/api/triggers/news-briefing', {
    method: 'POST', headers: { authorization: 'Bearer ' + config.token, 'content-type': 'application/json' },
    body, redirect: 'error', signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw Error('trigger_http_' + response.status);
  if ((await response.json()).accepted !== true) throw Error('trigger_not_accepted');
  await save('cursor.json', next);
  await succeeded(next, 1);
}

try {
  await run();
} catch (error) {
  const code = /^trigger_(?:http_\d{3}|not_accepted)$/.test(error?.message)
    ? error.message : 'source_or_transport_failure';
  await save('status.json', { ok: false, checkedAt: new Date().toISOString(), processed: 0, error: code });
  console.error('Briefing proposal check failed; cursor retained for retry.');
  process.exitCode = 1;
}
