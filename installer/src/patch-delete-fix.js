/**
 * Workbench Delete Fix — AST-based (two injections)

 *
 * Injection 1: deleteComposer canonical storage remove

 *   In archiveDeletedDraftHeaderInCanonicalStorage call with

 *   injected between unlistComposer, for non-draft sessions directly from canonical

 *   storage removes the header to prevent saveComposers() UNION merge resurrection.

 *
 * Injection 2: _q_ initializes self-healing filtering

 *   After v.allComposers = kDt(h, v.allComposers),

 *   Filter selectedComposerIds for ghost IDs that are not present in allComposers.

 *   Even if selectedComposerIds (workspace scope) remains with deleted IDs,

 *   It will also be automatically cleaned up at startup to prevent ghost tabs from displaying.

 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

const PATCH_MARKER = '/*BYOK-DELETE-FIX*/';
const HEAL_MARKER = '/*BYOK-GHOST-HEAL*/';
const ARCHIVE_FN = 'archiveDeletedDraftHeaderInCanonicalStorage';

export function patchDeleteFix(paths, log) {
  log?.('[delete-fix] Patching...');

  if (!existsSync(paths.workbenchJs)) throw new Error(`Not found: ${paths.workbenchJs}`);

  let wbCode = readFileSync(paths.workbenchJs, 'utf-8');
  if (wbCode.includes(PATCH_MARKER) && wbCode.includes(HEAL_MARKER)) {
    log?.('  delete-fix already applied');
    log?.('[delete-fix] Done');
    return;
  }

  // ── Step 1: Locate archiveDeletedDraftHeaderInCanonicalStorage function body ──

  const fnStart = wbCode.indexOf(ARCHIVE_FN + '(e){');
  if (fnStart === -1) throw new Error(`Cannot find ${ARCHIVE_FN} in workbench`);

  let braceDepth = 0, bodyStart = -1, bodyEnd = -1;
  for (let i = wbCode.indexOf('{', fnStart); i < wbCode.length; i++) {
    if (wbCode[i] === '{') { if (braceDepth === 0) bodyStart = i; braceDepth++; }
    if (wbCode[i] === '}') { braceDepth--; if (braceDepth === 0) { bodyEnd = i + 1; break; } }
  }
  if (bodyEnd === -1) throw new Error(`Cannot extract ${ARCHIVE_FN} body (unbalanced braces)`);

  const fnBody = wbCode.slice(bodyStart, bodyEnd);
  log?.(`  Found ${ARCHIVE_FN} (${fnBody.length} chars)`);

  // ── Step 2: AST parses and extracts compressed variable names ──

  const ast = acorn.parse(`(function(e)${fnBody})`, { ecmaVersion: 'latest', sourceType: 'script' });

  let fnParseHeaders = null, varHeadersKey = null, fnSerialize = null;

  walk.simple(ast, {
    CallExpression(node) {
      const c = node.callee;
      // this._storageService.store(KEY, SERIALIZE(...), -1, 1)
      if (c.type === 'MemberExpression'
          && c.property?.name === 'store'
          && c.object?.type === 'MemberExpression'
          && c.object.property?.name === '_storageService') {
        if (node.arguments.length >= 2 && node.arguments[0].type === 'Identifier')
          varHeadersKey = varHeadersKey || node.arguments[0].name;
        if (node.arguments.length >= 2 && node.arguments[1].type === 'CallExpression' && node.arguments[1].callee.type === 'Identifier')
          fnSerialize = fnSerialize || node.arguments[1].callee.name;
      }
      // <fn>(this._storageService.get(KEY, -1))
      if (c.type === 'Identifier' && node.arguments.length === 1 && node.arguments[0].type === 'CallExpression') {
        const inner = node.arguments[0];
        if (inner.callee?.type === 'MemberExpression'
            && inner.callee.property?.name === 'get'
            && inner.callee.object?.type === 'MemberExpression'
            && inner.callee.object.property?.name === '_storageService') {
          fnParseHeaders = fnParseHeaders || c.name;
          if (inner.arguments.length >= 1 && inner.arguments[0].type === 'Identifier')
            varHeadersKey = varHeadersKey || inner.arguments[0].name;
        }
      }
    },
  });

  if (!fnParseHeaders || !varHeadersKey || !fnSerialize) {
    throw new Error(`AST extraction incomplete: parseHeaders=${fnParseHeaders}, headersKey=${varHeadersKey}, serialize=${fnSerialize}`);
  }
  log?.(`  AST symbols: parseHeaders=${fnParseHeaders}, headersKey=${varHeadersKey}, serialize=${fnSerialize}`);

  // ── Step 3: Locate the injection anchor point ──

  const deleteAnchor = `${ARCHIVE_FN}(a),this.unlistComposer_DO_NOT_CALL_UNLESS_YOU_KNOW_WHAT_YOURE_DOING(e)`;
  if (!wbCode.includes(deleteAnchor)) throw new Error('Delete anchor pattern not found in workbench');

  // ── Step 4: Construct the injection expression (must be expression, not statement) ──

  const injectedCode = [
    PATCH_MARKER,
    `(a&&a.isDraft!==!0&&!this._environmentService.isGlass&&`,
      `((_h=>`,
        `this._storageService.store(${varHeadersKey},${fnSerialize}(_h.filter(_x=>_x.composerId!==e)),-1,1)`,
      `)`,
      `(${fnParseHeaders}(this._storageService.get(${varHeadersKey},-1)))))`,
  ].join('');

  // AST verifies that the injected code is a legal expression

  try {
    acorn.parse(`(${injectedCode})`, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (e) {
    throw new Error(`Injected code is not a valid expression: ${e.message}`);
  }
  log?.(`  Injection validated (${injectedCode.length} chars)`);

  // ── Step 5: Inject 1 — deleteComposer canonical remove ──

  if (!wbCode.includes(PATCH_MARKER)) {
    createBackup(paths.workbenchJs, 'delete-fix', log);
    wbCode = wbCode.replace(
      deleteAnchor,
      `${ARCHIVE_FN}(a),${injectedCode},this.unlistComposer_DO_NOT_CALL_UNLESS_YOU_KNOW_WHAT_YOURE_DOING(e)`,
    );
    log?.('  Injected: deleteComposer canonical removal');
  }

  // ── Step 6: Inject 2 — _q_ initializes self-healing, filters ghosts in selectedComposerIds ──

  //
  // Anchor point: v.allComposers=kDt(h,v.allComposers),v.selectedComposerIds.length===0

  // kDt cannot be obtained directly by AST Step 2 (in a different function), but we can pass

  // String pattern positioning: ",v.selectedComposerIds" immediately following the ".allComposers=" assignment

  //
  // Injection: Insert filter expression between kDt assignment and selectedComposerIds check

  if (!wbCode.includes(HEAL_MARKER)) {
    const healAnchor = findHealAnchor(wbCode);
    if (healAnchor) {
      const vn = healAnchor.varName;
      // _q_(n, e, t, ...) — n is storageService

      // Self-healing logic:

      //   1. Filter selectedComposerIds / lastFocusedComposerIds for ghost IDs that are not in allComposers

      //   2. If ghosts are filtered out, delete embeddedAuxBarEditor.state (VS Code will rebuild from selectedComposerIds)

      //      — Override Layer 4 (ghost references in VS Code editor layout serialization)

      const healExpr = [
        `${HEAL_MARKER}(()=>{`,
          `const _ids=new Set(${vn}.allComposers.map(_c=>_c.composerId));`,
          `const _b=${vn}.selectedComposerIds.length;`,
          `${vn}.selectedComposerIds=${vn}.selectedComposerIds.filter(_id=>_ids.has(_id));`,
          `${vn}.lastFocusedComposerIds=(${vn}.lastFocusedComposerIds||[]).filter(_id=>_ids.has(_id));`,
          `if(${vn}.selectedComposerIds.length<_b){`,
            `try{n.remove("workbench.parts.embeddedAuxBarEditor.state",1)}catch(_e){}`,
          `}`,
        `})()`,
      ].join('');

      try {
        acorn.parse(`(${healExpr})`, { ecmaVersion: 'latest', sourceType: 'script' });
      } catch (e) {
        throw new Error(`Ghost-heal code is not valid: ${e.message}`);
      }

      // Insert healExpr + comma after comma

      wbCode = wbCode.slice(0, healAnchor.insertPos) + healExpr + ',' + wbCode.slice(healAnchor.insertPos);
      log?.(`  Injected: _q_ ghost-heal filter (var=${vn}, ${healExpr.length} chars)`);
    } else {
      log?.('  WARNING: _q_ heal anchor not found, skipping ghost-heal');
    }
  }

  writeFileSync(paths.workbenchJs, wbCode);
  updateChecksums(paths, [paths.workbenchJs], 'delete-fix', log);

  log?.('[delete-fix] Done');
}

/**
 * The AST pinpoints the injection point in the _q_ initialization function.

 *
 * Scan the entire AST looking for adjacent patterns in a SequenceExpression:

 *   [0] AssignmentExpression: ?.allComposers = <merge>(?, ?.allComposers)
 *   [1] LogicalExpression: ?.selectedComposerIds.length === 0 && ...
 *
 * Returns the ending position of [0] and the starting position of [1] for inserting code at commas.

 */
/**
 * The AST pinpoints the self-healing injection point in the _q_ initialization function.

 *
 * Search in workbench:

 *   VAR.allComposers = MERGE(h, VAR.allComposers), VAR.selectedComposerIds.length === 0
 *
 * Parse the assignment expression before the comma to verify the AST structure and extract the compressed variable name.

 */
function findHealAnchor(source) {
  const needle = '.selectedComposerIds.length===0';
  let searchFrom = 0;

  while (true) {
    const idx = source.indexOf(needle, searchFrom);
    if (idx === -1) return null;
    searchFrom = idx + 1;

    // The needle should be preceded by "VAR" — extract the variable name

    let varEnd = idx;
    let varStart = varEnd - 1;
    while (varStart >= 0 && /[a-zA-Z0-9_$]/.test(source[varStart])) varStart--;
    varStart++;
    const varAfterComma = source.slice(varStart, varEnd);
    if (!varAfterComma) continue;

    // varAfterComma should be preceded by a comma

    const commaPos = varStart - 1;
    if (commaPos < 0 || source[commaPos] !== ',') continue;

    // The comma should be preceded by ".allComposers)" — confirms the end of the kDt assignment

    const lookback = source.slice(Math.max(0, commaPos - 200), commaPos + 1);
    if (!lookback.includes('.allComposers)')) continue;

    // Look forward to "VAR.allComposers=" to confirm the assignment target

    const assignNeedle = varAfterComma + '.allComposers=';
    const assignIdx = source.lastIndexOf(assignNeedle, commaPos);
    if (assignIdx === -1 || commaPos - assignIdx > 200) continue;

    // AST verification: extract assignment expression fragments

    const snippet = source.slice(assignIdx, commaPos);
    let validated = false;
    try {
      const ast = acorn.parse(`(${snippet})`, { ecmaVersion: 'latest', sourceType: 'script' });
      const expr = ast.body[0]?.expression;
      if (expr?.type === 'AssignmentExpression'
          && expr.left?.property?.name === 'allComposers'
          && expr.right?.type === 'CallExpression') {
        validated = true;
      }
    } catch { /* not parseable */ }

    if (!validated) continue;

    return {
      insertPos: commaPos + 1,
      varName: varAfterComma,
    };
  }
}

export function isDeleteFixApplied(paths) {
  if (!existsSync(paths.workbenchJs)) return false;
  const code = readFileSync(paths.workbenchJs, 'utf-8');
  return code.includes(PATCH_MARKER) && code.includes(HEAL_MARKER);
}
