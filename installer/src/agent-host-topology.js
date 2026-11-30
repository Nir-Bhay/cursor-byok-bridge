/**
 * Agent Host topology guard (Cursor 3.13+, renderer: desktop + glass).

 *
 * Cursor determines the agent topology once when the window starts (CursorAgentHostEnablementService):

 *   this._agentHostEnabled = (cursor_agent_host gate || private inference || local token) && remote workspace policy

 *   - true → extension-host implementation: executed by cursor-agent-host extension turn

 *   - false → legacy implementation: emit RunSSE via local cursor-always-local (Cursor++ can intercept)

 * The switch was introduced in 3.13.25 with the cursor-agent-host extension; the built-in gate defaults to false, and is enabled by the server-side Statsig in grayscale (before and after 3.23).

 *
 * Issues with remote workspaces (Remote-SSH / WSL / Dev Container) (PR #33):

 *   cursor-agent-host is not declared extensionKind → default workspace → runs on the remote extension host.

 *   The installer can only patch the local app. The agent host in the remote ~/.cursor-server does not go through any BYOK routing.

 *   And the remote 127.0.0.1 is not the local BYOK server - the BYOK model name is directly sent to the official, and returned

 *   ERROR_BAD_MODEL_NAME. When the topology is false, Cursor does not start the cursor-agent-host extension directly.

 *   (extended filter cursorAgentHostEnabled), turn back to local legacy link.

 *
 * Rewrite: Leave the right side of the assignment to the hook payload's __byokAgentHostTopology decision (see patch-inject.js),

 * Returns false only when "remote window + BYOK is open"; the original value remains unchanged when the local window and BYOK are closed.

 *
 *   this._agentHostEnabled=RHS
 *   ⇒ this._agentHostEnabled=(globalThis.__byokAgentHostTopology?globalThis.__byokAgentHostTopology(RHS):RHS)
 *
 * The log following the Cursor "effective agent-host topology is..." reads the final value after rewriting,

 * renderer.log faithfully reflects the guard's decisions.

 *
 * The positioning method comes from PR #33 (rainoffallingstar): unique assignment point + acorn.parseExpressionAt to accurately frame the RHS

 * (`this.

 * Instead of parsing the entire file (workbench 40MB+, more than 10s per session), the replacement area is partially re-parsed and verified after rewriting.

 */
import * as acorn from 'acorn';

export const TOPOLOGY_MARKER = '__byokAgentHostTopology';
const ASSIGN_NEEDLES = ['this._agentHostEnabled=', 'this._topologyEnabled='];

function findAssignNeedle(source) {
  for (const needle of ASSIGN_NEEDLES) {
    if (source.includes(needle)) return needle;
  }
  return null;
}

function parseExpressionAt(source, offset, label, preserveParens = false) {
  try {
    let node = acorn.parseExpressionAt(source, offset, { ecmaVersion: 'latest', sourceType: 'module', preserveParens });
    if (node.type === 'SequenceExpression') node = node.expressions[0];
    return node;
  }
  catch (error) {
    throw new Error(`${label}: agent host topology RHS parse failed at ${offset}: ${error.message}`);
  }
}

/** Whether this bundle has a topology switch (pre-3.13 none; 3.31+ uses _topologyEnabled) */

export function hasAgentHostTopology(source) {
  return findAssignNeedle(source) !== null;
}

export function isAgentHostTopologyGuarded(source) {
  const needle = findAssignNeedle(source);
  return needle !== null && source.includes(`${needle}(/*${TOPOLOGY_MARKER}*/`);
}

/**
 * Locate the RHS of the unique assignment point. Multiple assignments/RHS morphological exception → throw error (fail closed: The version has rewritten the judgment, and the installer needs to be updated).

 * @returns {{ start: number, end: number, rhs: string }}
 */
export function locateTopologyRhs(source, label) {
  const needle = findAssignNeedle(source);
  if (!needle) throw new Error(`${label}: agent host topology assignment not found`);
  const at = source.indexOf(needle);
  if (source.indexOf(needle, at + needle.length) !== -1) {
    throw new Error(`${label}: multiple agent host topology assignments (shape changed; installer needs update)`);
  }
  const start = at + needle.length;
  const node = parseExpressionAt(source, start, label);
  const rhs = source.slice(start, node.end);
  // RHS in the compression product is a Boolean combination of several local variables; if it is too long or crosses a line, it means that the positioning is off, and it is better not to change it.

  if (!rhs || rhs.length > 200 || rhs.includes('\n')) {
    throw new Error(`${label}: agent host topology RHS looks wrong ("${rhs.slice(0, 60)}")`);
  }
  return { start, end: node.end, rhs };
}

/**
 * @returns {{ source: string, changed: boolean, rhs?: string }}
 */
export function guardAgentHostTopology(source, label) {
  if (!hasAgentHostTopology(source) || isAgentHostTopologyGuarded(source)) return { source, changed: false };
  const { start, end, rhs } = locateTopologyRhs(source, label);
  const wrapped = `(/*${TOPOLOGY_MARKER}*/globalThis.${TOPOLOGY_MARKER}?globalThis.${TOPOLOGY_MARKER}(${rhs}):${rhs})`;
  const out = source.slice(0, start) + wrapped + source.slice(end);
  // Local verification: re-parsing at the same position should exactly cover wrapped, and subsequent code (log calls) should be kept as is

  const verify = parseExpressionAt(out, start, `${label} (topology guarded)`, true);
  if (verify.end !== start + wrapped.length || verify.expression?.type !== 'ConditionalExpression') {
    throw new Error(`${label}: agent host topology guard verification failed`);
  }
  return { source: out, changed: true, rhs };
}
