import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scheduledCycle } from './workflow-note-native.fixture.mjs';

const local = (root, path) => pathToFileURL(resolve(root, path));
const aiCommit = '0e49a8e0693d80e7bf632bd2e57ea9d077d7a444';
const mcpCommit = '11747ac5f1e1b2c359c6f94eb2e9244a034f7c3f';

function assertPinned(root, commit) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
}

export async function setupDelayedNativeReadback({ pg, mcp, native, assignment }) {
  const ai = process.env.DAO_AI_SOURCE;
  const dependencies = process.env.DAO_AI_DEPENDENCIES ?? ai;
  assert.ok(ai && dependencies, 'Provide the reviewed native source and existing dependency roots');
  assertPinned(ai, aiCommit);
  assertPinned(mcp, mcpCommit);
  // Resolve only bare imports from the isolated source against the existing
  // installation. Neither checkout is modified and no node_modules link is made.
  const sourceUrl = pathToFileURL(resolve(ai) + '/').href;
  const dependencyBase = local(dependencies, 'package.json').href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(sourceUrl) && /^[a-zA-Z@]/.test(specifier) && !specifier.includes(':')) {
        return next(specifier, { ...context, parentURL: dependencyBase });
      }
      return next(specifier, context);
    },
  });
  const [{ AssignmentService }, { assignmentSession }, { Vault }, { immediateTurn }, { default: SQLite },
    { PostgresWorkflowNoteHandoffs }] = await Promise.all([
    import(local(ai, 'modules/task-sync/assignment-service.ts')),
    import(local(ai, 'modules/task-sync/assignment-service-native.ts')),
    import(local(ai, 'modules/storage/vault.ts')),
    import(local(ai, 'modules/models/local-turns.ts')),
    import(local(dependencies, 'node_modules/better-sqlite3/lib/index.js')),
    import(local(mcp, 'src/service/workflow-note-handoffs.mjs')),
  ]).finally(() => hook.deregister());
  const timer = readFileSync(resolve(ai, 'apps/companion/start.ts'), 'utf8')
    .match(/^const assignmentTimer = setInterval\([\s\S]*?^}, 30000\);/m)?.[0];
  assert.ok(timer, 'Expected the reviewed native assignment timer');
  await pg.pool().query(readFileSync(resolve(mcp, 'staging/workflow-note-handoffs.sql'), 'utf8'));
  const journal = new PostgresWorkflowNoteHandoffs(pg.pool());
  const path = resolve(pg.directory, 'delayed-service.sqlite');
  const runnerPath = resolve(pg.directory, 'delayed-runner.sqlite');
  const key = randomBytes(32);

  return {
    journal,
    async cycle(invoke) {
      let blockedEffects = 0;
      const noEffects = () => { blockedEffects++; assert.fail('A held approval may not attempt a model or source effect.'); };
      const calls = [];
      const session = assignmentSession({
        noteApproval: { provider: {
          offer: id => { assert.equal(id, assignment.assignmentId); return invoke('offer'); },
          publish: noEffects,
          inspect: noEffects,
        } },
        current: () => native.review, authorize: noEffects, validate: noEffects, forward: noEffects,
      });
      const service = new AssignmentService({
        path, runnerPath, vault: new Vault(key), runtime: { pin: noEffects, generate: noEffects },
        profile: noEffects, turn: immediateTurn, admission: () => true,
        client: { execute: async (operation, signal) => {
          calls.push(operation.kind);
          assert.ok(['review', 'note-approval'].includes(operation.kind));
          const { status, body } = await session.execute(operation, signal);
          return Response.json(body, { status });
        } },
      });
      let elapsed, status;
      try {
        elapsed = await scheduledCycle(service, timer);
        status = service.status();
        assert.equal(status.phase, 'held');
        assert.equal(status.assignments[0].assignmentId, assignment.assignmentId);
        assert.equal(status.assignments[0].attempts, 0);
        assert.equal(status.assignments[0].modelGenerations, 0);
      } finally { await service.close(); }
      assert.deepEqual(calls, ['review', 'note-approval']);
      assert.equal(blockedEffects, 0);
      const sqlite = new SQLite(path, { readonly: true });
      const counts = {};
      try {
        for (const table of ['assignment_service', 'note_approval_reservations', 'assignment_model_calls']) {
          counts[table] = sqlite.prepare('SELECT count(*) AS n FROM ' + table).get().n;
          assert.equal(counts[table], 0);
        }
      } finally { sqlite.close(); }
      // A new journal reader checks the durable store, not an in-memory adapter.
      assert.equal(await new PostgresWorkflowNoteHandoffs(pg.pool()).read(assignment.assignmentId), null);
      const handoffs = (await pg.pool().query("SELECT count(*)::int AS n FROM mcp.workflow_note_handoffs")).rows[0].n;
      assert.equal(handoffs, 0);
      return { elapsedMs: elapsed, phase: status.phase, handoffs, ...counts };
    },
  };
}
