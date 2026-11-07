import {
  crmResultLeaseProof,
  crmResultLeaseMessage,
} from "./crm-result-lease-contract.mjs";
export {
  verifyCrmResultLease,
  crmResultLeaseMessage,
} from "./crm-result-lease-contract.mjs";
import {
  createHash,
  createPrivateKey,
  sign,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import { crmAssignment } from "./crm-assignment-claim.mjs";
import { crmAssignmentLifecycleEnabled } from "./crm-assignment-lifecycle.mjs";
import { canonical, verifyDecision } from "./device-roles-proof.mjs";
import { authorityCte } from "./storage.mjs";
const fail = (message, status = 403) =>
  Object.assign(Error(message), { status });
const hash = (value) =>
  createHash("sha256").update(canonical(value)).digest("hex");
const hex = z.string().regex(/^[a-f0-9]{64}$/),
  uuid = z.uuid();
const inputSchema = z
  .strictObject({
    assignment: crmAssignment,
    connectionId: uuid,
    runId: uuid,
    leaseId: uuid,
    crmOperationId: uuid,
    operation: z.enum(["write", "receipt", "complete", "completion"]),
    operationId: uuid.optional(),
    resultDigest: hex,
  })
  .refine(
    (v) =>
      ["complete", "completion"].includes(v.operation) ===
      Boolean(v.operationId),
    "Exact completion operation required",
  );
export const crmResultLeaseEnabled = (env = process.env) =>
  crmAssignmentLifecycleEnabled(env) &&
  env.WORKFLOW_CRM_RESULT_LEASE_ENABLED === "1" &&
  Boolean(env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY);
export function crmResultAuthorityParameters(raw) {
  const v = inputSchema.parse(raw),
    assignmentDigest = hash(v.assignment);
  if (v.operation === "complete" || v.operation === "completion")
    return {
      tool: "workflow_crm_completion",
      arguments: {
        runId: v.runId,
        operationId: v.operationId,
        method: v.operation === "complete" ? "PUT" : "GET",
        connectionId: v.connectionId,
        assignmentDigest,
        leaseId: v.leaseId,
        crmOperationId: v.crmOperationId,
        resultDigest: v.resultDigest,
      },
    };
  return {
    tool:
      v.operation === "write"
        ? "workflow_crm_result_write"
        : "workflow_crm_result_read",
    arguments: {
      connectionId: v.connectionId,
      assignmentDigest,
      runId: v.runId,
      leaseId: v.leaseId,
      crmOperationId: v.crmOperationId,
      ...(v.operation === "write" ? { resultDigest: v.resultDigest } : {}),
    },
  };
}
/** Read-only source authorization. This never claims, renews or completes a job.
 * Sign only the actual current lease under a fresh exact Roles decision. */
export async function issueCrmResultLease(
  sql,
  runId,
  headers,
  raw,
  { token, decisionKey, privateKey, refreshAuthority, now = Date.now },
) {
  const expected = Buffer.from("Bearer " + (token ?? "")),
    given = Buffer.from(
      typeof headers.authorization === "string" ? headers.authorization : "",
    );
  if (
    !token ||
    token.length < 32 ||
    given.length !== expected.length ||
    !timingSafeEqual(given, expected) ||
    Object.hasOwn(headers, "cookie") ||
    Object.hasOwn(headers, "origin")
  )
    throw fail("Protected gateway authentication required.", 401);
  if (
    !raw ||
    Buffer.byteLength(typeof raw === "string" ? raw : JSON.stringify(raw)) >
      8000
  )
    throw fail("Invalid result lease payload size.", 413);
  let v, envelope, decision, request;
  try {
    v = inputSchema.parse(typeof raw === "string" ? JSON.parse(raw) : raw);
    if (v.runId !== runId) throw Error();
    const encoded = headers["x-bittrees-roles-decision"];
    if (
      typeof encoded !== "string" ||
      !/^[A-Za-z0-9_-]{1,16384}$/.test(encoded)
    )
      throw Error();
    envelope = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(encoded, "base64url"),
      ),
    );
    request = envelope?.decision?.request;
    decision = verifyDecision(envelope, request, decisionKey, now());
    if (
      !decision.allowed ||
      request.version !== 1 ||
      request.source !== "mcp.bittrees.org" ||
      request.audience !==
        "https://roles.bittrees.org/api/authority/mcp-decision" ||
      !uuid.safeParse(request.requestId).success ||
      request.principal !== v.assignment.principal ||
      request.project !== "workflow" ||
      request.resource !== "workflow:" + v.assignment.workflowId ||
      request.action !== "workflow:complete" ||
      request.stage !== "execute" ||
      request.operationId !== (v.operationId ?? v.crmOperationId) ||
      request.parametersDigest !== hash(crmResultAuthorityParameters(v)) ||
      request.delegationId !== null ||
      !uuid.safeParse(request.leaseId).success ||
      !hex.safeParse(request.credentialId).success ||
      !hex.safeParse(request.runtimeBindingDigest).success ||
      request.issuedAt > now() + 1000 ||
      request.issuedAt < now() - 15000
    )
      throw Error();
  } catch {
    throw fail("Exact current result authority required.");
  }
  const [connection] =
    await sql`SELECT owner FROM workflow_devices WHERE id=${v.connectionId}::uuid`;
  if (!connection) throw fail("Workflow result connection unavailable.");
  await refreshAuthority(connection.owner);
  const [lease] = await sql.query(
    `WITH ${authorityCte}
 SELECT j.state, LEAST(a.expires_at,d.expires_at,to_timestamp($13/1000.0),
 CASE WHEN j.state='running' THEN j.lease_until ELSE to_timestamp($13/1000.0) END) AS deadline
 FROM workflow_device_jobs j JOIN workflow_runs r ON r.id=j.run_id
 JOIN workflow_definitions w ON w.id=r.workflow_id JOIN workflow_devices d ON d.id=j.connection_id CROSS JOIN authority a
 WHERE r.actor=$1 AND r.workflow_id=$3 AND d.owner=$1 AND d.workflow_id=$3 AND d.id=$4::uuid AND d.principal=$5 AND d.revoked_at IS NULL
 AND j.run_id=$6::uuid AND j.lease_id=$7::uuid AND j.connection_id=$4::uuid
 AND r.document->>'crmAssignmentId'=$8 AND r.document->>'crmAssignmentDigest'=$9
 AND w.revision=$10 AND (r.document->>'definitionRevision')::int=$10 AND w.status='active' AND w.document->>'adapter'='local-ai' AND j.step_index=0 AND jsonb_array_length(r.document->'steps')=1
 AND d.tenant=$11 AND d.workspace=$12
 AND ((j.state='running' AND r.document->>'status'='running' AND j.lease_until>clock_timestamp())
 OR ($14::boolean AND j.state='completed' AND r.document->>'status'='completed'
 AND j.evidence_hash=$15 AND r.document->'crmCompletionReceipt'->>'crmOperationId'=$16
 AND r.document->'crmCompletionReceipt'->>'resultDigest'=$15
 AND ($17::text IS NULL OR r.document->'crmCompletionReceipt'->>'operationId'=$17)))
 AND a.expires_at>clock_timestamp() AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())
 AND to_timestamp($13/1000.0)>clock_timestamp()`,
    [
      connection.owner,
      "workflow.execute",
      v.assignment.workflowId,
      v.connectionId,
      v.assignment.principal,
      v.runId,
      v.leaseId,
      v.assignment.assignmentId,
      hash(v.assignment),
      v.assignment.workflowRevision,
      request.tenant,
      request.workspace,
      decision.expiresAt,
      v.operation !== "write",
      v.resultDigest,
      v.crmOperationId,
      v.operationId ?? null,
    ],
  );
  const issuedAt = now(),
    expiresAt = Math.min(
      issuedAt + 5000,
      new Date(lease?.deadline ?? 0).getTime(),
      decision.expiresAt,
    );
  if (!lease || expiresAt <= issuedAt)
    throw fail(
      "Workflow lease, source grant, revision or authority changed.",
      409,
    );
  const proof = crmResultLeaseProof.parse({
    version: 1,
    issuer: "https://workflow.bittrees.org",
    audience: "https://crm.bittrees.org",
    kind: "crm-result-lease",
    state: lease.state,
    assignmentDigest: hash(v.assignment),
    connectionId: v.connectionId,
    runId: v.runId,
    leaseId: v.leaseId,
    crmOperationId: v.crmOperationId,
    operation: v.operation,
    authorityOperationId: request.operationId,
    resultDigest: v.resultDigest,
    principal: request.principal,
    credentialId: request.credentialId,
    runtimeLeaseId: request.leaseId,
    runtimeBindingDigest: request.runtimeBindingDigest,
    tenant: request.tenant,
    workspace: request.workspace,
    authorityRequestId: request.requestId,
    issuedAt,
    expiresAt,
  });
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== "ed25519")
    throw fail("Workflow source signer unavailable.");
  return {
    proof,
    signature: sign(
      null,
      Buffer.from(crmResultLeaseMessage(proof)),
      key,
    ).toString("base64"),
  };
}
