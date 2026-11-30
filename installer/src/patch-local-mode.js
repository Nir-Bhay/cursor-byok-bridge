/**
 * Local Mode Patcher — Standalone patch

 *
 * Flip the Cursor built-in buildFlags.localMode compilation flag:

 *   localMode:!1 → localMode:!0
 *
 * Build artifacts that affect all processes:

 *   - main.js (main process: Sentry/update URL)

 *   - workbench.desktop.main.js (Editor Window: Agent Run/Model/Telemetry/UI)

 *   - workbench.glass.main.js (Agent Window: Same as above)

 *   - extensionHostProcess.js (EHP: agentExecProvider.runLocalAgent)
 *   - alwaysLocalSingletonMain.js (utility process: compile flag reference)

 *
 * After enabling, Cursor enters Local Agent mode:

 *   - Agent runs the agentExecProvider in the extension host and directly calls the LLM API

 *   - The model list is read from storage.localProviderModelIds

 *   - Settings UI displays Local Agent Configuration Modal

 *   - Configured via CURSOR_LOCAL_AGENT_BASE_URL / CURSOR_LOCAL_AGENT_API_KEY environment variables

 *   - Or configure through the Base URL + API Key input box of Settings UI

 *
 * This patch is independent of the inject/always-local/katex patch pipeline:

 *   - Use separate backup tag 'local-mode'

 *   - Can be installed/uninstalled separately

 *   - Does not affect BYOK Server's ConnectRPC proxy solution

 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';

const TAG = 'local-mode';
const PATTERN = 'localMode:!1';
const REPLACEMENT = 'localMode:!0';

const TARGET_FILES = [
  'out/main.js',
  'out/vs/workbench/workbench.desktop.main.js',
  'out/vs/workbench/workbench.glass.main.js',
  'out/vs/workbench/api/node/extensionHostProcess.js',
  'out/vs/code/electron-utility/alwaysLocalSingleton/alwaysLocalSingletonMain.js',
];

export function patchLocalMode(paths, log) {
  log?.('[local-mode] Patching buildFlags.localMode...');

  let patched = 0;
  const modifiedFiles = [];

  for (const rel of TARGET_FILES) {
    const filePath = join(paths.appRoot, rel);
    if (!existsSync(filePath)) {
      log?.(`  [local-mode] ${rel}: not found, skipping`);
      continue;
    }

    const code = readFileSync(filePath, 'utf-8');
    if (code.includes(REPLACEMENT)) {
      log?.(`  [local-mode] ${rel}: already patched`);
      patched++;
      continue;
    }
    if (!code.includes(PATTERN)) {
      log?.(`  [local-mode] ${rel}: pattern not found, skipping`);
      continue;
    }

    createBackup(filePath, TAG, log);
    writeFileSync(filePath, code.replace(PATTERN, REPLACEMENT));
    modifiedFiles.push(filePath);
    patched++;
    log?.(`  [local-mode] ${rel}: patched`);
  }

  if (modifiedFiles.length > 0) {
    updateChecksums(paths, modifiedFiles, TAG, log);
  }

  log?.(`[local-mode] Done (${patched}/${TARGET_FILES.length} files)`);
  return patched;
}

export function isLocalModePatched(paths) {
  const mainJs = join(paths.appRoot, TARGET_FILES[0]);
  if (!existsSync(mainJs)) return false;
  return readFileSync(mainJs, 'utf-8').includes(REPLACEMENT);
}
