import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { canonical } from '../../lib/device-roles-proof.mjs';
import { crmAssignmentProofMessage, intakeCrmAssignment } from '../../lib/crm-assignment-lifecycle.mjs';
import { grantDevice } from '../../lib/device-worker.mjs';
import { prepareDaoPilotAssignment } from '../../staging/dao-pilot/crm-trigger.mjs';
import { makeDaoPilotTriggerFixture } from '../../staging/dao-pilot/trigger-fixture.mjs';

export async function withDaoIntakeFixture(run) {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);
      CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);
      CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);
    `);
    for (const path of ['schema.sql', 'sql/partnership-contract.sql']) {
      await db.exec(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'));
    }
    const sql = (parts, ...args) => sql.query(parts.reduce((q, part, index) => q + (index ? '$' + index : '') + part, ''), args);
    sql.query = async (statement, args) => (await db.query(statement, args)).rows;
    const now = new Date().toISOString();
    const source = makeDaoPilotTriggerFixture(now);
    const scope = source.scope;
    const owner = '0x' + 'a'.repeat(40);
    const policy = {
      expiresAt: scope.expiresAt,
      scopes: [{ id: 'workflow', mode: 'roles-authoritative' }],
      roles: [{ id: 'fixture-executor', scope: 'workflow', authentication: 'wallet', actions: ['workflow.execute'] }],
      grants: [{ role: 'fixture-executor', principal: owner, resources: [scope.workflowId], expiresAt: scope.expiresAt }],
      suspensions: [],
    };
    await sql`INSERT INTO roles_authority_policies VALUES ('fixture-policy', ${policy}::jsonb)`;
    await sql`INSERT INTO roles_authority_head VALUES (true, 1, 'fixture-policy')`;
    const workflow = { name: 'DAO pilot test', adapter: 'local-ai', steps: [{ title: 'Review' }] };
    await sql`INSERT INTO workflow_definitions (id, document) VALUES (${scope.workflowId}, ${workflow}::jsonb)`;
    await grantDevice(sql, owner, {
      id: scope.connectionId, workflowId: scope.workflowId, principal: scope.principal,
      tenant: scope.tenant, workspace: scope.workspaceId, label: 'Fixture Mac',
      expiresAt: scope.expiresAt, confirmed: true,
    });

    const keys = generateKeyPairSync('ed25519');
    const token = randomBytes(32).toString('hex');
    const crmKey = keys.publicKey.export({ format: 'pem', type: 'spki' });
    const submit = input => {
      const prepared = prepareDaoPilotAssignment(input, new Date().toISOString());
      if (prepared.disposition !== 'ready') return prepared;
      const { assignmentId, connectionId, validUntil, body } = prepared.intake;
      const issuedAt = Date.now();
      const proof = {
        version: 1, kind: 'assignment', issuer: 'https://crm.bittrees.org',
        audience: 'https://workflow.bittrees.org', connectionId,
        assignmentDigest: createHash('sha256').update(canonical(body.assignment)).digest('hex'),
        issuedAt, expiresAt: Math.min(issuedAt + 5000, validUntil),
      };
      const signature = sign(null, Buffer.from(crmAssignmentProofMessage(proof)), keys.privateKey).toString('base64');
      const headers = {
        authorization: 'Bearer ' + token,
        'x-bittrees-crm-proof': Buffer.from(JSON.stringify({ proof, signature })).toString('base64url'),
      };
      return intakeCrmAssignment(sql, assignmentId, headers, body, { token, crmKey, refreshAuthority: async () => {} });
    };
    return await run({ source, submit, sql, now });
  } finally {
    await db.close();
  }
}
