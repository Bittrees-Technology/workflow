import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { canonical } from '../../lib/device-roles-proof.mjs';
import { noteEffectBridge, scheduledCycle } from './workflow-note-native.fixture.mjs';

const local = (root, path) => pathToFileURL(resolve(root, path));
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const modelName = 'qwen3:1.7b';
const modelDigest = '8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7';
export const fixtureNote = { summary: 'Synthetic note from the reviewed task.' };

function ollama(path, { body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: 11434, path, method: body ? 'POST' : 'GET',
      signal: signal ?? AbortSignal.timeout(2500), headers: { 'content-type': 'application/json' } }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        raw += chunk;
        if (Buffer.byteLength(raw) > 65_536) req.destroy(Error('Unexpected Ollama response size'));
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw Error('Local Ollama request failed: ' + res.statusCode);
          resolve(JSON.parse(raw));
        } catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function verifyIdleModel() {
  const running = await ollama('/api/ps');
  assert.deepEqual(running.models, [], 'Shared Ollama must be idle before this fixture runs');
  const catalogue = await ollama('/api/tags');
  assert.equal(catalogue.models.find(m => m.name === modelName)?.digest, modelDigest);
}

function checkPin(root, pin, exclusion = []) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), pin);
  assert.equal(git('status', '--porcelain', '--untracked-files=no', '--', '.', ...exclusion), '');
}

