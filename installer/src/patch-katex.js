/**
 * KaTeX CSS link injection for Cursor 3.6–3.8 only
 *
 * 3.6 Build regression: KaTeX CSS dropped out of workbench.desktop.main.css,

 * The .katex-mathml layer causing formula rendering is visible (MathML plain text exposed) and font/layout is missing.

 * It is also missing after the introduction of glass CSS in 3.8. 3.9.16+ The official has re-entered the complete KaTeX rules

 * desktop/glass CSS, fonts fall to out/media/, this patch is no longer needed.

 *
 * Version range (local measurement):

 *   < 3.6 — workbench CSS already includes KaTeX, skip

 *   3.6–3.8.x — CSS is broken, needs patching

 *   ≥ 3.9 — official fix, skip

 *
 * Fix: Add a <link> to workbench.html to reference the existing katex.min.css in extensions/markdown-math.

 * The relative path of the url (fonts/...) of the CSS file naturally points to fonts/ in the same directory, and no additional copying of the fonts is required.

 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

const KATEX_LINK = '<link rel="stylesheet" href="../../../../../extensions/markdown-math/notebook-out/katex.min.css">';
const MARKER = 'katex.min.css';

function parseSemver(v) {
  const [major = 0, minor = 0, patch = 0] = String(v || '0.0.0').split('.').map(n => Number(n) || 0);
  return { major, minor, patch };
}

/**
 * Only 3.6.0 ≤ version < 3.9.0 requires the KaTeX CSS link patch.

 */
export function needsKatexPatch(paths) {
  const v = parseSemver(paths?.cursorVersion);
  if (v.major !== 3) return false;
  return v.minor >= 6 && v.minor < 9;
}

export function patchKatex(paths, log) {
  if (!needsKatexPatch(paths)) {
    const v = paths?.cursorVersion || '?';
    log?.(`[katex] Cursor ${v} outside 3.6–3.8 range, skipping (official KaTeX CSS present or not yet regressed)`);
    return false;
  }

  const htmlPath = `${paths.appRoot}/out/vs/code/electron-sandbox/workbench/workbench.html`;
  if (!existsSync(htmlPath)) {
    log?.('[katex] WARNING: workbench.html not found, skipping');
    return false;
  }
  const katexCssPath = `${paths.appRoot}/extensions/markdown-math/notebook-out/katex.min.css`;
  if (!existsSync(katexCssPath)) {
    log?.('[katex] WARNING: katex.min.css not found, skipping');
    return false;
  }

  let html = readFileSync(htmlPath, 'utf-8');
  if (html.includes(MARKER)) {
    log?.('[katex] already linked');
    return false;
  }

  // 1. Backup
  createBackup(htmlPath, 'katex', log);

  // 2. Inject <link> — immediately after the workbench CSS link

  const needle = 'workbench.desktop.main.css">';
  const idx = html.indexOf(needle);
  if (idx === -1) {
    log?.('[katex] WARNING: workbench CSS link not found in HTML, appending to <head>');
    html = html.replace('</head>', `\t\t${KATEX_LINK}\n\t</head>`);
  } else {
    html = html.slice(0, idx + needle.length) + '\n\t\t' + KATEX_LINK + html.slice(idx + needle.length);
  }
  writeFileSync(htmlPath, html, 'utf-8');
  log?.('[katex] linked katex.min.css in workbench.html');

  // 3. Checksum
  updateChecksums(paths, [htmlPath], 'katex', log);

  log?.('[katex] Done');
  return true;
}
