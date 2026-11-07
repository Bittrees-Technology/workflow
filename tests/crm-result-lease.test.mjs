import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { grantDevice, startDeviceRun } from "../lib/device-worker.mjs";
import { canonical, decisionMessage } from "../lib/device-roles-proof.mjs";
import {
  issueCrmResultLease,
  verifyCrmResultLease,
  crmResultAuthorityParameters,
} from "../lib/crm-result-lease-proof.mjs";
import { createHandler } from "../api/index.mjs";
const hash = (value) =>
  createHash("sha256").update(canonical(value)).digest("hex");
const pem = (key) =>
  key.export({
    format: "pem",
    type: key.type === "private" ? "pkcs8" : "spki",
  });
test("result lease route stays disabled without opening storage", async () => {
  const old = process.env.WORKFLOW_CRM_RESULT_LEASE_ENABLED;
  delete process.env.WORKFLOW_CRM_RESULT_LEASE_ENABLED;
  try {
    let opened = false,
      status;
    await createHandler({
      connect: () => {
        opened = true;
        throw Error();
      },
    })(
      {
        url: "/api/task-runs/" + randomUUID() + "/crm-result-lease",
        method: "POST",
        headers: {},
      },
      {
        setHeader() {},
        status(value) {
          status = value;
          return this;
        },
        json() {},
      },
    );
    assert.equal(status, 503);
    assert.equal(opened, false);
  } finally {
    if (old !== undefined) process.env.WORKFLOW_CRM_RESULT_LEASE_ENABLED = old;
  }
});
test("current signed lease binds source writes and reconciliation without mutating work", async (t) => {
  const db = new PGlite();
  try {
    await db.exec(
      "CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);",
    );
    await db.exec(
      readFileSync(new URL("../schema.sql", import.meta.url), "utf8"),
    );
    await db.exec(
      readFileSync(
        new URL("../sql/partnership-contract.sql", import.meta.url),
        "utf8",
      ),
    );
    const sql = (ss, ...args) =>
      db
        .query(
          ss.reduce((s, x, i) => s + (i ? "$" + i : "") + x, ""),
          args,
        )
        .then((r) => r.rows);
    sql.query = (q, args) => db.query(q, args).then((r) => r.rows);
    const roles = generateKeyPairSync("ed25519"),
      workflow = generateKeyPairSync("ed25519"),
      owner = "0x" + "a".repeat(40),
      principal = "agent:" + randomUUID(),
      connectionId = randomUUID(),
      token = "x".repeat(64);
    const policy = {
      expiresAt: new Date(Date.now() + 600000).toISOString(),
      scopes: [{ id: "workflow", mode: "roles-authoritative" }],
      roles: [
        {
          id: "admin",
          scope: "workflow",
          authentication: "wallet",
          actions: ["workflow.manage"],
        },
      ],
      grants: [
        {
          role: "admin",
          principal: owner,
          resources: ["registry"],
          expiresAt: new Date(Date.now() + 500000).toISOString(),
        },
      ],
      suspensions: [],
    };
    await db.query("INSERT INTO roles_authority_policies VALUES($1,$2)", [
      "policy",
      policy,
    ]);
    await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'policy')");
    const w = {
      id: "crm-proof-test",
      revision: 1,
      name: "One approved step",
      adapter: "local-ai",
      steps: [
        { title: "Draft", description: "Reviewed task", mode: "automated" },
      ],
    };
    await sql`INSERT INTO workflow_definitions(id,document) VALUES(${w.id},${JSON.stringify(w)}::jsonb)`;
    await grantDevice(sql, owner, {
      id: connectionId,
      principal,
      tenant: "t",
      workspace: "w",
      workflowId: w.id,
      label: "Synthetic Mac",
      expiresAt: null,
      confirmed: true,
    });
    const run = await startDeviceRun(sql, owner, w, {
        operationId: randomUUID(),
        connectionId,
      }),
      leaseId = randomUUID();
    const assignment = {
      assignmentId: randomUUID(),
      taskId: randomUUID(),
      taskRevision: 1,
      projectId: randomUUID(),
      workflowId: w.id,
      workflowRevision: 1,
      principal,
    };
    await sql`UPDATE workflow_runs SET document=document||${JSON.stringify({ crmAssignmentId: assignment.assignmentId, crmAssignmentDigest: hash(assignment) })}::jsonb WHERE id=${run.id}::uuid`;
    await sql`UPDATE workflow_device_jobs SET state='running',lease_id=${leaseId}::uuid,lease_until=now()+interval '2 minutes',attempts=1 WHERE run_id=${run.id}::uuid`;
    const raw = {
      assignment,
      connectionId,
      runId: run.id,
      leaseId,
      crmOperationId: randomUUID(),
      operation: "write",
      resultDigest: "b".repeat(64),
    };
    const options = {
      token,
      decisionKey: pem(roles.publicKey),
      privateKey: pem(workflow.privateKey),
      refreshAuthority: async () => {},
    };
    function headers(input = raw, overrides = {}) {
      const request = {
        version: 1,
        source: "mcp.bittrees.org",
        audience: "https://roles.bittrees.org/api/authority/mcp-decision",
        requestId: randomUUID(),
        operationId: input.operationId ?? input.crmOperationId,
        principal,
        credentialId: "c".repeat(64),
        delegationId: null,
        leaseId: randomUUID(),
        runtimeBindingDigest: "d".repeat(64),
        tenant: "t",
        workspace: "w",
        project: "workflow",
        resource: "workflow:" + w.id,
        action: "workflow:complete",
        stage: "execute",
        parametersDigest: hash(crmResultAuthorityParameters(input)),
        issuedAt: Date.now(),
        ...overrides,
      };
      for (const key of Object.keys(request))
        if (request[key] === undefined) delete request[key];
      const decision = {
        version: 1,
        issuer: "https://roles.bittrees.org",
        audience: "https://mcp.bittrees.org",
        request,
        allowed: true,
        requiresSourceAuthorization: true,
        checkedAt: Date.now(),
        expiresAt: Date.now() + 5000,
      };
      return {
        authorization: "Bearer " + token,
        "x-bittrees-roles-decision": Buffer.from(
          JSON.stringify({
            decision,
            signature: sign(
              null,
              Buffer.from(decisionMessage(decision)),
              roles.privateKey,
            ).toString("base64"),
          }),
        ).toString("base64url"),
      };
    }
    const issue = (v = raw, h = headers(v), extra = {}) =>
      issueCrmResultLease(sql, run.id, h, v, { ...options, ...extra });
    const before = (
      await sql`SELECT * FROM workflow_device_jobs WHERE run_id=${run.id}::uuid`
    )[0];
    let accepted;
    await t.test(
      "positive proof is exact and issuing it leaves lease/attempts/evidence unchanged",
      async () => {
        accepted = await issue();
        const {
          version,
          issuer,
          audience,
          kind,
          issuedAt,
          expiresAt,
          ...scope
        } = accepted.proof;
        assert.ok(expiresAt - issuedAt <= 5000);
        assert.equal(
          verifyCrmResultLease(accepted, scope, pem(workflow.publicKey)).runId,
          run.id,
        );
        assert.deepEqual(
          (
            await sql`SELECT * FROM workflow_device_jobs WHERE run_id=${run.id}::uuid`
          )[0],
          before,
        );
        assert.throws(() =>
          verifyCrmResultLease(accepted, {}, pem(workflow.publicKey)),
        );
        assert.throws(() =>
          verifyCrmResultLease(
            {
              ...accepted,
              proof: { ...accepted.proof, resultDigest: "f".repeat(64) },
            },
            scope,
            pem(workflow.publicKey),
          ),
        );
        assert.throws(() =>
          verifyCrmResultLease(
            accepted,
            { ...scope, crmOperationId: randomUUID() },
            pem(workflow.publicKey),
          ),
        );
      },
    );
    await t.test(
      "forged, wrong-purpose, replaced worker and mismatched result proofs deny",
      async () => {
        for (const change of [
          { principal: "agent:" + randomUUID() },
          { action: "workflow:claim" },
          { resource: "workflow:other" },
          { parametersDigest: "0".repeat(64) },
          { tenant: "other" },
          { workspace: "other" },
          { delegationId: randomUUID() },
          { leaseId: undefined },
        ])
          await assert.rejects(issue(raw, headers(raw, change)));
        const h = headers();
        h["x-bittrees-roles-decision"] = Buffer.from(
          JSON.stringify({ decision: {}, signature: "forged" }),
        ).toString("base64url");
        await assert.rejects(issue(raw, h));
        await assert.rejects(issue({ ...raw, leaseId: randomUUID() }));
        await assert.rejects(
          issue({ ...raw, assignment: { ...assignment, taskRevision: 2 } }),
        );
        await assert.rejects(issue(raw, { ...headers(), origin: "" }));
      },
    );
    await t.test(
      "expiry during authority refresh cannot release a signed proof",
      async () => {
        let clock = Date.now();
        const h = headers();
        await assert.rejects(
          issue(raw, h, {
            now: () => clock,
            refreshAuthority: async () => {
              clock += 10000;
            },
          }),
        );
      },
    );
    await t.test(
      "device and owner authority revocation deny the next source authorization",
      async () => {
        await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${connectionId}::uuid`;
        await assert.rejects(issue());
        await sql`UPDATE workflow_devices SET revoked_at=NULL WHERE id=${connectionId}::uuid`;
        await db.query(
          "UPDATE roles_authority_policies SET document=$1 WHERE digest=$2",
          [{ ...policy, grants: [] }, "policy"],
        );
        await assert.rejects(issue());
        await db.query(
          "UPDATE roles_authority_policies SET document=$1 WHERE digest=$2",
          [policy, "policy"],
        );
      },
    );
    await t.test(
      "changed workflow revision and expired step lease deny source writes",
      async () => {
        await sql`UPDATE workflow_definitions SET revision=2 WHERE id=${w.id}`;
        await assert.rejects(issue());
        await sql`UPDATE workflow_definitions SET revision=1 WHERE id=${w.id}`;
        await sql`UPDATE workflow_device_jobs SET lease_until=now()-interval '1 second' WHERE run_id=${run.id}::uuid`;
        await assert.rejects(issue());
        await sql`UPDATE workflow_device_jobs SET lease_until=${before.lease_until}::timestamptz WHERE run_id=${run.id}::uuid`;
      },
    );
    await t.test(
      "completed receipt is readable under fresh authority but cannot authorize another write",
      async () => {
        const centralOperation = randomUUID();
        await sql`UPDATE workflow_device_jobs SET state='completed',evidence_hash=${raw.resultDigest},lease_until=now()-interval '1 second' WHERE run_id=${run.id}::uuid`;
        await sql`UPDATE workflow_runs SET document=document||${JSON.stringify({ status: "completed", crmCompletionReceipt: { operationId: centralOperation, crmOperationId: raw.crmOperationId, resultDigest: raw.resultDigest } })}::jsonb WHERE id=${run.id}::uuid`;
        await assert.rejects(issue());
        assert.equal(
          (await issue({ ...raw, operation: "receipt" })).proof.crmOperationId,
          raw.crmOperationId,
        );
        const read = {
          ...raw,
          operation: "completion",
          operationId: centralOperation,
        };
        assert.equal((await issue(read)).proof.operation, "completion");
        await assert.rejects(issue({ ...read, operationId: randomUUID() }));
        await assert.rejects(issue({ ...read, resultDigest: "e".repeat(64) }));
      },
    );
  } finally {
    await db.close();
  }
});
