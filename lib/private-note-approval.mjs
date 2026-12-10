import { createHash } from 'node:crypto';
import { z } from 'zod';
import { crmAssignment } from './crm-assignment-claim.mjs';
import { crmAssignmentLifecycleEnabled, verifyNoteClaimDecision } from './crm-assignment-lifecycle.mjs';
import { canonical } from './device-roles-proof.mjs';
import { authorizeCrmNoteReadback, crmNoteReadbackEnabled } from './crm-note-readback.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const exactReview = z.strictObject({
  owner: z.string().min(1).max(128), originalRunId: z.uuid(), originalRunRevision: z.int().positive(),
  connectionId: z.uuid(), tenant: z.string().min(1).max(128), workspace: z.uuid(),
  credentialId: hex, runtimeBindingDigest: hex, leaseId: z.uuid(), policyDigest: z.string().min(1).max(128),
  assignment: crmAssignment, destination: z.literal('crm-task-note-only'),
});
const binding = z.strictObject({ review: exactReview, expiresAt: z.int().positive() });
const approvalEnabled = env => env.WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED === '1' &&
  env.WORKFLOW_CRM_NOTE_REVIEW_ENABLED === '1' && crmAssignmentLifecycleEnabled(env);
function currentForReview(current, expected, now) {
  const live = binding.parse(current());
  const clock = now();
  if (live.expiresAt <= clock || live.expiresAt - clock > 900000 || hash(live.review) !== hash(expected)) throw Error();
  return live;
}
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
  const enabled = () => approvalEnabled(env);
  if (!enabled() || [current, decideClaim, readPausedConsent].some(port => typeof port !== 'function')) return null;
  return async input => {
    try {
      const review = exactReview.parse(input);
      const authorized = () => {
        if (!enabled()) throw Error();
        return currentForReview(current, review, now).expiresAt;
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

// One explicitly composed host, one trusted binding for both directions. This
// does not install keys, access the network, or mount the default HTTP handler.
export function createPrivateNoteHostPorts({
  env = process.env, current, decideClaim, readPausedConsent, readbackCredentials, now = Date.now,
} = {}) {
  const {crmSourceBearer, mcpCommittedBearer} = readbackCredentials ?? {};
  const validBearer = value => typeof value === 'string' && /^[!-~]{32,256}$/.test(value);
  const separated = () => validBearer(crmSourceBearer) && validBearer(mcpCommittedBearer) &&
    crmSourceBearer !== mcpCommittedBearer && crmSourceBearer !== env.WORKFLOW_MCP_DEVICE_TOKEN &&
    mcpCommittedBearer !== env.WORKFLOW_MCP_DEVICE_TOKEN;
  const enabled = () => approvalEnabled(env) && crmNoteReadbackEnabled(env) && separated();
  if (!enabled() || typeof current !== 'function') return null;
  const liveBinding = () => enabled() ? current() : null;
  const readCrmNoteApproval = createPrivateNoteApproval({env,current:liveBinding,decideClaim,readPausedConsent,now});
  if (!readCrmNoteApproval) return null;
  return {
    readCrmNoteApproval,
    authorizePrivateNoteReadback(phase, runId, headers, raw) {
      const options = {decisionKey:env.ROLES_MCP_DECISION_PUBLIC_KEY,clock:now};
      // Exact inbound bearer custody decides which port can use this phase.
      // No caller role label is consulted. Only CRM may read paused evidence.
      if (!enabled()) return authorizeCrmNoteReadback(phase,runId,headers,raw,options);
      try { return authorizeCrmNoteReadback(phase,runId,headers,raw,{...options,token:crmSourceBearer}); }
      catch (error) {
        if (phase !== 'committed') throw error;
        return authorizeCrmNoteReadback(phase,runId,headers,raw,{...options,token:mcpCommittedBearer});
      }
    },
    readPrivateNoteBinding({ body, request, decision }) {
      try {
        const live = binding.parse(liveBinding());
        const expected = {
          owner:live.review.owner, originalRunId:body.originalRunId, originalRunRevision:body.originalRunRevision,
          connectionId:body.connectionId, tenant:request.tenant, workspace:request.workspace,
          credentialId:request.credentialId, runtimeBindingDigest:request.runtimeBindingDigest,
          leaseId:request.leaseId, policyDigest:decision.policyDigest, assignment:body.assignment, destination:body.destination,
        };
        const verified = currentForReview(() => live, expected, now);
        return {owner:verified.review.owner, deadline:verified.expiresAt, digest:hash(verified)};
      } catch { return null; }
    },
  };
}
