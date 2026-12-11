import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonical, verifyEd25519 } from '../../lib/device-roles-proof.mjs';

const uuid = z.uuid();
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const deadline = z.int().positive();
const scope = {
  principal: z.string().min(1).max(128), tenant: z.string().min(1).max(128), workspaceId: uuid,
};
const localId = z.string().min(1).max(100);
const reviewedHandoff = z.strictObject({
  version: z.literal(1), operationId: uuid, ...scope, approvalId: uuid,
  source: z.strictObject({
    meetingId: uuid, revision: z.int().positive(), actionId: localId, projectionDigest: hex,
    citationIds: z.array(localId).min(1).max(30).refine(ids => new Set(ids).size === ids.length),
  }),
});
const draft = { draftId: uuid, draftRevision: z.int().positive(), status: z.literal('draft'), assigneeId: z.null() };
const receipt = z.strictObject({
  version: z.literal(1), kind: z.literal('autonote-draft-receipt'),
  issuer: z.literal('https://crm.bittrees.org'), audience: z.literal('https://workflow.bittrees.org'),
  operationId: uuid, sourceDigest: hex, ...draft, issuedAt: deadline, expiresAt: deadline,
});
const requestBody = z.strictObject({
  handoff: reviewedHandoff,
  receipt: z.strictObject({ proof: receipt, signature: z.string().min(1).max(128) }),
});
const role = z.strictObject({ ...scope, role: z.enum(['owner', 'editor']), expiresAt: deadline });
const approval = z.strictObject({ approvalId: uuid, operationId: uuid, sourceDigest: hex, approved: z.literal(true), expiresAt: deadline });
const currentDraft = z.strictObject({ workspaceId: uuid, operationId: uuid, sourceDigest: hex, ...draft, expiresAt: deadline });
const same = (left, right, fields) => fields.every(field => left?.[field] === right[field]);
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
export const autoNoteHandoffDigest = handoff => digest(reviewedHandoff.parse(handoff));
export const autoNoteDraftReceiptMessage = proof => 'Bittrees CRM AutoNote draft receipt v1\n' + canonical(proof);
const held = (status, reason) => Response.json({ state: 'held', reason }, { status });
const route = /^\/api\/staging\/autonote-drafts\/([a-f0-9-]{36})$/;

// Fixture-only HTTP boundary. Server-owned readers supply current scoped role,
// exact AutoNote approval and CRM draft state. None may read the transcript or
// issue an assignment. The production API does not mount this handler.
export async function receiveAutoNoteDraft(request, {
  enabled = false, caller, sql, crmKey, readRole, readApproval, readDraft, clock = Date.now,
} = {}) {
  if (enabled !== true) return held(404, 'disabled');
  const url = new URL(request.url);
  const match = route.exec(url.pathname);
  if (!match || url.search) return held(404, 'unknown-path');
  if (request.method !== 'POST') return held(405, 'method');
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return held(415, 'content-type');
  let raw;
  try {
    const body = await request.text();
    if (Buffer.byteLength(body) > 8000) return held(413, 'body-too-large');
    raw = requestBody.parse(JSON.parse(body));
  } catch { return held(400, 'invalid-handoff'); }
  const { handoff, receipt: signed } = raw;
  const { proof } = signed;
  const { operationId } = handoff;
  const sourceDigest = autoNoteHandoffDigest(handoff);
  if (match[1] !== operationId || operationId !== proof.operationId || sourceDigest !== proof.sourceDigest) {
    return held(409, 'handoff-mismatch');
  }
  if (!same(caller, handoff, Object.keys(scope))) return held(403, 'caller-scope');
  const now = clock();
  if (proof.issuedAt > now || proof.expiresAt <= now || proof.expiresAt <= proof.issuedAt
      || proof.expiresAt - proof.issuedAt > 15_000
      || !verifyEd25519(autoNoteDraftReceiptMessage(proof), signed.signature, crmKey)) {
    return held(403, 'invalid-draft-proof');
  }
  const key = { operationId, sourceDigest };
  try {
    const permitted = role.safeParse(await readRole(caller));
    if (!permitted.success || !same(permitted.data, handoff, Object.keys(scope)) || permitted.data.expiresAt <= clock()) {
      return held(403, 'role-unavailable');
    }
    const reviewed = approval.safeParse(await readApproval({ ...key, approvalId: handoff.approvalId }));
    if (!reviewed.success || !same(reviewed.data, { ...key, approvalId: handoff.approvalId }, ['operationId', 'sourceDigest', 'approvalId'])
        || reviewed.data.expiresAt <= clock()) {
      return held(409, 'approval-changed');
    }
    const stored = currentDraft.safeParse(await readDraft({ ...key, draftId: proof.draftId }));
    if (!stored.success || stored.data.workspaceId !== handoff.workspaceId
        || !same(stored.data, proof, ['operationId', 'sourceDigest', ...Object.keys(draft)])) {
      return held(409, 'draft-changed');
    }
    const expiresAt = Math.min(proof.expiresAt, permitted.data.expiresAt, reviewed.data.expiresAt, stored.data.expiresAt);
    if (clock() >= expiresAt) return held(409, 'evidence-expired');

    const acknowledgment = { ...key, draftId: proof.draftId, draftRevision: proof.draftRevision };
    const fingerprint = digest(acknowledgment);
    const [inserted] = await sql.query(`INSERT INTO staged_autonote_draft_receipts(operation_id,fingerprint,acknowledgment)
      SELECT $1::uuid,$2,$3::jsonb WHERE clock_timestamp()<to_timestamp($4/1000.0)
      ON CONFLICT (operation_id) DO NOTHING RETURNING acknowledgment`,
    [operationId, fingerprint, acknowledgment, expiresAt]);
    if (inserted) return Response.json({ state: 'draft-acknowledged', receipt: inserted.acknowledgment, replayed: false }, { status: 201 });
    const [prior] = await sql.query('SELECT fingerprint,acknowledgment FROM staged_autonote_draft_receipts WHERE operation_id=$1', [operationId]);
    if (clock() >= expiresAt) return held(409, 'evidence-expired');
    if (prior?.fingerprint !== fingerprint) return held(409, 'operation-conflict');
    return Response.json({ state: 'draft-acknowledged', receipt: prior.acknowledgment, replayed: true });
  } catch {
    return held(503, 'current-source-unavailable');
  }
}
