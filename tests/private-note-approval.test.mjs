import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPrivateNoteApproval } from '../lib/private-note-approval.mjs';
import { createHandler, createPrivateNoteHost, createPrivateNotePilotDeployment } from '../api/index.mjs';
import { crmAssignmentProofMessage } from '../lib/crm-assignment-lifecycle.mjs';
import { canonical, DECISION_ENDPOINT, decisionMessage } from '../lib/device-roles-proof.mjs';
import { withDaoIntakeFixture } from './fixtures/private-note-intake.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');

test('explicit Workflows run approval queues one note job under current independent consent', { timeout: 125_000 }, async t => {
  let keys = generateKeyPairSync('ed25519');
  // Use the fixture's single CRM signer for both issuer and Workflow verification.
  const crmKeys = generateKeyPairSync('ed25519');
  const policyDigest = 'a'.repeat(64);
  const crmOwnerId = randomUUID();
  const origin = 'https://workflows-fixture.invalid';
  const noNetwork = () => assert.fail('Unexpected outbound request');
  t.mock.method(globalThis, 'fetch', noNetwork);
  await withDaoIntakeFixture(async ({ sql, owner, source, token, crmKey, issueCrmProof }) => {
    const env = {
      APP_ORIGIN: origin, DATABASE_URL: 'synthetic-only', WORKFLOW_DEVICE_WORKER_ENABLED: '1',
      WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED: '1', WORKFLOW_CRM_ASSIGNMENT_LIFECYCLE_ENABLED: '1',
      WORKFLOW_CRM_NOTE_REVIEW_ENABLED: '0', WORKFLOW_CRM_NOTE_READBACK_ENABLED: '0', WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED: '0', WORKFLOW_MCP_DEVICE_TOKEN: token,
      WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY: crmKey, ROLES_MCP_DECISION_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }),
    };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const { workflowId, connectionId, tenant, workspaceId: workspace, principal, projectId } = source.scope;
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const taskId = randomUUID();
    const credentialId = 'c'.repeat(64);
    const runtimeBindingDigest = 'd'.repeat(64);
    const leaseId = randomUUID();
    const assignment = { assignmentId, taskId, taskRevision: 2, projectId, workflowId, workflowRevision: 1, principal };
    const runDocument = {
      name: 'Fictional note review', kind: 'automated', status: 'paused', definitionRevision: 1,
      crmNoteReview: true, steps: [{ mode: 'automated', status: 'pending', title: 'Review', description: 'Read one fixture task' }],
    };
    await sql`UPDATE workflow_definitions SET document=document||'{"site":"crm","control":"hub","kind":"automated"}'::jsonb WHERE id=${workflowId}`;
    await sql`INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
      VALUES (${runId},${workflowId},${owner},${assignmentId},${runDocument}::jsonb)`;
    await sql.query(readFileSync(new URL('../migrations/004-crm-note-review.sql', import.meta.url), 'utf8'), []);
    await sql.query(readFileSync(new URL('../migrations/005-crm-note-readback.sql', import.meta.url), 'utf8'), []);
    const addReview = () => sql`INSERT INTO workflow_crm_note_reviews
      (run_id,run_revision,workflow_id,workflow_revision,task_id,task_revision,project_id,connection_id,
       principal,tenant,workspace,credential_id,runtime_digest,runtime_lease_id,crm_owner_id,expires_at)
      VALUES (${runId},1,${workflowId},1,${taskId},2,${projectId},${connectionId},
       ${principal},${tenant},${workspace},${credentialId},${runtimeBindingDigest},${leaseId},${crmOwnerId},now()+interval '10 minutes')`;
    const [policyRecord] = await sql`SELECT document FROM roles_authority_policies WHERE digest=${policyDigest}`;
    const policy = policyRecord.document;
    policy.roles[0].actions.push('workflow.history.read');
    await sql`UPDATE roles_authority_policies SET document=${policy}::jsonb WHERE digest=${policyDigest}`;
    const session = randomUUID();
    const sessionHash = createHash('sha256').update(session).digest('hex');
    await sql`INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES
      (${sessionHash},${owner},now()+interval '10 minutes',now())`;
    const decide = (action, operationId, parameters, change = {}) => {
      const now = Date.now();
      const request = {
        version: 1, source: 'mcp.bittrees.org', audience: DECISION_ENDPOINT, requestId: randomUUID(),
        operationId, principal, credentialId, leaseId, runtimeBindingDigest, delegationId: null,
        tenant, workspace, project: 'workflow', resource: 'workflow:' + workflowId, action,
        stage: 'execute', parametersDigest: hash(parameters), issuedAt: now,
      };
      const decision = {
        version: 1, issuer: 'https://roles.bittrees.org', audience: 'https://mcp.bittrees.org', request,
        allowed: true, requiresSourceAuthorization: true, checkedAt: now, expiresAt: now + 5000,
        policyVersion: 1, policyDigest, leaseId, ...change,
      };
      return { decision, signature: sign(null, Buffer.from(decisionMessage(decision)), keys.privateKey).toString('base64') };
    };
    const claimParams = operationId => ({
      tool: 'workflow_claim', arguments: { connectionId, workflowId, assignmentDigest: hash(assignment), operationId },
    });
    const noJob = async () => assert.deepEqual(await sql`SELECT id FROM workflow_device_jobs`, []);
    let mode;
    let reads = 0;
    let crmProofSigner = issueCrmProof;
    let crmConsentRead = async () => true;
    const readCrmNoteApproval = async binding => {
      reads++;
      assert.deepEqual(binding.assignment, assignment);
      assert.equal(binding.originalRunId, runId);
      assert.equal(binding.destination, 'crm-task-note-only');
      if (mode === 'unknown') throw Error('Fixture source read timed out');
      if (mode === 'revoked-crm' || !await crmConsentRead()) return null;
      const decision = decide('workflow:claim', assignmentId, claimParams(assignmentId),
        mode === 'revoked-agent' ? { allowed: false } : {});
      const crmProof = crmProofSigner({
        kind: 'workflow-note-consent', originalRunId: runId, tenant, workspace, connectionId,
        assignmentDigest: hash(mode === 'changed-task' ? { ...assignment, taskRevision: 3 } : assignment),
        destination: mode === 'other-destination' ? 'crm-task-status' : 'crm-task-note-only',
      }, Date.now() + (mode === 'expired' ? -10 : 8000));
      if (mode === 'race-device') await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${connectionId}`;
      return { crmProof, decision };
    };
    const privatePin = { review: { owner, originalRunId: runId, originalRunRevision: 1,
      connectionId, tenant, workspace, credentialId, runtimeBindingDigest, leaseId,
      policyDigest, assignment, destination:'crm-task-note-only' },
      expiresAt: Date.now() + 120000 };
    let privateMode = 'live', rolePort = 0, crmPort = 0, composedApproval, shortDeadline;
    const privatePorts = {
      current: () => privateMode === 'unbound' ? null : privateMode === 'wrong-task'
        ? {...privatePin, review:{...privatePin.review, assignment:{...assignment, taskRevision:3}}}
        : privateMode === 'other-owner' ? {...privatePin,review:{...privatePin.review,owner:'0x'+'b'.repeat(40)}}
        : privateMode === 'expired-pin' ? {...privatePin, expiresAt: Date.now()-1}
        : privateMode === 'extended-proof' ? {...privatePin, expiresAt: shortDeadline} : privatePin,
      async decideClaim(request) {
        rolePort++;
        assert.deepEqual(request,{review:privatePin.review,operationId:assignmentId,
          action:'workflow:claim',parameters:claimParams(assignmentId)});
        return decide('workflow:claim', assignmentId,
          privateMode === 'wrong-purpose' ? {...request.parameters,tool:'workflow_crm_task'} : request.parameters,
          privateMode === 'short-decision' ? {expiresAt:Date.now()+200} : {});
      },
      async readPausedConsent(body, decision) {
        crmPort++;
        assert.deepEqual(body,{version:1,connectionId,assignment,originalRunId:runId,
          originalRunRevision:1,destination:'crm-task-note-only'});
        assert.equal(decision.decision.request.operationId,assignmentId);
        if(privateMode === 'revoked-in-flight') privateMode = 'unbound';
        if(privateMode === 'disabled-in-flight') process.env.WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED = '0';
        const raw = crmProofSigner({kind:'workflow-note-consent',originalRunId:runId,tenant,workspace,connectionId,
          assignmentDigest:hash(assignment),destination:'crm-task-note-only'},decision.decision.expiresAt);
        const result=JSON.parse(Buffer.from(raw,'base64url'));
        if(privateMode === 'tampered-proof') result.proof.tenant = 'other';
        return result;
      },
    };
    assert.equal(createPrivateNoteApproval(privatePorts),null);
    // Even an accidentally enabled environment flag cannot mount the private
    // readback on the production factory without explicit host assembly.
    process.env.WORKFLOW_CRM_NOTE_READBACK_ENABLED = '1';
    let disabledStatus;
    await createHandler({connect:noNetwork,connectAuthority:noNetwork,fetcher:noNetwork})({
      url:'/api/task-runs/'+runId+'/note-review/paused',method:'POST',headers:{},
    },{setHeader(){},status(value){disabledStatus=value;return this;},json(){}});
    assert.equal(disabledStatus,404);
    delete process.env.WORKFLOW_CRM_NOTE_READBACK_ENABLED;

    const simulateApproval = () => createHandler({
      connect: () => sql, connectAuthority: () => sql, fetcher: noNetwork,
      readAdministration: noNetwork, readCrmNoteApproval: composedApproval ?? readCrmNoteApproval, reportFailure: reason => t.diagnostic(JSON.stringify(reason)),
    });
    let handler = simulateApproval();
    const call = async (path, body, { method = 'POST', headers = null } = {}) => {
      let status, data;
      await handler({ url: '/api/' + path, method, headers: headers || { origin, cookie: '__Host-workflow=' + session }, body }, {
        setHeader() {}, status(value) { status = value; return this; }, json(value) { data = value; },
      });
      return { status, data };
    };
    const review = { action: 'approve-crm-note', confirmed: true, workflowId, runId, revision: 1 };
    const approve = (change = {}) => call('runs/update', { ...review, ...change });
    assert.equal((await approve()).status, 503);
    process.env.WORKFLOW_CRM_NOTE_REVIEW_ENABLED = '1';
    assert.equal((await approve()).status, 409);
    await addReview();
    const competingRun = randomUUID();
    await sql`INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
      VALUES (${competingRun},${workflowId},${owner},${randomUUID()},${runDocument}::jsonb)`;
    await assert.rejects(sql`INSERT INTO workflow_crm_note_reviews
      (run_id,run_revision,workflow_id,workflow_revision,task_id,task_revision,project_id,connection_id,
       principal,tenant,workspace,credential_id,runtime_digest,runtime_lease_id,expires_at)
      SELECT ${competingRun}::uuid,run_revision,workflow_id,workflow_revision,task_id,task_revision,project_id,connection_id,
       principal,tenant,workspace,credential_id,runtime_digest,runtime_lease_id,expires_at
      FROM workflow_crm_note_reviews WHERE run_id=${runId}`, { code: '23505' });
    assert.equal((await approve({ runId: competingRun })).status, 409);
    await sql`DELETE FROM workflow_runs WHERE id=${competingRun}`;
    const projected = await call('runs', null, { method: 'GET' });
    assert.equal(projected.data.runs[0].noteReview.task_id, taskId);
    for (const body of [{ revision: 2 }, { runId: randomUUID() }, { confirmed: false }, { taskId }, { connectionId }]) {
      assert.ok([400, 409].includes((await approve(body)).status), JSON.stringify(body));
    }
    assert.equal(reads, 0);
    for (mode of ['expired', 'changed-task', 'other-destination', 'revoked-agent', 'revoked-crm', 'unknown', 'race-device']) {
      const held = await approve();
      assert.equal(held.status, { expired: 403, 'changed-task': 409, 'other-destination': 403,
        'revoked-agent': 403, 'revoked-crm': 403, unknown: 503, 'race-device': 409 }[mode], JSON.stringify({ mode, held }));
      await noJob();
    }
    await sql`UPDATE workflow_devices SET revoked_at=NULL WHERE id=${connectionId}`;
    await sql`UPDATE workflow_crm_note_reviews SET revoked_at=now() WHERE run_id=${runId}`;
    assert.equal((await approve()).status, 409);
    await sql`UPDATE workflow_crm_note_reviews SET revoked_at=NULL WHERE run_id=${runId}`;
    // A CRM assignment proof by itself may not bypass this reserved review run.
    const headers = { authorization: 'Bearer ' + token, 'x-bittrees-crm-proof': issueCrmProof({
      kind: 'assignment', connectionId, assignmentDigest: hash(assignment),
    }, Date.now() + 5000) };
    const intakePath = 'task-assignments/' + assignmentId + '/intake';
    assert.equal((await call(intakePath, { assignment }, { headers })).status, 409);
    await noJob();
    process.env.WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED = '1';
    assert.equal(createPrivateNoteApproval({...privatePorts,readPausedConsent:undefined}),null);
    composedApproval = createPrivateNoteApproval(privatePorts);
    assert.equal(typeof composedApproval,'function');
    handler = simulateApproval();
    for (privateMode of ['unbound','wrong-task','expired-pin','wrong-purpose','revoked-in-flight','disabled-in-flight','extended-proof','tampered-proof']) {
      const expected = privateMode;
      shortDeadline = Date.now()+3000;
      assert.equal((await approve()).status,403,expected);
      await noJob();
      process.env.WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED = '1';
    }
    assert.equal(rolePort,5);
    assert.equal(crmPort,4);
    privateMode = 'live';
    {
      mode = undefined;
      let connectCount = 0, revokeAtRead = false;
      const hostSql = (...args) => sql(...args);
      hostSql.query = async (query, args) => {
        const rows = await sql.query(query,args);
        if (revokeAtRead && (query.includes('exact_review AS') || query.includes('exact_receipt AS'))) privateMode='unbound';
        return rows;
      };
      const hostOptions = {
        connect: () => { connectCount++; return hostSql; },
        connectAuthority: () => hostSql, fetcher: noNetwork, readAdministration: noNetwork,
        reportFailure: reason => t.diagnostic(JSON.stringify(reason)),
      };
      const crmSourceBearer='fixture-crm-'+randomUUID(), mcpCommittedBearer='fixture-mcp-'+randomUUID();
      const hostPorts={...privatePorts,readbackCredentials:{crmSourceBearer,mcpCommittedBearer}};
      assert.equal(createPrivateNoteHost(hostPorts,hostOptions),null);
      process.env.WORKFLOW_CRM_NOTE_READBACK_ENABLED = '1';
      assert.equal(createPrivateNoteHost({...hostPorts, decideClaim: undefined},hostOptions),null);
      assert.equal(createPrivateNoteHost(privatePorts,hostOptions),null);
      assert.equal(createPrivateNoteHost({...hostPorts,readbackCredentials:{crmSourceBearer,mcpCommittedBearer:crmSourceBearer}},hostOptions),null);
      assert.equal(createPrivateNoteHost({...hostPorts,readbackCredentials:{crmSourceBearer:token,mcpCommittedBearer}},hostOptions),null);
      handler = createPrivateNoteHost(hostPorts,hostOptions);
      assert.equal(typeof handler,'function');
      const read = (phase, change={}, purpose, bearer=phase==='paused'?crmSourceBearer:mcpCommittedBearer) => {
        const body={version:1,connectionId,assignment,originalRunId:runId,originalRunRevision:1,destination:'crm-task-note-only',...change};
        const decision = decide('workflow:claim', body.assignment.assignmentId, {
          tool:purpose || (phase==='paused'?'workflow_crm_paused_note_readback':'workflow_crm_task'),
          arguments:{connectionId:body.connectionId,workflowId:body.assignment.workflowId,assignmentDigest:hash(body.assignment)},
        });
        const envelope=Buffer.from(JSON.stringify(decision)).toString('base64url');
        return call('task-runs/' + body.originalRunId + '/note-review/' + phase, body, {
          headers:{authorization:'Bearer '+bearer,'x-bittrees-roles-decision':envelope},
        });
      };
      const mounted=handler;
      handler=createHandler({connect:noNetwork,connectAuthority:noNetwork,fetcher:noNetwork});
      assert.equal((await read('paused')).status,404,'all enabled flags cannot mount the default handler');
      handler=mounted;
      const beforeRead = connectCount;
      assert.equal((await call('task-runs/'+runId+'/note-review/paused',{},{
        headers:{authorization:'Bearer invalid','x-bittrees-roles-decision':'not-a-proof'},
      })).status,403);
      assert.equal((await read('paused',{assignment:{...assignment,taskRevision:3}})).status,403);
      assert.equal((await read('paused',{},'workflow_crm_task')).status,403);
      assert.equal((await read('paused',{},undefined,mcpCommittedBearer)).status,403);
      assert.equal((await read('committed',{},'workflow_crm_paused_note_readback',crmSourceBearer)).status,403);
      assert.equal((await read('paused',{},undefined,token)).status,403);
      assert.equal((await read('committed',{},undefined,token)).status,403);
      assert.equal(connectCount,beforeRead,'wrong task, purpose or caller never accesses storage');
      privateMode='other-owner';
      assert.equal((await read('paused')).status,403,'pin owner must match the recorded device and run owner');
      privateMode='live';
      assert.equal((await read('committed')).status,403,'uncommitted run is not executable');
      shortDeadline=Date.now()+3000;
      privateMode='extended-proof';
      const paused=await read('paused');
      assert.equal(paused.status,200,JSON.stringify(paused));
      assert.equal(paused.data.status,'paused');
      assert.equal(paused.data.ownerId,crmOwnerId);
      assert.equal(paused.data.completeTask,false);
      assert.equal(paused.data.expiresAt,shortDeadline,'exact host deadline bounds the response');
      privateMode='live';
      revokeAtRead=true;
      assert.equal((await read('paused')).status,403,'revocation after storage read suppresses disclosure');
      revokeAtRead=false;privateMode='live';
      // Build the explicit host through the fixed URL transport, with no live
      // outbound network and no inherited gateway/dataset credential aliases.
      const fixedEndpoint='https://crm.bittrees.org/api/private/workflow-note-consent/paused';
      const crmDatasetBearer='7'.repeat(64);
      let receiver;
      let peerMode='ok', fixedCalls=0, sourceSignal;
      const fixedFetch = async (url, options) => {
        fixedCalls++;
        assert.equal(url,fixedEndpoint);
        assert.equal(options.redirect,'error');
        assert.equal(options.credentials,'omit');
        assert.equal(options.cache,'no-store');
        assert.ok(options.signal instanceof AbortSignal&&!options.signal.aborted);
        sourceSignal=options.signal;
        if (receiver) return receiver.transport(url, options);
        if(peerMode==='stall'){
          await new Promise(resolve=>setTimeout(resolve,700));
          return new Response(null,{status:503});
        }
        const req=new Request(url,options);
        assert.equal(req.method,'POST');
        assert.equal(req.headers.get('authorization'),'Bearer '+crmDatasetBearer);
        assert.equal(req.headers.get('content-type'),'application/json');
        assert.equal(req.headers.has('origin'),false);
        assert.equal(req.headers.has('cookie'),false);
        const body=await req.json();
        const proof=JSON.parse(Buffer.from(req.headers.get('x-bittrees-roles-decision'),'base64url'));
        if(peerMode==='redirect')return Response.redirect('https://untrusted.invalid/');
        // CRM's real paused issuer checks Workflows twice using separately
        // signed, pause-specific readback before signing consent.
        if((await read('paused')).status!==200)throw Error('Paused CRM source refused committed Workflows state.');
        const consent=await privatePorts.readPausedConsent(body,proof);
        if((await read('paused')).status!==200)throw Error('Paused CRM source refused changed Workflows state.');
        if(peerMode==='revoked')privateMode='unbound';
        if(peerMode==='extended')consent.proof.expiresAt=Date.now()+6000;
        if(peerMode==='tampered')consent.proof.tenant='another-tenant';
        let response=Response.json(consent);
        if(peerMode==='over-limit')response=new Response(new ReadableStream({start(controller){
          controller.enqueue(new Uint8Array(9000));controller.enqueue(new Uint8Array(4000));controller.close();
        }}),{headers:{'content-type':'application/json'}});
        if(peerMode==='bad-type')response=new Response('<h1>gateway unavailable</h1>',{headers:{'content-type':'text/html'}});
        if(peerMode==='unavailable')response=Response.json({error:'fixture'}, {status:503});
        Object.defineProperty(response,'url',{value:peerMode==='wrong-url'?'https://untrusted.invalid/':fixedEndpoint});
        return response;
      };
      const installation={...hostPorts,crmDatasetBearer,crmTransport:fixedFetch};
      assert.equal(createPrivateNotePilotDeployment({...installation,crmTransport:undefined},hostOptions),null);
      assert.equal(createPrivateNotePilotDeployment({...installation,crmDatasetBearer:undefined},hostOptions),null);
      assert.equal(createPrivateNotePilotDeployment({...installation,crmDatasetBearer:token},hostOptions),null);
      assert.equal(createPrivateNotePilotDeployment({...installation,readbackCredentials:{...hostPorts.readbackCredentials,crmSourceBearer:crmDatasetBearer}},hostOptions),null);
      const fixed=()=>createPrivateNotePilotDeployment(installation,hostOptions);
      handler=fixed();
      assert.equal(typeof handler,'function');
      privateMode='wrong-purpose';
      assert.equal((await approve()).status,403);
      assert.equal(fixedCalls,0,'an incorrect Roles purpose never reaches CRM');
      privateMode='short-decision';peerMode='stall';
      assert.equal((await approve()).status,403);
      assert.equal(sourceSignal?.aborted,true,'signed decision cutoff aborts a stalled peer');
      privateMode='live';
      for(peerMode of ['redirect','wrong-url','over-limit','bad-type','unavailable','revoked','extended','tampered']){
        assert.equal((await approve()).status,403,peerMode);
        privateMode='live';
        await noJob();
      }
      peerMode='ok';
      if (process.env.WORKFLOW_TEST_CRM_RECEIVER === '1') {
        const fixture = await import('./fixtures/private-note-receiver.mjs');
        receiver = await fixture.receiver(t, { pin:privatePin, ownerId:crmOwnerId, bearer:crmDatasetBearer,
          readBearer:crmSourceBearer, decide, call, crmKeys, rolesKey:env.ROLES_MCP_DECISION_PUBLIC_KEY });
        assert.equal((await approve()).status, 403, 'unidentified private peer');
        assert.equal(receiver.readbacks.length, 0);
        receiver.setPeer('workflow-note-approval');
        assert.equal((await approve()).status, 403, 'missing selected task consent');
        await noJob();
        await receiver.consent('approve');
        receiver.readbacks.length = 0;
      }
      const approved = await approve();
      if (receiver) assert.deepEqual(receiver.readbacks, [['paused',200],['paused',200]]);
      assert.deepEqual(approved, { status: 200, data: { id: runId, queued: true, replayed: false } });
      // Drop the reply and create a fresh handler. Recovery uses the same durable job.
      assert.equal((await read('paused')).status,403,'committed run no longer authorizes paused readback');
      const committed=await read('committed');
      assert.equal(committed.status,200,JSON.stringify(committed));
      assert.equal(committed.data.jobCount,1);
      assert.equal(committed.data.originalOperationId,assignmentId);
      assert.equal(committed.data.approvalEventCount,1);
      const crmCommitted=await read('committed',{},undefined,crmSourceBearer);
      assert.equal(crmCommitted.status,200,JSON.stringify(crmCommitted));
      assert.equal(crmCommitted.data.originalOperationId,assignmentId);
      assert.equal(crmCommitted.data.jobCount,1);
      // Lost response: reconnect to a fresh handler. CRM's paused route
      // cannot authenticate a committed run, and receipt lookup must not call it.
      handler = fixed();
      const callsAtCommit=fixedCalls;
      const replay = await Promise.all([approve(), approve()]);
      assert.deepEqual(replay, Array(2).fill({ status: 200, data: { id: runId, queued: true, replayed: true } }));
      assert.equal(fixedCalls,callsAtCommit);
      assert.equal((await approve({revision:2})).status,409);
      privateMode='unbound';
      assert.equal((await approve()).status,409);
      privateMode='live';
      revokeAtRead=true;
      assert.equal((await approve()).status,409,'pin revoked after receipt read');
      revokeAtRead=false;privateMode='live';
      await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${connectionId}`;
      assert.equal((await approve()).status,409);
      await sql`UPDATE workflow_devices SET revoked_at=NULL WHERE id=${connectionId}`;
      await sql`UPDATE roles_authority_head SET revision=2 WHERE singleton=true`;
      assert.equal((await approve()).status,409,'current policy revision must match queued stamp');
      await sql`UPDATE roles_authority_head SET revision=1 WHERE singleton=true`;
      privateMode = 'wrong-task';
      assert.equal((await approve()).status, 409, 'changed task pin cannot recover a receipt');
      privateMode = 'live';
      const extraEvent=randomUUID();
      await sql`INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) VALUES(${extraEvent},${owner},'run.crm-note-approved',${workflowId},${runId})`;
      assert.equal((await approve()).status,409,'ambiguous event journal');
      await sql`DELETE FROM workflow_events WHERE id=${extraEvent}`;
      const extraJob=randomUUID();
      await sql`INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index) VALUES(${extraJob},${runId},${connectionId},1)`;
      assert.equal((await approve()).status,409,'ambiguous device job journal');
      await sql`DELETE FROM workflow_device_jobs WHERE id=${extraJob}`;
      assert.equal(fixedCalls,callsAtCommit,'no invalid or unknown replay calls CRM');
      assert.deepEqual(await sql`SELECT run_id,connection_id,state FROM workflow_device_jobs`, [
        { run_id: runId, connection_id: connectionId, state: 'queued' },
      ]);
      assert.deepEqual(await sql`SELECT action FROM workflow_events WHERE run_id=${runId}`, [{ action: 'run.crm-note-approved' }]);
      assert.equal((await call('runs/update', { ...review, revision: 2, action: 'complete' })).status, 409);
      const badCompletion = await call('task-runs/' + runId + '/completions/' + randomUUID(), {},
        { method: 'PUT', headers: { authorization: 'Bearer ' + token } });
      assert.equal(badCompletion.status, 403);
      assert.equal((await sql`SELECT document FROM workflow_runs WHERE id=${runId}`)[0].document.status, 'running');
      const encoded = x => Buffer.from(JSON.stringify(x)).toString('base64url');
      const assignmentDigest = hash(assignment);
      const pickup = receiver ? await receiver.verifyPickup(async () => (await read('committed')).data) : undefined;
      const claim = async (target, proof) => call('task-assignments/' + assignmentId + '/claim',
        {assignment:target}, {headers:{ authorization:'Bearer '+token, 'idempotency-key':assignmentId,
          'x-bittrees-connection-id':connectionId, 'x-bittrees-roles-decision':encoded(proof) }});
      const claimDecision = () => decide('workflow:claim', assignmentId, claimParams(assignmentId));
      for (const change of [{taskId:randomUUID()}, {taskRevision:3}, {assignmentId:randomUUID()}]) {
        assert.ok([403,409].includes((await claim({...assignment,...change}, claimDecision())).status));
      }
      const request = claimDecision();
      const leased = await claim(assignment, request);
      assert.equal(leased.status, 200, JSON.stringify(leased));
      assert.equal(leased.data.runId, runId);
      assert.equal(leased.data.assignmentDigest, assignmentDigest);
      assert.ok([403,409].includes((await claim(assignment, request)).status), 'spent decision');
      assert.deepEqual(await claim(assignment, claimDecision()), leased, 'fresh authority recovers the original lease');
      const result = {summary:'Fictional review result'};
      const resultDigest = hash(result), operationId = randomUUID(), crmOperationId = randomUUID();
      const fields = {runId, connectionId, assignmentDigest, leaseId:leased.data.leaseId, crmOperationId, resultDigest};
      const body = {assignment, claim:leased.data, crmOperationId, resultDigest};
      const proofFor = change => issueCrmProof({kind:'result-receipt',...fields,...change}, Date.now()+5000);
      const complete = (method, proof, data = body, id = operationId) =>
        call('task-runs/'+runId+'/completions/'+id, method === 'GET' ? undefined : data, { method, headers:{
          authorization:'Bearer '+token, 'idempotency-key':id, 'x-bittrees-crm-proof':proof,
          'x-bittrees-roles-decision':encoded(decide('workflow:complete', id, {
            tool:'workflow_crm_completion', arguments:{...fields,operationId:id,method},
          })),
        }});
      const pausedProof = issueCrmProof({kind:'workflow-note-consent',originalRunId:runId,tenant,workspace,
        connectionId,assignmentDigest,destination:'crm-task-note-only'},Date.now()+5000);
      for (const proof of [pausedProof, ...(pickup ? [pickup] : []),
        proofFor({assignmentDigest:hash({...assignment,taskRevision:3})}), proofFor({crmOperationId:randomUUID()}),
        proofFor({leaseId:randomUUID()}), proofFor({resultDigest:hash({})})]) {
        assert.ok([403,409].includes((await complete('PUT',proof)).status));
      }
      const state = async () => (await sql`SELECT id,operation_id,revision,document FROM workflow_runs`);
      const before = await state();
      assert.equal(before.length, 1);
      assert.equal(before[0].document.status, 'running');
      assert.equal(before[0].document.crmCompletionReceipt, undefined);
      const jobs = () => sql`SELECT run_id,state,attempts FROM workflow_device_jobs`;
      assert.deepEqual(await jobs(), [{run_id:runId,state:'running',attempts:1}]);
      const receipt = receiver ? await receiver.result(leased.data, crmOperationId, result) : proofFor({});
      assert.equal((await complete('GET', receipt)).status, 409, 'no Workflow completion yet');
      assert.equal((await complete('PUT', receipt, {...body,assignment:{...assignment,taskId:randomUUID()}})).status, 409);
      assert.deepEqual(await state(), before);
      const expected = {status:200,data:{operationId,resultDigest}};
      assert.deepEqual(await complete('PUT', receipt), expected);
      handler = fixed(); // lose ACK, reconstruct the handler over the same store
      assert.deepEqual(await complete('GET', receipt), expected);
      assert.deepEqual(await complete('PUT', receipt), expected);
      assert.equal((await complete('PUT', receipt, body, randomUUID())).status,409);
      const after = await state();
      assert.equal(after.length, 1, 'no successor');
      assert.equal(after[0].id, runId);
      assert.equal(after[0].operation_id, assignmentId);
      assert.equal(after[0].revision, before[0].revision + 1);
      assert.equal(after[0].document.status, 'completed');
      assert.deepEqual(after[0].document.crmCompletionReceipt, {operationId,crmOperationId,resultDigest});
      assert.deepEqual(await jobs(), [{run_id:runId,state:'completed',attempts:1}]);
      if (receiver) {
        await receiver.revoke();
        t.diagnostic('Pinned CRM ingress, dual Workflow readbacks, committed CRM issuer, Workflow receipt and revocation verified');
      }
    }
  }, { validForMs: 150_000, policyDigest, crmKeys });
});
