import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statfsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const project = resolve(root, '../../..');
const nasdev = '/Users/jhineline/.local/bin/nasdev';
const fixtureHash = 'b64333bf38d4fcdfa458f205b509077b23a39973145fad0900f88eaf44805f72';
const pem = key => key.export({ format: 'pem', type: key.type === 'private' ? 'pkcs8' : 'spki' });
const sha = value => createHash('sha256').update(value).digest('hex');
const packet = value => Buffer.from(JSON.stringify(value)).toString('base64url');

// CRM's standalone fixture does not export its setup and seeding helpers.
// Load the pinned prelude in memory, replacing only the fixed plan and the
// synthetic identity inputs. Keep its PG lifecycle and source handlers intact.
function crmFixture(file, plan) {
  const source = readFileSync(file, 'utf8');
  assert.equal(sha(source), fixtureHash, 'Review any change to the CRM fixture before composing it');
  const end = source.indexOf('async function snapshot()');
  const prelude = source.slice(0, end)
    .replace('import { before, after, test } from "node:test";', '')
    .replace(/const plan = JSON.parse\([\s\S]*?(?=const previousEnv)/, '')
    .replace('async function fixture(completeTask = false)', 'async function fixture(reviewed: any, completeTask = false)')
    .replace('workspace = randomUUID(),\n    project = randomUUID(),\n    task = randomUUID(),', 'workspace = reviewed.pin.workspace,\n    project = reviewed.assignment.projectId,\n    task = reviewed.assignment.taskId,')
    .replace(/const assignment = \{[\s\S]*?\n  \};/, 'const assignment = reviewed.assignment;')
    .replace('connectionId: randomUUID(),', 'connectionId: reviewed.pin.connectionId,')
    .replace('credentialId: "c".repeat(64),', 'credentialId: reviewed.pin.credentialId,')
    .replace('runtimeLeaseId: randomUUID(),', 'runtimeLeaseId: reviewed.pin.leaseId,')
    .replace('runtimeBindingDigest: "d".repeat(64),', 'runtimeBindingDigest: reviewed.pin.runtimeBindingDigest,')
    .replaceAll('tenant: "t",', 'tenant: reviewed.pin.tenant,')
    .replaceAll('workspace: "w",', 'workspace: reviewed.pin.workspace,');
  const require = createRequire(file);
  const ts = require('typescript');
  const { outputText } = ts.transpileModule(prelude + `
    const composed = { fixture, pool, reviewTaskConsents, changeTaskConsent, roles, workflow, crm, async restart() {
      await embedded.end();
      pg("pg_ctl", ["-D", plan.data, "-w", "-t", "15", "-m", "fast", "restart"]);
      connect();
    } };
  `, {
    fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  });
  let start, stop;
  const load = new Function('require', 'exports', 'plan', 'before', 'after', outputText + '\nreturn composed;');
  const harness = load(require, {}, plan, fn => { start = fn; }, fn => { stop = fn; });
  return { ...harness, start, stop };
}

export async function openDisposableCrm(crmRoot) {
  const space = statfsSync(root);
  assert.ok(space.bavail * space.bsize > 20 * 2 ** 30 + 256 * 2 ** 20, 'Storage reserve plus 256 MiB required');
  const directory = mkdtempSync(resolve(root, 'dao-crm-fixture-'));
  const data = resolve(directory, 'pg');
  let socket;
  let harness;
  const close = async () => {
    await harness?.stop();
    assert.ok(!existsSync(resolve(data, 'postmaster.pid')), 'Disposable PostgreSQL must stop before cleanup');
    rmSync(directory, { recursive: true, force: true });
    if (socket) rmSync(socket, { recursive: true, force: true });
    assert.equal(existsSync(directory), false);
    if (socket) assert.equal(existsSync(socket), false);
  };
  try {
    execFileSync(nasdev, ['register-artifact', '--repo', root, '--path', directory], { stdio: 'pipe' });
    // macOS Unix sockets require a short path. All database payload stays in
    // the registered project directory.
    socket = mkdtempSync('/private/tmp/bt-crm-sock-');
    harness = crmFixture(resolve(crmRoot, 'tests/crm-predecessor-postgres.test.ts'), { socket, data, port: 58442 });
    await harness.start();
    const [{ version, tcp }] = (await harness.pool().query(
      "SELECT current_setting('server_version') AS version,current_setting('listen_addresses') AS tcp",
    )).rows;
    assert.equal(tcp, '');
    return { ...harness, directory, version, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function protectedCrmPredecessor(harness, a, pinKey, tuple, result, assertPending) {
  const assignment = a.intake.body.assignment;
  const fixture = await harness.fixture({ assignment, pin: a.pin });
  fixture.env.CRM_LEADS_ENABLED = 'true';
  await harness.pool().query("UPDATE records SET version=$1 WHERE id=$2 AND kind='tasks'", [assignment.taskRevision, assignment.taskId]);
  const review = await harness.reviewTaskConsents(fixture.owner, fixture.dataset, fixture.env);
  assert.equal(review.requests.length, 1, 'Expected one exact synthetic task consent');
  const consent = { datasetId: fixture.dataset, reviewId: review.requests[0].reviewId };
  const changeConsent = action => harness.changeTaskConsent(fixture.owner, { ...consent, action }, fixture.env);
  await changeConsent('approve');
  await fixture.call('assignment', fixture.op('intake'));
  const { runId, leaseId, crmOperationId } = tuple;
  const original = await fixture.call('result', fixture.op('write', { runId, leaseId, crmOperationId, result }));
  const expected = { ...tuple, resultDigest: original.receipt.resultDigest };

  const [{ RolesConsumer }, { requestMessage, decisionMessage }, { lookupCrmPredecessor }] = await Promise.all([
    import(pathToFileURL(resolve(project, 'mcp/src/service/roles-consumer.mjs'))),
    import(pathToFileURL(resolve(project, 'mcp/src/service/roles-proof.mjs'))),
    import(pathToFileURL(resolve(project, 'operations/mcp-progress-read-compat-2026-12-08/predecessor-broker.mjs'))),
  ]);
  const gateway = generateKeyPairSync('ed25519');
  const actor = {
    tenant: a.pin.tenant, subject: 'synthetic', tokenHash: 'a'.repeat(64),
    projectIds: ['workflow', 'crm'], rolesAuthorityBinding: 'crm-a-fixture',
  };
  const authority = {
    id: actor.rolesAuthorityBinding, tenant: actor.tenant, subject: actor.subject, actorTokenHash: actor.tokenHash,
    workspace: a.pin.workspace, principal: a.pin.principal, credentialId: a.pin.credentialId,
    publicKey: pem(pinKey.publicKey), leaseId: a.pin.leaseId, runtimeBindingDigest: a.pin.runtimeBindingDigest,
    permissions: [{ project: 'workflow', resource: 'workflow:' + assignment.workflowId, action: 'workflow:complete' }],
  };
  const binding = { assignment, authority, connectionId: a.pin.connectionId, expected, expiresAt: a.intake.validUntil };
  const crmPublicKey = pem(harness.crm.publicKey);
  const rolesConsumer = new RolesConsumer({
    gatewayKey: pem(gateway.privateKey), decisionKey: pem(harness.roles.publicKey), bindings: [authority],
    request: async (_url, init) => {
      const { request, signature, principalSignature } = JSON.parse(init.body);
      assert.equal(request.operationId, crmOperationId);
      const message = Buffer.from(requestMessage(request));
      assert.ok(verify(null, message, gateway.publicKey, Buffer.from(signature, 'base64')));
      assert.ok(verify(null, message, pinKey.publicKey, Buffer.from(principalSignature, 'base64')));
      const checkedAt = Date.now();
      const decision = {
        version: 1, issuer: 'https://roles.bittrees.org', audience: 'https://mcp.bittrees.org',
        request, allowed: true, requiresSourceAuthorization: true, checkedAt, expiresAt: checkedAt + 5000,
      };
      return Response.json({ decision, signature: sign(null, Buffer.from(decisionMessage(decision)), harness.roles.privateKey).toString('base64') });
    },
  });
  let reads = 0, revoked = 0;
  return {
    original,
    get reads() { return reads; },
    get revoked() { return revoked; },
    changeConsent,
    async lookup(operation, mode) {
      let brokerClock = Date.now;
      const readSource = async (url, init, context) => {
        await assertPending();
        assert.equal(url, 'https://crm.bittrees.org/api/integrations/workflow-assignments');
        assert.deepEqual(init.body, { version: 1, connectionId: a.pin.connectionId, kind: 'result', operation });
        reads++;
        let current;
        try {
          current = await fixture.call('result', operation, 'running', { 'x-bittrees-roles-decision': packet(context.decisionEnvelope) });
        } catch (error) {
          if (mode === 'revoked-source' && error.status === 403) revoked++;
          throw error;
        }
        assert.deepEqual(current.receipt, original.receipt);
        assert.equal(current.noteId, original.noteId);
        if (mode === 'uncertain') throw Error('Synthetic loss of the committed CRM read reply');
        if (mode === 'expired') {
          brokerClock = () => original.envelope.proof.expiresAt;
          assert.ok(brokerClock() < context.decisionEnvelope.decision.expiresAt);
          return { ...current, envelope: original.envelope };
        }
        if (mode === 'wrong-receipt') return { ...current, receipt: { ...current.receipt, resultDigest: 'f'.repeat(64) } };
        return current;
      };
      const run = currentActor => lookupCrmPredecessor({ enabled: true, operation }, {
        actor: currentActor, binding, rolesConsumer, readSource, crmPublicKey, clock: () => brokerClock(),
        readCurrent: async () => ({ active: mode !== 'revoked-enrollment', binding, crmPublicKey }),
      });
      try { return await run(actor); }
      catch (error) {
        const request = error.deviceChallenge?.request;
        if (!request) throw error;
        return run({ ...actor, rolesProof: {
          request, signature: sign(null, Buffer.from(requestMessage(request)), pinKey.privateKey).toString('base64'),
          attestation: { request: { fixtureOnly: true }, signature: 'synthetic-only' },
        } });
      }
    },
  };
}
