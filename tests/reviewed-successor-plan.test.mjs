import test from 'node:test';
import assert from 'node:assert/strict';
import { planReviewedSuccessors, reviewedSuccessorGraphDigest } from '../lib/reviewed-successor-plan.mjs';

const uid = number => '01234567-abcd-4567-89ab-' + String(number).padStart(12, '0');
const node = (number, kind = 'task') => ({ id: uid(number), kind, revision: 1 });
const now = 123456;
const source = node(1, 'workflow'), child = node(2, 'workflow'), task = node(3), grandchild = node(4);
const graph = { id: uid(5), revision: 2, root: source, nodes: [source, task, child, grandchild],
  edges: [{ from: source, to: child }, { from: source, to: task }, { from: child, to: grandchild }] };
const graphDigest = reviewedSuccessorGraphDigest(graph);
const receipt = { source, runId: uid(9), operationId: uid(10), resultDigest: 'a'.repeat(64) };
const allow = (target, fields = {}) => ({ target, allowed: true, expiresAt: now + 500,
  graphDigest, receipt, ...fields });
const input = { enabled: true, graph, pinnedGraphDigest: graphDigest, activeGraphDigest: graphDigest,
  source, expectedReceipt: receipt, verifiedReceipt: receipt, approvals: [allow(child), allow(task)], now };
const plan = fields => planReviewedSuccessors({ ...input, ...fields });

test('default-off planning neither reads nor mutates plan inputs', () => {
  assert.deepEqual(planReviewedSuccessors({ get graph() { assert.fail(); } }), { state: 'disabled' });
});

test('one verified completion selects one child workflow and one task, never its grandchild', () => {
  const first = plan(), replay = plan({
    graph: { ...graph, nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() },
    approvals: [...input.approvals].reverse(), now: now + 1,
  });
  assert.equal(first.state, 'ready');
  assert.deepEqual(first.plans.map(value => value.target), [task, child]);
  assert.deepEqual(replay, first);
  assert.equal(new Set(first.plans.map(value => value.idempotencyKey)).size, 2);
  const leafReceipt = { ...receipt, source: grandchild };
  assert.equal(plan({ source: grandchild, expectedReceipt: leafReceipt, verifiedReceipt: leafReceipt }).state, 'terminal');
});

test('the child selects its successor only after its own approved operation and receipt', () => {
  const nextReceipt = { ...receipt, source: child, runId: uid(19), operationId: uid(20) };
  assert.deepEqual(plan({ source: child, expectedReceipt: nextReceipt, approvals: [allow(grandchild)] }),
    { state: 'held', reason: 'completion-unverified' });
  assert.deepEqual(plan({ source: child, expectedReceipt: nextReceipt, verifiedReceipt: nextReceipt,
    approvals: [allow(grandchild, { receipt: nextReceipt })] }).plans.map(value => value.target), [grandchild]);
});

test('a missing or mismatched completion, or stale graph or source revision, cannot release any edge', () => {
  for (const fields of [
    { verifiedReceipt: undefined }, { verifiedReceipt: { ...receipt, operationId: uid(11) } },
    { verifiedReceipt: { ...receipt, resultDigest: 'b'.repeat(64) } },
    { verifiedReceipt: { ...receipt, runId: uid(12) } }, { source: child }, { verifiedReceipt: { ...receipt, status: 'completed' } },
    { activeGraphDigest: undefined }, { pinnedGraphDigest: 'b'.repeat(64) }, { source: { ...source, revision: 2 } },
  ]) assert.equal(plan(fields).state, 'held');
});

test('missing, revoked, expired, wrong-target, duplicate or wrong-receipt approval holds all edges', () => {
  for (const approvals of [
    [allow(child)], [allow(child), allow(child)], [allow(child), allow(grandchild)],
    [allow(child), allow(task, { allowed: false })], [allow(child), allow(task, { expiresAt: now })],
    [allow(child), allow({ ...task, revision: 2 })], [allow(child), allow(task, { graphDigest: 'b'.repeat(64) })],
    [allow(child), allow(task, { receipt: { ...receipt, resultDigest: 'b'.repeat(64) } })],
    [allow(child), allow({ ...task, command: 'not-an-allowed-target' })],
  ]) assert.deepEqual(plan({ approvals }), { state: 'held', reason: 'approval-unavailable' });
});

