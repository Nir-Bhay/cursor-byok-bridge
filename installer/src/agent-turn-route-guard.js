/**
 * Agent Host turn Route Guard (Cursor 3.16.29+).

 *
 * Agent Host selects the runtime before each turn:

 *   - connect → agent.v1.AgentService/RunSSE (BYOK server has been implemented)

 *   - managed-local → aiserver.v1.InferenceService/RunInferenceSSE (BYOK not implemented, direct to official)

 * The decision chain (gate agent_host_local_loop is on + the model has no apiKey credentials...) finally falls to

 * `{runtime:"managed-local",reason:"eligible"}`. BYOK models from AvailableModels, without credentials,

 * So it was sent to managed-local → official → "Taking longer than expected" / Unknown model ID (Issue #34).

 *
 * Rewritten: only when BYOK takes over RunSSE (__byokRpcRouted exposed by the same process routing payload, hot updated with routes.json)

 * It was changed to the connect branch used by Cursor itself for the "with credential model"; when BYOK OFF, the original branch remains unchanged, and the official local-loop remains as usual.

 *
 *   {runtime:"managed-local",reason:"eligible"}
 *   ⇒ (globalThis.__byokRpcRouted&&globalThis.__byokRpcRouted("/agent.v1.AgentService/RunSSE")
 *        ? {runtime:"connect",reason:"byok-connect-routed",disposition:"fallback"}
 *        : {runtime:"managed-local",reason:"eligible"})
 *
 * Version boundaries: 3.16.29–3.18.25 in lazy loading chunk, 3.19.19+ in dist/main.js; guards scan all dist files by content.

 * Use AST for positioning (the object literal has exactly two attributes and the value is a literal), no regular expression is used; there is a routing fingerprint but the target cannot be found → throw an error (fail closed).

 */
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

export const TURN_ROUTE_MARKER = '__byokTurnRouteGuard';
const ROUTED_PATH = '/agent.v1.AgentService/RunSSE';
// Routing module fingerprint: 3.19.19+ logger name local-loop-turn-router; 3.16.29–3.18.25 is turn-routing

const ROUTER_FINGERPRINTS = ['local-loop-turn-router', 'agent-host:turn-routing'];
const CONNECT_ROUTE = '{runtime:"connect",reason:"byok-connect-routed",disposition:"fallback"}';

function parseBundle(source, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

const keyName = p => (p.key?.type === 'Identifier' ? p.key.name : (p.key?.type === 'Literal' ? p.key.value : null));

/** Goal: Exactly {runtime:"managed-local", reason:"eligible"} two attributes, the value is a string literal */

function isEligibleRoute(node) {
  if (node.type !== 'ObjectExpression' || node.properties.length !== 2) return false;
  const props = {};
  for (const p of node.properties) {
    if (p.type !== 'Property' || p.computed || p.value.type !== 'Literal') return false;
    props[keyName(p)] = p.value.value;
  }
  return props.runtime === 'managed-local' && props.reason === 'eligible';
}

/** Whether it has been wrapped by this guard: the parent node is a ternary expression and test refers to __byokRpcRouted */

function isGuarded(ancestors, source) {
  const parent = ancestors[ancestors.length - 2];
  return parent?.type === 'ConditionalExpression'
    && parent.alternate === ancestors[ancestors.length - 1]
    && source.slice(parent.test.start, parent.test.end).includes('__byokRpcRouted');
}

function scanTurnRoutes(source, label) {
  const ast = parseBundle(source, label);
  const unguarded = [];
  let guarded = 0;
  walk.ancestor(ast, {
    ObjectExpression(node, _state, ancestors) {
      if (!isEligibleRoute(node)) return;
      if (isGuarded(ancestors, source)) guarded++;
      else unguarded.push(node);
    },
  });
  return { unguarded, guarded };
}

/** Whether the file contains turn routing code (content fingerprint + target literal) */

export function hasTurnRouter(source) {
  return ROUTER_FINGERPRINTS.some(f => source.includes(f)) && source.includes('"managed-local"');
}

/** Files that may contain eligible branches (the logger name may not be included in the chunk, and it is pre-screened with literals) */

export function mayContainTurnRoute(source) {
  return source.includes('"managed-local"') && source.includes('"eligible"');
}

export function isTurnRouteGuarded(source, label = 'Agent Host bundle') {
  if (!mayContainTurnRoute(source)) return true;
  return scanTurnRoutes(source, label).unguarded.length === 0;
}

/**
 * @returns {{ source: string, changed: number, guarded: number }}
 */
export function guardTurnRoute(source, label = 'Agent Host bundle') {
  if (!mayContainTurnRoute(source)) return { source, changed: 0, guarded: 0 };
  const { unguarded, guarded } = scanTurnRoutes(source, label);
  if (unguarded.length === 0) return { source, changed: 0, guarded };

  let out = source;
  for (const node of [...unguarded].sort((a, b) => b.start - a.start)) {
    const original = source.slice(node.start, node.end);
    const replacement = `(/*${TURN_ROUTE_MARKER}*/globalThis.__byokRpcRouted&&globalThis.__byokRpcRouted(${JSON.stringify(ROUTED_PATH)})?${CONNECT_ROUTE}:${original})`;
    out = out.slice(0, node.start) + replacement + out.slice(node.end);
  }
  parseBundle(out, `${label} (turn route guarded)`);
  const verify = scanTurnRoutes(out, label);
  if (verify.unguarded.length !== 0) throw new Error(`${label}: turn route guard verification failed (${verify.unguarded.length} unguarded)`);
  return { source: out, changed: unguarded.length, guarded: verify.guarded };
}

/**
 * Cross-file verification: There must be at least one eligible target (guarded or guardable) in the file collection with routing fingerprints.

 * The fingerprint is present but the target is zero = the version has rewritten the judgment mode and cannot be silently skipped as "no patch required".

 * @param {Array<{ file: string, source: string }>} files
 */
export function assertTurnRouteShape(files) {
  const withFingerprint = files.filter(f => hasTurnRouter(f.source));
  if (withFingerprint.length === 0) return { required: false };
  const total = files
    .filter(f => mayContainTurnRoute(f.source))
    .reduce((n, f) => {
      const r = scanTurnRoutes(f.source, f.file);
      return n + r.unguarded.length + r.guarded;
    }, 0);
  if (total === 0) throw new Error('Agent Host turn router present but managed-local eligible route not found (shape changed; installer needs update)');
  return { required: true };
}
