import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { hash } from '../../tests/fixtures/dao-pilot-agents.mjs';

const head = '624e5394b594f3f0d28ff315f41ecfbaaf620078';

export async function openRolesReadiness(root) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  const load = path => import(pathToFileURL(resolve(root, path)));
  const [{ inspectOwnerPilotReadiness, pilotScopeDigest }, { parsePolicy, policyDigest }, { MCP_AUDIENCE }] =
    await Promise.all([load('lib/agent-pilot-readiness.mjs'), load('lib/authority.mjs'), load('shared/mcp-authority.mjs')]);
  const pg = new PGlite();
  const profile = randomUUID();
  const identity = 'synthetic-owner@example.org';
  let session, reviewed, bindingDigest;
  let selects = 0;
  const sql = {
    query: (text, args) => ({ text, args }),
    async transaction(batch, options) {
      assert.deepEqual(options, { readOnly: true });
      assert.equal(batch.length, 1);
      const [{ text, args }] = batch;
      assert.match(text, /^SELECT\b/);
      assert.doesNotMatch(text, /\b(UPDATE|DELETE|INSERT|public_key)\b/i);
      selects++;
      return pg.transaction(async tx => {
        await tx.exec('SET TRANSACTION READ ONLY');
        return [(await tx.query(text, args)).rows];
      });
    },
  };
  return {
    get selects() { return selects; },
    close: () => pg.close(),
    async configurePolicy({ policy, owner, now, second, secondReview }) {
      await pg.exec(await readFile(resolve(root, 'schema.sql'), 'utf8'));
      const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
      secondReview.credentialId = createHash('sha256').update(publicKey).digest('hex');
      const { principal, tenant, workspace, leaseId } = secondReview;
      const sourceWorkspace = second.scope.workspaceId;
      const runtime = {
        version: 1, ownerProfileId: profile, ownerWallet: owner, authorityId: randomUUID(), deviceId: randomUUID(),
        principal, credentialId: secondReview.credentialId, sourceWorkspace, tenant, workspace,
      };
      secondReview.runtimeBindingDigest = hash(runtime);
      const expiresAt = second.scope.expiresAt;
      const issuedAt = new Date(Date.parse(now) - 1000).toISOString();
      const document = parsePolicy({
        ...policy, version: 1, audience: 'https://roles.bittrees.org', chainId: 1, revision: 1,
        previousDigest: null, nonce: 'a'.repeat(64), issuedAt,
        scopes: [...policy.scopes.map(scope => ({ ...scope, domain: 'bittrees.eth' })),
          { id: 'mcp', domain: 'bittrees.eth', mode: 'roles-authoritative' }],
        grants: policy.grants.map(grant => ({ ...grant, id: grant.role })),
        mcpLeases: [{
          id: leaseId, principal, credentialId: runtime.credentialId, ownerProfileId: profile,
          runtimeBindingDigest: secondReview.runtimeBindingDigest, activateBefore: expiresAt, durationSeconds: 120,
          permissions: [{ tenant, workspace, project: 'workflow', resource: 'workflow:' + second.scope.workflowId, action: 'workflow:claim' }],
        }],
      });
      const digest = policyDigest(document);
      await pg.query('INSERT INTO roles_profiles(id) VALUES($1)', [profile]);
      await pg.query('INSERT INTO roles_identity_links(identity,profile_id) VALUES($1,$3),($2,$3)', [identity, owner, profile]);
      await pg.query("INSERT INTO roles_principals(id,kind,owner_profile) VALUES($1,'person',$3),($2,'agent',$3)", ['person:' + profile, principal, profile]);
      await pg.query('INSERT INTO roles_principal_credentials(id,principal,public_key,audience,expires_at) VALUES($1,$2,$3,$4,$5)',
        [runtime.credentialId, principal, publicKey, MCP_AUDIENCE, expiresAt]);
      await pg.query('INSERT INTO roles_mcp_runtime_bindings(digest,principal,credential_id,owner_profile,document) VALUES($1,$2,$3,$4,$5)',
        [secondReview.runtimeBindingDigest, principal, runtime.credentialId, profile, runtime]);
      await pg.query("INSERT INTO roles_authority_policies(digest,revision,document,signature) VALUES($1,1,$2,'synthetic-only')", [digest, document]);
      await pg.query('UPDATE roles_authority_head SET digest=$1,revision=1 WHERE singleton=true', [digest]);
      await pg.query('INSERT INTO roles_mcp_lease_activations(id,policy_digest,principal,runtime_digest,activated_at,expires_at) VALUES($1,$2,$3,$4,$5,$6)',
        [leaseId, digest, principal, secondReview.runtimeBindingDigest, issuedAt, expiresAt]);
      session = { identity, authenticated_at: issuedAt, expires_at: expiresAt };
      return { policy: document, policyDigest: digest };
    },
    bind(route) {
      const { credentialId, runtimeBindingDigest, leaseId, tenant, workspace, policyDigest, connectionId } = route.pin;
      const assignment = route.intake.body.assignment;
      reviewed = {
        version: 1, ownerProfileId: profile, sourceWorkspace: workspace, connectionId, assignment,
        credentialId, runtimeBindingDigest, leaseId, tenant, workspace, policyDigest, reviewUntil: route.intake.validUntil,
        operationId: assignment.assignmentId, operation: 'workflow_crm_task', completeTask: false,
      };
      bindingDigest = pilotScopeDigest(reviewed);
    },
    async read(change = {}) {
      const checkedAt = Date.now();
      return inspectOwnerPilotReadiness({}, {
        session, trustedBinding: { ...reviewed, checkedAt, expiresAt: Math.min(checkedAt + 5000, reviewed.reviewUntil), requestId: randomUUID(), ...change },
        getDatabase: () => sql, env: { ROLES_AGENT_PILOT_READINESS_ENABLED: '1', ROLES_AGENT_PILOT_BINDING_DIGEST: bindingDigest },
      });
    },
    async revokeCredential(revoked) {
      await pg.query('UPDATE roles_principal_credentials SET revoked_at=$2 WHERE id=$1',
        [reviewed.credentialId, revoked ? new Date().toISOString() : null]);
    },
    async snapshot() {
      const state = {};
      for (const table of ['roles_profiles', 'roles_identity_links', 'roles_principals', 'roles_principal_credentials',
        'roles_delegations', 'roles_mcp_runtime_bindings', 'roles_mcp_lease_activations', 'roles_authority_head', 'roles_authority_policies',
        'roles_audit', 'roles_authority_requests']) {
        state[table] = (await pg.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;
      }
      return state;
    },
  };
}
