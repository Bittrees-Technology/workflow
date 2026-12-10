import { createHash } from 'node:crypto';
import { canonical } from './device-roles-proof.mjs';

export const SUCCESSOR_LIMITS = Object.freeze({ nodes: 24, depth: 4, children: 4 });
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const is = (value, re) => typeof value === 'string' && re.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const exact = (object, fields) => object !== null && typeof object === 'object'
  && Object.keys(object).length === fields.length && fields.every(field => Object.hasOwn(object, field));
const hash = (domain, value) => createHash('sha256').update(domain + '\n' + canonical(value)).digest('hex');
const validNode = node => exact(node, ['kind', 'id', 'revision'])
  && (node.kind === 'task' || node.kind === 'workflow') && is(node.id, uuid) && positive(node.revision);
const key = node => node.kind + ':' + node.id;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const held = reason => ({ state: 'held', reason });

/** Validate and hash an operator-reviewed, immutable graph. Never builds a graph from agent output. */
export function reviewedSuccessorGraphDigest(graph) {
  function invalid() { throw new Error('Invalid reviewed successor graph'); }
  if (!exact(graph, ['id', 'revision', 'root', 'nodes', 'edges']) || !is(graph.id, uuid)
      || !positive(graph.revision) || !validNode(graph.root) || graph.root.kind !== 'workflow'
      || !Array.isArray(graph.nodes) || graph.nodes.length < 1 || graph.nodes.length > SUCCESSOR_LIMITS.nodes
      || !Array.isArray(graph.edges) || graph.edges.length > SUCCESSOR_LIMITS.nodes * SUCCESSOR_LIMITS.children) invalid();
  const nodes = new Map(), children = new Map(), incoming = new Map();
  for (const node of graph.nodes) {
    if (!validNode(node) || nodes.has(key(node))) invalid();
    nodes.set(key(node), node);
    children.set(key(node), []);
    incoming.set(key(node), 0);
  }
  const root = key(graph.root);
  if (nodes.get(root)?.revision !== graph.root.revision) invalid();
  for (const edge of graph.edges) {
    if (!exact(edge, ['from', 'to']) || !validNode(edge.from) || !validNode(edge.to)) invalid();
    const from = key(edge.from), to = key(edge.to);
    if (nodes.get(from)?.revision !== edge.from.revision || nodes.get(to)?.revision !== edge.to.revision
        || to === root || incoming.get(to) !== 0 || children.get(from).length >= SUCCESSOR_LIMITS.children) invalid();
    // Joins need a separate all-prerequisites gate; do not model them as any-one-trigger edges.
    incoming.set(to, 1);
    children.get(from).push(to);
  }
  const seen = new Set();
  function walk(id, depth) {
    if (seen.has(id) || depth > SUCCESSOR_LIMITS.depth) invalid();
    seen.add(id);
    for (const child of children.get(id)) walk(child, depth + 1);
  }
  walk(root, 0);
  if (seen.size !== nodes.size) invalid();
  return hash('Bittrees reviewed successor graph v1', {
    ...graph, nodes: [...graph.nodes].sort((a, b) => compare(key(a), key(b))),
    edges: [...graph.edges].sort((a, b) => compare(key(a.from), key(b.from))
      || compare(key(a.to), key(b.to))),
  });
}

const validReceipt = item => exact(item, ['source', 'runId', 'operationId', 'resultDigest'])
  && validNode(item.source) && is(item.runId, uuid) && is(item.operationId, uuid) && is(item.resultDigest, sha);

/**
 * Unmounted, side-effect-free planning. The transaction owner must independently verify
 * positive receipts and authority before passing the normalized observations here.
 * No dispatch, permission grants, signature verification, journaling or concurrency control.
 */
export function planReviewedSuccessors(input) {
  if (input?.enabled !== true) return { state: 'disabled' };
  const { graph, pinnedGraphDigest, activeGraphDigest, source, expectedReceipt, verifiedReceipt, approvals, now } = input;
  let graphDigest;
  try { graphDigest = reviewedSuccessorGraphDigest(graph); } catch { return held('graph-invalid'); }
  if (graphDigest !== pinnedGraphDigest || graphDigest !== activeGraphDigest) return held('graph-changed');
  if (!validNode(source) || !graph.nodes.some(node => key(node) === key(source) && node.revision === source.revision)
      || !positive(now)) return held('source-unavailable');
  if (!validReceipt(expectedReceipt) || !validReceipt(verifiedReceipt)
      || canonical(expectedReceipt.source) !== canonical(source)
      || canonical(expectedReceipt) !== canonical(verifiedReceipt)) return held('completion-unverified');

  const targets = graph.edges.filter(edge => key(edge.from) === key(source)).map(edge => edge.to)
    .sort((a, b) => compare(key(a), key(b)));
  if (!targets.length) return { state: 'terminal' };
  if (!Array.isArray(approvals) || approvals.length !== targets.length) return held('approval-unavailable');
  const grants = new Map();
  for (const approval of approvals) {
    if (!exact(approval, ['target', 'allowed', 'expiresAt', 'graphDigest', 'receipt'])
        || !validNode(approval.target) || grants.has(key(approval.target))) return held('approval-unavailable');
    grants.set(key(approval.target), approval);
  }
  const plans = [];
  for (const target of targets) {
    const approval = grants.get(key(target));
    if (approval?.allowed !== true || approval.target.revision !== target.revision || approval.graphDigest !== graphDigest
        || !validReceipt(approval.receipt) || canonical(approval.receipt) !== canonical(expectedReceipt)
        || !positive(approval.expiresAt) || approval.expiresAt <= now) return held('approval-unavailable');
    plans.push({
      target: { ...target },
      // Exclude result digest, graph revision and times: changed evidence must not mint another
      // dedup key for the same parent run + original completion operation + logical destination.
      idempotencyKey: hash('Bittrees successor dispatch v1', {
        runId: expectedReceipt.runId, operationId: expectedReceipt.operationId, target: key(target),
      }),
    });
  }
  return { state: 'ready', plans };
}
