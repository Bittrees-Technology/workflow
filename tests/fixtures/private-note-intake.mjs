import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { crmAssignmentProofMessage } from '../../lib/crm-assignment-lifecycle.mjs';
import { grantDevice } from '../../lib/device-worker.mjs';
export function fixtureSqlAdapter(connection) {
  const sql = (parts, ...args) => sql.query(parts.reduce((q, part, index) => q + (index ? '$' + index : '') + part, ''), args);
  sql.query = async (statement, args) => (await connection.query(statement, args)).rows;
  return sql;
}
export async function withDaoIntakeFixture(run, { validForMs, crmKeys, workflowId = 'fixture-note-review', directory, policyDigest = 'fixture-policy' } = {}) {
  const db = new PGlite(directory);
  try {
    await db.exec(`
      CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);
      CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);
      CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);
    `);
    for (const path of ['schema.sql', 'sql/partnership-contract.sql']) {
      await db.exec(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'));
    }
    const sql = fixtureSqlAdapter(db);
    const expiresAt = new Date(Date.now()+(validForMs??60000)).toISOString();
    const scope = {workflowId, connectionId:randomUUID(),
      principal:'agent:'+randomUUID(), tenant:'fixture', workspaceId:randomUUID(),
      projectId:randomUUID(), expiresAt};
    const source = {scope};
    const owner = '0x' + 'a'.repeat(40);
    const policy = {
      expiresAt: scope.expiresAt,
      scopes: [{ id: 'workflow', mode: 'roles-authoritative' }],
      roles: [{ id: 'fixture-executor', scope: 'workflow', authentication: 'wallet', actions: ['workflow.execute'] }],
      grants: [{ role: 'fixture-executor', principal: owner, resources: [scope.workflowId], expiresAt: scope.expiresAt }],
      suspensions: [],
    };
    await sql`INSERT INTO roles_authority_policies VALUES (${policyDigest}, ${policy}::jsonb)`;
    await sql`INSERT INTO roles_authority_head VALUES (true, 1, ${policyDigest})`;
    const workflow = {
      name: 'DAO pilot test', adapter: 'local-ai',
      steps: [{ title: 'Review', description: 'Read the exact synthetic CRM task.' }],
    };
    await sql`INSERT INTO workflow_definitions (id, document) VALUES (${scope.workflowId}, ${workflow}::jsonb)`;
    await grantDevice(sql, owner, {
      id: scope.connectionId, workflowId: scope.workflowId, principal: scope.principal,
      tenant: scope.tenant, workspace: scope.workspaceId, label: 'Fixture Mac',
      expiresAt: scope.expiresAt, confirmed: true,
    });

    const keys = crmKeys ?? generateKeyPairSync('ed25519');
    const token = randomBytes(32).toString('hex');
    const crmKey = keys.publicKey.export({ format: 'pem', type: 'spki' });
    const issueCrmProof = (fields, validUntil) => {
      const issuedAt = Date.now();
      const proof = {
        version: 1, issuer: 'https://crm.bittrees.org', audience: 'https://workflow.bittrees.org',
        ...fields, issuedAt, expiresAt: Math.min(issuedAt + 5000, validUntil),
      };
      const signature = sign(null, Buffer.from(crmAssignmentProofMessage(proof)), keys.privateKey).toString('base64');
      return Buffer.from(JSON.stringify({ proof, signature })).toString('base64url');
    };
    const transaction = run => db.transaction(connection => run(fixtureSqlAdapter(connection)));
    return await run({ source, sql, owner, token, crmKey, issueCrmProof, transaction });
  } finally {
    await db.close();
  }
}
