#!/usr/bin/env node
/**
 * Build vsix and copy to installer/vsix/

 *
 * Build from the Cursor++ project directory:

 *   1. Clear the old and new vsix (Cursor++/ and installer/vsix/)

 *   2. pnpm run package (check-types + lint + esbuild)
 *   3. pnpm exec vsce package
 *   4. Copy .vsix to installer/vsix/

 *
 * The default extension root is ../Cursor++.

 * When using worktree testing, you can override it through environment variables:

 *   CURSOR2PLUS_EXTENSION_ROOT=../Cursor++-client-fs-edit-runtime npm run build:all
 */
import { execSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const installerRoot = join(__dirname, '..');
const defaultExtensionRoot = join(installerRoot, '..', 'Cursor++');
const extensionRootEnv = process.env.CURSOR2PLUS_EXTENSION_ROOT || process.env.CURSORPP_EXTENSION_ROOT;
const extensionRoot = extensionRootEnv
  ? (isAbsolute(extensionRootEnv) ? extensionRootEnv : resolve(installerRoot, extensionRootEnv))
  : defaultExtensionRoot;
const vsixDir = join(installerRoot, 'vsix');

// Clear old vsix to avoid interference from residual files

function clearVsix(dir) {
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter(f => f.endsWith('.vsix'))) {
    unlinkSync(join(dir, f));
  }
}
clearVsix(extensionRoot);
clearVsix(vsixDir);

console.log(`[build] Building Cursor++ extension from: ${extensionRoot}`);
if (!existsSync(join(extensionRoot, 'package.json'))) {
  throw new Error(`Invalid extension root: ${extensionRoot} (package.json not found)`);
}
execSync('pnpm run vsix', { cwd: extensionRoot, stdio: 'inherit' });

// Find the generated vsix (at this time Cursor++/ may only have the copy you just typed)

const vsixFiles = readdirSync(extensionRoot).filter(f => f.endsWith('.vsix'));
if (vsixFiles.length === 0) throw new Error('No .vsix file generated');

mkdirSync(vsixDir, { recursive: true });

const src = join(extensionRoot, vsixFiles[0]);
const dest = join(vsixDir, vsixFiles[0]);
copyFileSync(src, dest);

console.log(`[build] Copied: ${vsixFiles[0]} → vsix/`);
console.log('[build] Done');
