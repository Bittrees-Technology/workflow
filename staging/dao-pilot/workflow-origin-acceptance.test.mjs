import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createHandler } from '../../api/index.mjs';
import { withDaoIntakeFixture } from '../../tests/fixtures/dao-pilot-intake.mjs';

test('Workflows browser creation and approval currently do not produce a worker job', async t => {
  const origin = 'https://workflows-fixture.invalid';
  const { publicKey } = generateKeyPairSync('ed25519');
  const env = {
    APP_ORIGIN: origin, DATABASE_URL: 'synthetic-only', WORKFLOW_DEVICE_WORKER_ENABLED: '1',
    WORKFLOW_MCP_DEVICE_TOKEN: 'synthetic-token'.repeat(4),
    ROLES_MCP_DECISION_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const noNetwork = () => assert.fail('Unexpected outbound request');
  t.mock.method(globalThis, 'fetch', noNetwork);
  await withDaoIntakeFixture(async ({ sql, owner }) => {
    const [row] = await sql`SELECT document FROM roles_authority_policies WHERE digest='fixture-policy'`;
    const policy = row.document;
    policy.roles.push({ id: 'synthetic-manager', scope: 'workflow', authentication: 'wallet', actions: ['workflow.manage'] });
    policy.grants.push({ role: 'synthetic-manager', principal: owner, resources: ['registry'], expiresAt: policy.expiresAt });
    await sql`UPDATE roles_authority_policies SET document=${policy}::jsonb WHERE digest='fixture-policy'`;
    const session = randomUUID();
    const sessionHash = createHash('sha256').update(session).digest('hex');
    await sql`INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at)
      VALUES (${sessionHash},${owner},now()+interval '10 minutes',now())`;
    const handler = createHandler({
      connect: () => sql, connectAuthority: () => sql, fetcher: noNetwork, sources: noNetwork,
      readAdministration: noNetwork, reportFailure: noop => assert.fail(JSON.stringify(noop)),
    });
    const call = async (path, body) => {
      let status, data;
      const req = { url: '/api/' + path, method: 'POST', headers: { origin, cookie: '__Host-workflow=' + session }, body };
      await handler(req, {
        setHeader() {},
        status(value) { status = value; return this; },
        json(value) { data = value; },
      });
      return { status, data };
    };
    const empty = async () => {
      assert.deepEqual(await sql`SELECT id FROM workflow_runs`, []);
      assert.deepEqual(await sql`SELECT id FROM workflow_device_jobs`, []);
    };
    const created = await call('workflows/create', { workflow: {
      name: 'Fictional note review', description: 'Review one disposable note.', site: 'crm',
      kind: 'automated', roles: ['Editor'], control: 'hub', adapter: 'local-ai',
      steps: [{ title: 'Summarize', role: 'Editor', description: 'Return the fictional note.', mode: 'automated' }],
    } });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const workflowId = created.data.id;
    const connection = {
      id: randomUUID(), workflowId, principal: 'agent:' + randomUUID(), tenant: 'fixture-only',
      workspace: randomUUID(), label: 'Synthetic device', expiresAt: policy.expiresAt, confirmed: true,
    };
    assert.equal((await call('devices/grant', { ...connection, confirmed: false })).status, 400);
    await empty();
    assert.equal((await call('devices/grant', connection)).status, 200);
    await empty();
    assert.equal((await call('devices/grant', connection)).status, 403);
    await empty();
    assert.equal((await call('workflows/status', { workflowId, revision: 1, status: 'paused' })).status, 200);
    assert.equal((await call('workflows/status', { workflowId, revision: 2, status: 'active' })).status, 200);
    await empty();
    assert.equal((await call('devices/revoke', { id: connection.id, confirmed: true })).status, 200);
    await empty();
    const events = await sql`SELECT action FROM workflow_events WHERE workflow_id=${workflowId} ORDER BY created_at,id`;
    assert.deepEqual(events.map(event => event.action), ['workflow.created', 'workflow.paused', 'workflow.active']);
    t.diagnostic(JSON.stringify({ fixtureWorkflowId: workflowId, approvalConnectionId: connection.id, events, jobs: 0, runs: 0 }));
  });
});
