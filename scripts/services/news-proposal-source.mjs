import { z } from 'zod';
import { briefingEvent } from '../../lib/news-trigger.mjs';

export const newsProposalReference = briefingEvent.pick({ articleId: true, cid: true });
export const newsProposalPosition = z.strictObject({
  time: z.iso.datetime().regex(/T\d{2}:\d{2}:\d{2}(?:\.[0-9]{1,6})?Z$/),
  cid: newsProposalReference.shape.cid,
});
const requested = z.strictObject({ position: newsProposalPosition, reference: newsProposalReference });
const displayKeys = Object.keys(briefingEvent.omit({ articleId: true, cid: true }).shape);
const confirmation = newsProposalReference.extend({
  visibility: z.literal('public'), currentFeedCid: newsProposalReference.shape.cid,
  checkedAt: z.int().nonnegative(), projectionId: z.uuid(),
});
export const newsProposalHold = z.strictObject({
  hold: z.enum(['source_unavailable', 'publication_unapproved', 'reference_mismatch', 'approval_expired', 'display_unverified']),
  position: newsProposalPosition.nullable(),
});
const sameReference = (left, right) => left?.articleId === right.articleId && left.cid === right.cid;
export function isCurrentNewsApproval(checkedAt, now = Date.now()) {
  const age = now - checkedAt;
  return Number.isSafeInteger(checkedAt) && age >= 0 && age < 15_000;
}

// Both capabilities belong to the trusted source module. The enumerator supplies
// one opaque reference. Only the matching News decision can supply its display.
export function createNewsProposalSource({ readNextReference, resolveCurrentFeedHandoff, now = Date.now }) {
  return async function readNextApprovedProjection(cursor) {
    let position = null;
    const hold = code => ({ hold: code, position });
    try {
      const input = await readNextReference(cursor);
      if (input === null) return null;
      const request = requested.safeParse(input);
      if (!request.success) return hold('reference_mismatch');
      const { reference } = request.data;
      position = request.data.position;
      if (position.cid !== reference.cid) return hold('reference_mismatch');

      const decision = await resolveCurrentFeedHandoff(reference.articleId, reference.cid);
      if (!decision?.confirmation) return hold('source_unavailable');
      if (decision.status !== 'eligible') return hold('publication_unapproved');
      const approved = confirmation.safeParse(decision.confirmation);
      if (!approved.success || !sameReference(approved.data, reference) || approved.data.currentFeedCid !== reference.cid) {
        return hold('reference_mismatch');
      }
      const { checkedAt, projectionId } = approved.data;
      if (!isCurrentNewsApproval(checkedAt, now())) return hold('approval_expired');
      if (typeof decision.readApprovedDisplay !== 'function') return hold('display_unverified');

      const reply = await decision.readApprovedDisplay({ ...reference, projectionId });
      if (!isCurrentNewsApproval(checkedAt, now())) return hold('approval_expired');
      if (!sameReference(reply, reference) || reply.projectionId !== projectionId
          || !reply.display || typeof reply.display !== 'object' || Array.isArray(reply.display)) {
        return hold('display_unverified');
      }
      const fields = Object.fromEntries(displayKeys.filter(key => Object.hasOwn(reply.display, key))
        .map(key => [key, reply.display[key]]));
      return { position, reference, approvalCheckedAt: checkedAt, projection: { ...reference, ...fields } };
    } catch {
      return hold('source_unavailable');
    }
  };
}
