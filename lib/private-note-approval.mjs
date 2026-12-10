import { createHash } from 'node:crypto';
import { z } from 'zod';
import { crmAssignment } from './crm-assignment-claim.mjs';
import { crmAssignmentLifecycleEnabled, verifyNoteClaimDecision } from './crm-assignment-lifecycle.mjs';
import { canonical } from './device-roles-proof.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const exactReview = z.strictObject({
  owner: z.string().min(1).max(128), originalRunId: z.uuid(), originalRunRevision: z.int().positive(),
  connectionId: z.uuid(), tenant: z.string().min(1).max(128), workspace: z.uuid(),
  credentialId: hex, runtimeBindingDigest: hex, leaseId: z.uuid(), policyDigest: z.string().min(1).max(128),
  assignment: crmAssignment, destination: z.literal('crm-task-note-only'),
});
const binding = z.strictObject({ review: exactReview, expiresAt: z.int().positive() });
const packet = z.strictObject({ proof: z.record(z.string(), z.unknown()), signature: z.string().min(1).max(128) });

/**
 * Private createHandler dependency; never a route or an environment-configured
 * network client. Only the authenticated service host may compose these ports.
 * 'current' is the host's revocation-aware exact one-task service binding, not
 * browser input. 'decideClaim' uses the existing enrolled device/MCP signed Roles
 * proof path; 'readPausedConsent' uses the CRM-owned dataset bearer and protected
 * paused issuer independently. No generic fetch, key, credential or URL here.
 */
export function createPrivateNoteApproval({
  env = process.env, current, decideClaim, readPausedConsent, now = Date.now,
} = {}) {
  const enabled = () => env.WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED === '1' &&
    env.WORKFLOW_CRM_NOTE_REVIEW_ENABLED === '1' && crmAssignmentLifecycleEnabled(env);
  if (!enabled() || [current, decideClaim, readPausedConsent].some(port => typeof port !== 'function')) return null;
  return async input => {
    try {
      const review = exactReview.parse(input);
      const reviewDigest = hash(review);
      const authorized = () => {
        if (!enabled()) throw Error();
        const live = binding.parse(current());
        if (live.expiresAt <= now() || live.expiresAt - now() > 900000 || hash(live.review) !== reviewDigest) throw Error();
        return live.expiresAt;
      };
      const deadline = authorized();
      const recheck = () => { if (deadline !== authorized()) throw Error(); };
      const assignment = review.assignment;
      const assignmentDigest = hash(assignment);
      const parameters = {tool:'workflow_claim',arguments:{
        connectionId:review.connectionId, workflowId:assignment.workflowId,
        assignmentDigest, operationId:assignment.assignmentId,
      }};
      const decision = structuredClone(await decideClaim(structuredClone({ review, action:'workflow:claim',
        operationId:assignment.assignmentId, parameters })));
      recheck();
      verifyNoteClaimDecision(assignment, assignmentDigest, review, decision, env.ROLES_MCP_DECISION_PUBLIC_KEY, now());
      const body = {version:1,connectionId:review.connectionId, assignment, originalRunId:review.originalRunId,
        originalRunRevision:review.originalRunRevision,destination:review.destination};
      const consent = packet.parse(await readPausedConsent(structuredClone(body), structuredClone(decision)));
      recheck();
      verifyNoteClaimDecision(assignment, assignmentDigest, review, decision, env.ROLES_MCP_DECISION_PUBLIC_KEY, now());
      if (!Number.isSafeInteger(consent.proof.expiresAt) || consent.proof.expiresAt > deadline) return null;
      const crmProof = Buffer.from(JSON.stringify(consent)).toString('base64url');
      if (crmProof.length > 16384) return null;
      // The app handler verifies CRM signature/scope, policy head and deadlines
      // again at its original transactional queue boundary.
      return { crmProof, decision };
    } catch { return null; }
  };
}