export async function fullNativeNote({ pg, mcp, crm, source, t, call, sql, assignment, runId, pin, decide, claimParams, token,
  reviewed, native, consentCurrent, recheck, mode }) {
  const ai = process.env.DAO_AI_SOURCE;
  const restart = ['resume-before-forward', 'hold-uncertain-forward'].includes(mode);
  checkPin(ai, restart ? process.env.DAO_RESTART_NATIVE_COMMIT : '110d2f52ea86b505c76776ca0ed4706883c39a79');
  const gatewayPin = '6500de7be110f57cedec9246b47eabffe4db38b3';
  const laterPin = '3301742ce69fcd84d868145ee775d419be223b20';
  const head = execFileSync('git', ['-C', mcp, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (head === laterPin) {
    // The local restore-skew rehearsal is outside this composition. Keep
    // all actual imported source and schema pinned to the reviewed revision.
    checkPin(mcp, laterPin, [
      ':(exclude)staging/restore-skew-acceptance.mjs', ':(exclude)staging/restore-skew-acceptance.test.mjs',
      ':(exclude)staging/restore-skew-acceptance.md',
    ]);
    // This later staged tree only adds the standalone restore-skew rehearsal.
    execFileSync('git', ['-C', mcp, 'diff', '--exit-code', gatewayPin, laterPin, '--', '.',
      ':(exclude)staging/restore-skew-acceptance.md', ':(exclude)staging/restore-skew-acceptance.mjs',
      ':(exclude)staging/restore-skew-acceptance.test.mjs'], {stdio:'pipe'});
  } else checkPin(mcp, gatewayPin);
  const [{ AssignmentService }, { assignmentSession }, { nativeAcceptanceReader, initializeNoteAcceptance, noteIntakeBoundary },
    { Vault }, { immediateTurn }, { default: SQLite }, { PostgresWorkflowNoteHandoffs }, { verifyCrmPredecessorReference }] =
    await Promise.all([
      import(local(ai, 'modules/task-sync/assignment-service.ts')),
      import(local(ai, 'modules/task-sync/assignment-service-native.ts')),
      import(local(ai, 'modules/task-sync/note-acceptance.ts')),
      import(local(ai, 'modules/storage/vault.ts')),
      import(local(ai, 'modules/models/local-turns.ts')),
      import(local(ai, 'node_modules/better-sqlite3/lib/index.js')),
      import(local(mcp, 'src/service/workflow-note-handoffs.mjs')),
      import(local(crm, 'lib/crm-predecessor-reference.mjs')),
    ]);
  const timer = readFileSync(resolve(ai, 'apps/companion/start.ts'), 'utf8')
    .match(/^const assignmentTimer = setInterval\([\s\S]*?^}, 30000\);/m)?.[0];
  assert.ok(timer);
  await pg.pool().query(readFileSync(resolve(mcp, 'staging/workflow-note-handoffs.sql'), 'utf8'));
  const journal = new PostgresWorkflowNoteHandoffs(pg.pool());
  const path = resolve(pg.directory, 'full-service.sqlite');
  const runnerPath = resolve(pg.directory, 'full-runner.sqlite');
  const vaultKey = randomBytes(32);
  const localDb = new SQLite(path);
  const journalId = initializeNoteAcceptance(localDb);
  localDb.close();
  const scope = { journalId, pinDigest: hash(reviewed), principal: pin.principal, runtimeLeaseId: pin.leaseId };
  const identity = { tenant: pin.tenant, workspace: pin.workspace, principal: pin.principal, credentialId: pin.credentialId,
    runtimeBindingDigest: pin.runtimeBindingDigest, runtimeLeaseId: pin.leaseId, reviewDigest: hash(native.review) };
  const readActual = nativeAcceptanceReader(path, () => ({
    ...scope, originalOperationId: assignment.assignmentId, nativeEpoch: native.review.epoch,
    reviewDigest: identity.reviewDigest, approvedAt: native.review.approvedAt, expiresAt: native.review.expiresAt,
  }));
  let actualReceipt, ack, modelRuns = 0, transportAttempts = 0, confirmedAbsences = 0;
  let committedLossObserved = false, continuations = 0, possiblyForwarded = 0;
  const bridge = noteEffectBridge({ t, call, source, pg, sql, assignment, runId, pin, decide, claimParams, token,
    intakePath: 'task-assignments/' + assignment.assignmentId + '/intake', verifyCrmPredecessorReference, result: fixtureNote });
  if (mode === 'success' || mode === 'resume-before-forward') await verifyIdleModel();
  const readAcceptance = async (target, supplied, context) => {
    recheck(context);
    const { identity: expected, ...meta } = supplied;
    assert.deepEqual(expected, identity);
    assert.equal(hash(target), scope.pinDigest);
    const result = readActual(target, meta);
    if (result.state === 'absent') confirmedAbsences++;
    if (result.state !== 'accepted') return result;
    actualReceipt = result.receipt;
    return { ...result, identity };
  };
  const runtime = {
    async pin() {
      assert.ok(['success', 'resume-before-forward'].includes(mode));
      await verifyIdleModel();
      return { digest: modelDigest };
    },
    async generate(model, prompt, signal) {
      assert.equal(model.digest, modelDigest);
      assert.equal(modelRuns++, 0);
      const response = await ollama('/api/generate', { body: { model: modelName, prompt, stream: false, think: false,
        format: { type: 'object', properties: { summary: { type: 'string', enum: [fixtureNote.summary] } },
          required: ['summary'], additionalProperties: false }, options: { temperature: 0, num_predict: 64, num_ctx: 1024 },
        keep_alive: 0 }, signal });
      assert.equal(response.done, true);
      assert.deepEqual(JSON.parse(response.response), fixtureNote);
      return response.response;
    },
  };
  function snapshot() {
    const db = new SQLite(path, { readonly: true });
    try {
      return Object.fromEntries(['assignment_service', 'note_approval_reservations', 'assignment_model_calls', 'native_note_acceptance']
        .map(table => [table, db.prepare('SELECT count(*) AS n FROM ' + table).get().n]));
    } finally { db.close(); }
  }
  async function cycle(invoke, { natural = true, fault = '' } = {}) {
    let offered;
    const session = assignmentSession({ noteApproval: { acceptance: scope, provider: {
      offer: async id => { assert.equal(id, assignment.assignmentId); offered = await invoke('offer'); return offered; },
      publish: (id, ticket) => { assert.equal(id, assignment.assignmentId); return invoke('publish', ticket); },
      inspect: id => { assert.equal(id, assignment.assignmentId); return invoke('inspect'); },
      resumeIntake: async (id, original) => {
        assert.equal(mode, 'resume-before-forward');
        assert.equal(id, assignment.assignmentId);
        assert.equal(original.originalOperationId, id);
        // This fixture owns both uninterrupted disposable journals. Never use
        // this path after an uncertain restore or make a new handoff.
        const existing = await journal.read(id);
        if (!existing || !['published', 'acknowledged'].includes(existing.state) ||
            original.handoffId !== existing.handoffId || original.pinDigest !== existing.pinDigest ||
            original.nativeEpoch !== existing.nativeEpoch || original.validUntil !== existing.expiresAt ||
            original.acceptedAt < existing.publishedAt || original.acceptedAt >= existing.expiresAt ||
            (existing.receipt && existing.receipt.digest !== original.receiptDigest)) return { state: 'held' };
        const eligible = await invoke('inspect'); // Actual fresh Roles + CRM postapproval consent.
        assert.deepEqual(await journal.read(id), existing);
        if (eligible.state === 'eligible') {
          actualReceipt = original;
          continuations++;
        }
        return eligible;
      },
    }, ...(restart ? { intakeBoundary: noteIntakeBoundary(path, scope) } : {}) }, current: () => native.review,
    authorize: async (_review, binding) => {
      assert.deepEqual(binding.assignment, assignment);
      if (!await consentCurrent()) throw Error('Current source consent is unavailable');
    },
    validate: async (_review, input) => {
      assert.equal(input.inputDigest, reviewed.criteria[0].inputDigest);
      assert.equal(input.resultDigest, reviewed.criteria[0].resultDigest);
      assert.deepEqual(input.result, fixtureNote);
      const checkedAt = Date.now();
      return { accepted: true, validatorId: native.review.validator.id, validatorRevision: native.review.validator.revision,
        assignmentDigest: hash(assignment), crmOperationId: input.crmOperationId, inputDigest: input.inputDigest,
        resultDigest: input.resultDigest, checkedAt, expiresAt: checkedAt + 5000 };
    },
    forward: async input => {
      if (input.kind === 'intake' && fault === 'hold-uncertain-forward') {
        possiblyForwarded++;
        return Response.json({}, { status: 503 });
      }
      transportAttempts++;
      if (input.kind === 'intake') {
        if (offered) {
          ack = await invoke('acknowledge', offered.handoff.ticket);
          assert.equal(ack.state, 'acknowledged');
          assert.equal(ack.receiptDigest, actualReceipt.receiptDigest);
        } else {
          assert.equal(continuations, 1);
          assert.equal(mode, 'resume-before-forward');
        }
      }
      const response = await bridge.forward(input);
      if (input.kind === 'complete' && response.status === 503) committedLossObserved = true;
      return response;
    } });
    const service = new AssignmentService({ path, runnerPath, vault: new Vault(vaultKey), runtime, profile: () => ({}),
      turn: immediateTurn, admission: () => true,
      client: { execute: async (operation, signal) => {
        if (['reservation-loss', 'resume-before-forward'].includes(fault) && operation.kind === 'assignment' && operation.input.kind === 'intake') {
          // Simulate process loss before the launcher forwards the intake. The
          // runner never receives a successful result or a substitute receipt.
          return Response.json({}, { status: 503 });
        }
        try {
          const { status, body } = await session.execute(operation, signal);
          if (fault === 'expired' && operation.kind === 'note-approval' && status === 200) {
            await delay(Math.max(0, body.validUntil - Date.now()) + 15);
          }
          return Response.json(body, { status });
        } catch (error) {
          t.diagnostic('Native gate: ' + error.message);
          throw error;
        }
      } },
    });
    try {
      const ms = natural ? await scheduledCycle(service, timer) : (await service.tick(), 0);
      return { ms, status: service.status(), counts: snapshot() };
    } finally { await service.close(); }
  }
  return { journal, readAcceptance, cycle, state() {
    return { ...bridge.state(), actualReceipt, ack, modelRuns, transportAttempts, confirmedAbsences, committedLossObserved, continuations, possiblyForwarded };
  } };
}
