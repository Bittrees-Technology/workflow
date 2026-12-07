import { createHash } from 'node:crypto';
import { z } from 'zod';
import { briefingEvent } from '../../lib/news-trigger.mjs';
import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';

export const NEWS_RECHECK_MS = 600_000;
export const MAX_NEWS_CHECKS = 3;
const CONFIRMATION_MAX_AGE_MS = 30_000;
const MAX_INTAKE_BYTES = 24_000;
const time = z.int().nonnegative();
const referenceSchema = briefingEvent.pick({ articleId: true, cid: true });
const displayKeys = [
  'title', 'publication', 'authors', 'publishedAt', 'createdAt', 'sourceUrl',
  'summary', 'points', 'context', 'limitations',
];
const scope = { source: z.literal(DAO_PILOT_SOURCE), namespace: z.literal(DAO_PILOT_NAMESPACE) };
const confirmationScope = { ...scope, ...referenceSchema.shape, checkedAt: time };
const confirmationSchema = z.discriminatedUnion('visibility', [
  z.strictObject({
    ...confirmationScope, visibility: z.literal('public'),
    currentFeedCid: briefingEvent.shape.cid, projectionId: z.uuid(),
  }),
  z.strictObject({ ...confirmationScope, visibility: z.enum(['pending', 'draft', 'withdrawn']) }),
]);
const displaySchema = z.strictObject({
  ...referenceSchema.shape, projectionId: z.uuid(),
  display: z.custom(value => value !== null && typeof value === 'object' && !Array.isArray(value)),
});
const reasonSchema = z.enum([
  'source-unavailable', 'confirmation-unverified', 'pending-publication',
  'display-unverified', 'invalid-intake-fields', 'intake-too-large', 'no-review-material',
]);
const holdSchema = z.strictObject({
  ...scope, reference: referenceSchema,
  reason: reasonSchema, attempts: z.int().min(1).max(MAX_NEWS_CHECKS),
  checkedAt: time, parked: z.boolean(),
}).refine(hold => hold.attempts < MAX_NEWS_CHECKS || hold.parked);
const sameReference = (left, right) => left.articleId === right.articleId && left.cid === right.cid;

function heldView(hold, alert = null) {
  return {
    disposition: 'held', hold, alert,
    retryAt: hold.parked ? null : hold.checkedAt + NEWS_RECHECK_MS,
  };
}

// The optional display reader is an in-memory fixture function. Its projection
// must come from the same News-owned decision as the exact metadata confirmation.
export function prepareNewsReviewFixture(input = {}, readApprovedDisplay) {
  if (input.enabled !== true) return { disposition: 'disabled' };
  const { now, confirmation, hold: savedHold = null } = input;
  const fixture = z.strictObject({ ...scope, reference: referenceSchema, now: time }).safeParse({
    source: input.source, namespace: input.namespace, reference: input.reference, now,
  });
  const prior = holdSchema.nullable().safeParse(savedHold);
  if (!fixture.success || !prior.success) return { disposition: 'invalid-fixture' };
  const { reference } = fixture.data;
  const previous = prior.data;
  if (previous && (!sameReference(previous.reference, reference) || previous.checkedAt > now)) {
    return { disposition: 'invalid-fixture' };
  }
  if (previous && (previous.parked || now < previous.checkedAt + NEWS_RECHECK_MS)) return heldView(previous);

  function hold(reason, { park = false, fields } = {}) {
    const attempts = (previous?.attempts ?? 0) + 1;
    const parked = park || attempts === MAX_NEWS_CHECKS;
    const next = {
      source: DAO_PILOT_SOURCE, namespace: DAO_PILOT_NAMESPACE,
      reference, reason, attempts, checkedAt: now, parked,
    };
    const alert = parked ? {
      id: createHash('sha256').update(`bittrees.dao.news-review-hold.v1:${reference.articleId}:${reference.cid}`).digest('hex'),
      reason,
      ...(fields ? { fields } : {}),
    } : null;
    return heldView(next, alert);
  }

  if (confirmation == null) return hold('source-unavailable');
  const verified = confirmationSchema.safeParse(confirmation);
  if (!verified.success || !sameReference(verified.data, reference)
      || verified.data.checkedAt > now || now - verified.data.checkedAt > CONFIRMATION_MAX_AGE_MS) {
    return hold('confirmation-unverified');
  }
  const eligibility = verified.data;
  if (eligibility.visibility === 'withdrawn' || eligibility.visibility === 'draft') {
    return { disposition: 'excluded', reason: eligibility.visibility, reference };
  }
  if (eligibility.visibility === 'pending') return hold('pending-publication');
  if (eligibility.currentFeedCid !== reference.cid) {
    return { disposition: 'excluded', reason: 'superseded-feed-revision', reference };
  }
  if (typeof readApprovedDisplay !== 'function') return hold('source-unavailable');

  let payload;
  try {
    const projection = displaySchema.safeParse(readApprovedDisplay({ ...reference, projectionId: eligibility.projectionId }));
    if (!projection.success || !sameReference(projection.data, reference)
        || projection.data.projectionId !== eligibility.projectionId) {
      return hold('display-unverified');
    }
    // Read only reviewed display fields. Source-only context and control fields are never copied.
    const fields = Object.fromEntries(displayKeys.filter(key => Object.hasOwn(projection.data.display, key))
      .map(key => [key, projection.data.display[key]]));
    const validated = briefingEvent.safeParse({ ...reference, ...fields });
    if (!validated.success) {
      const invalidFields = [...new Set(validated.error.issues.map(issue => issue.path[0]))]
        .filter(field => displayKeys.includes(field));
      return hold('invalid-intake-fields', { park: true, fields: invalidFields });
    }
    payload = validated.data;
  } catch {
    return hold('source-unavailable');
  }

  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_INTAKE_BYTES) return hold('intake-too-large', { park: true });
  if (!(payload.points.length || payload.context || payload.limitations)) return hold('no-review-material', { park: true });
  return { disposition: 'ready', payload };
}
