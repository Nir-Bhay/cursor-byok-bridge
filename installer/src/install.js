/**
 * ccursor install — complete installation process

 *
 * Order:

 *   0. Locate the Cursor installation directory + preflight

 *   1. Release the default configuration to ~/.ccursor/

 *   2. Install extensions/cursor2plus/

 *   3. Inject renderer hook (workbench.js)

 *   4. Inject always-local interception + signature bypass + priority loading (extensionHostProcess.js)

 *   5. Inject cursor-agent-host independent HTTP/1.1 transport to intercept and disable WebSocket

 *   6. Cursor 3.9+ always-local singleton BYOK router + HTTP/1.1 proxy patch

 *   7. KaTeX CSS link patch (workbench.html)

 *   8. Prompt to restart

 */
import { existsSync, readFileSync } from 'fs';
import { findCursorPathsDetailed, formatDiagnostic } from './detect.js';
import { installExtension, isExtensionInstalled } from './extension-embed.js';
import { hasBackup } from './backup.js';
import { isInjectCurrent, isInjectPatched, patchInject } from './patch-inject.js';
import { inspectAlwaysLocalPatch, patchAlwaysLocal } from './patch-always-local.js';
import { getAgentHostBackupTargets, isAgentHostPatched, patchAgentHost } from './patch-agent-host.js';
import { patchKatex } from './patch-katex.js';
import { patchProxy39, needsProxy39Patch, isProxy39Patched } from './patch-proxy-39.js';
// delete-fix removed — 3.2.11 native tombstoneDeletedComposer overridden

import { releaseDefaults } from './release-defaults.js';

const ok = msg => console.log(`\x1b[32m[OK]\x1b[0m ${msg}`);
const info = msg => console.log(`\x1b[34m[>]\x1b[0m ${msg}`);
const warn = msg => console.log(`\x1b[33m[!]\x1b[0m ${msg}`);
const fail = msg => console.log(`\x1b[31m[X]\x1b[0m ${msg}`);

export async function install() {
  info('Cursor++ BYOK Installer');
  console.log('');

  // 0. Positioning + Preflight

  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    fail('Cursor installation not found');
    console.log('');
    console.log(formatDiagnostic(diagnostic));
    console.log('');
    throw new Error('Cursor installation not found');
  }
  info(`Cursor: ${paths.appRoot}`);
  info(`Version: ${paths.cursorVersion}${paths.hasGlass ? ' (glass)' : ''}`);

  const extInstalled = isExtensionInstalled(paths);
  const desktopCode = existsSync(paths.workbenchJs) ? readFileSync(paths.workbenchJs, 'utf-8') : null;
  const glassCode = existsSync(paths.glassJs) ? readFileSync(paths.glassJs, 'utf-8') : null;
  const desktopPatched = desktopCode !== null && isInjectCurrent(desktopCode);
  const glassPatched = glassCode === null || isInjectCurrent(glassCode);
  const hookInjected = desktopPatched && glassPatched;
  // The hook injected by the old version of ccursor (the revision number is too old) cannot be upgraded in place: prompt to update before changing any files

  const hookOutdated = [desktopCode, glassCode].some(code => code !== null && isInjectPatched(code) && !isInjectCurrent(code));
  const alPatched = inspectAlwaysLocalPatch(paths).fullyPatched;
  const agentHostPatched = isAgentHostPatched(paths);
  const proxy39Ok = !needsProxy39Patch(paths) || isProxy39Patched(paths);
  const agentHostBackups = getAgentHostBackupTargets(paths).some(file => hasBackup(file, 'agent-host'));
  const hasBackups = hasBackup(paths.workbenchJs) || hasBackup(paths.glassJs) || hasBackup(paths.alwaysLocalMain)
    || hasBackup(paths.alwaysLocalSingletonJs) || hasBackup(paths.extensionHostJs) || agentHostBackups;

  if (hookOutdated) {
    warn('Renderer hook was installed by an older ccursor and must be refreshed');
    warn('Run "ccursor update" to upgrade (uninstall + reinstall, restoring pristine files first)');
    return;
  }

  if (extInstalled && hookInjected && alPatched && agentHostPatched && proxy39Ok) {
    ok('Already fully installed');
    info('To reinstall, run "ccursor uninstall" first');
    return;
  }

  if (hasBackups && !extInstalled) {
    warn('Found backup files from a previous installation');
    warn('Run "ccursor uninstall" to clean up before reinstalling');
    return;
  }

  console.log('');

  // 1. Release the default configuration to ~/.ccursor/ (respect existing user files)

  releaseDefaults(info);

  // 2. Install extensions

  installExtension(paths, info);

  // 3. Inject renderer hook
  patchInject(paths, info);

  // 4. Always-local + sig bypass
  patchAlwaysLocal(paths, info);

  // 5. Independent Agent Host transport (3.13+)
  patchAgentHost(paths, info);

  // 6. Cursor 3.9+ always-local singleton BYOK router + HTTP/1.1 proxy sync
  patchProxy39(paths, info);

  // 7. KaTeX CSS link (workbench.html + checksum)
  patchKatex(paths, info);

  console.log('');
  ok('Installation complete!');
  warn('Restart Cursor for changes to take effect.');
  info('Uninstall: npx @cometix/ccursor uninstall');
}