test('bounded graph rejects duplicate edges, joins, cycles, implicit nodes, and over-cap fan-out/depth', () => {
  const chain = Array.from({ length: 5 }, (_, i) => node(100 + i));
  assert.doesNotThrow(() => reviewedSuccessorGraphDigest({ ...graph,
    nodes: [source, ...chain.slice(0, 4)], edges: chain.slice(0, 4).map(to => ({ from: source, to })),
  }));
  for (const invalid of [
    { ...graph, nodes: [...graph.nodes, task] },
    { ...graph, edges: [...graph.edges, graph.edges[0]] },
    { ...graph, edges: [...graph.edges, { from: task, to: child }] },
    { ...graph, edges: [...graph.edges, { from: grandchild, to: source }] },
    { ...graph, nodes: [...graph.nodes, node(20), node(21)],
      edges: [...graph.edges, { from: node(20), to: node(21) }, { from: node(21), to: node(20) }] },
    { ...graph, edges: [...graph.edges, { from: task, to: node(50) }] },
    { ...graph, nodes: [source, ...chain], edges: chain.map(to => ({ from: source, to })) },
    { ...graph, nodes: [source, ...chain], edges: chain.map((to, i) => ({ from: i ? chain[i - 1] : source, to })) },
    { ...graph, nodes: [source, ...Array.from({ length: 24 }, (_, i) => node(100 + i))] },
  ]) {
    assert.throws(() => reviewedSuccessorGraphDigest(invalid), /Invalid reviewed successor graph/);
    assert.deepEqual(plan({ graph: invalid }), { state: 'held', reason: 'graph-invalid' });
  }
});

test('multiple tasks are ordered deterministically and partial approval exposes no dispatch plan', () => {
  const other = node(25), expanded = { ...graph, nodes: [...graph.nodes, other],
    edges: [{ from: source, to: other }, ...graph.edges] };
  const digest = reviewedSuccessorGraphDigest(expanded);
  const fields = { graph: expanded, pinnedGraphDigest: digest, activeGraphDigest: digest };
  const grants = [other, child, task].map(target => allow(target, { graphDigest: digest }));
  assert.deepEqual(plan({ ...fields, approvals: grants }).plans.map(value => value.target), [task, other, child]);
  assert.deepEqual(plan({ ...fields, approvals: grants.map((value, i) => i === 0 ? { ...value, allowed: false } : value) }),
    { state: 'held', reason: 'approval-unavailable' });
});

test('fresh approval and graph revision cannot mint a second key for the same receipted target', () => {
  const newerTask = { ...task, revision: 2 };
  const reapproved = { ...graph, revision: graph.revision + 1,
    nodes: graph.nodes.map(value => value === task ? newerTask : value),
    edges: graph.edges.map(value => value.to === task ? { ...value, to: newerTask } : value) };
  const digest = reviewedSuccessorGraphDigest(reapproved);
  const refreshed = [child, newerTask].map(target => allow(target, { graphDigest: digest, expiresAt: now + 3000 }));
  assert.deepEqual(plan({ graph: reapproved, activeGraphDigest: digest, approvals: refreshed }),
    { state: 'held', reason: 'graph-changed' });
  // Even if presented to this pure planner with the new digest already pinned, the durable
  // dispatcher sees the same keys: the changed payload must conflict, not start another child.
  assert.deepEqual(plan({ graph: reapproved, activeGraphDigest: digest, pinnedGraphDigest: digest, approvals: refreshed })
    .plans.map(value => value.idempotencyKey), plan().plans.map(value => value.idempotencyKey));
});
