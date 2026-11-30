/**
 * Release default resources to ~/.ccursor/ during Install

 *
 * Release content:

 *   - routes.json ← DEFAULT_ROUTES (mandatory override: whitelist compiled by developers, non-user data)

 *   - providers.json ← DEFAULT_PROVIDERS (keep-if-exists: User API Key cannot be lost)

 *   - models-catalog.json ← Copy from the assets that come with the installer (models.dev snapshot, forced overwriting)

 *
 * Reasons for forced coverage of routes.json:

 *   The redirect array is actively organized by us and users should not change it manually; each time you install, you will get the latest whitelist.

 *   Ensure that the methods/REST paths added and deleted in the new version can take effect immediately. User's byokMode / host / port preference

 *   Maintained by runtime toggle (toggleByokMode / settings panel), install is an explicit action, reset back to default is acceptable.

 *
 * byokMode automatically detects:

 *   Read Cursor's state.vscdb, if cursorAuth/accessToken does not exist or is onboarding

 *   Unfinished → byokMode: 0 (OFF), allows users to complete login/boot first and then manually enable BYOK.

 *   Logged in and booting completed → byokMode: 1 (ON), enter BYOK mode directly.

 */
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { homedir } from 'os';
import {
  MODELS_CATALOG_FILE_NAME,
  PROVIDERS_FILE_NAME,
  ROUTES_FILE_NAME,
  WEB_TOOLS_FILE_NAME,
  DEFAULT_PROVIDERS,
  DEFAULT_ROUTES,
  DEFAULT_WEB_TOOLS,
  BASE_REDIRECT,
  DEFAULT_REDIRECT,
} from './defaults.js';
import { CCURSOR_DIR } from './routes.js';

function getCursorStateDbPath() {
  const home = homedir();
  switch (process.platform) {
    case 'darwin':
      return join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    case 'win32':
      return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    case 'linux':
      return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    default:
      return join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
}

function detectByokMode(log) {
  const vscdb = getCursorStateDbPath();
  if (!existsSync(vscdb)) {
    log?.('  [detect] state.vscdb not found → byokMode: 0 (fresh Cursor)');
    return 0;
  }
  try {
    const query = "SELECT value FROM ItemTable WHERE key='cursorAuth/accessToken' LIMIT 1";
    const token = execFileSync('sqlite3', [vscdb, query], { encoding: 'utf-8', timeout: 5000 }).trim();
    if (!token || token.length < 10) {
      log?.('  [detect] no accessToken → byokMode: 0 (not logged in)');
      return 0;
    }
    const query2 = "SELECT value FROM ItemTable WHERE key='workbench.contrib.onboarding.browser.gettingStarted.contribution.ts.firsttime' LIMIT 1";
    const firsttime = execFileSync('sqlite3', [vscdb, query2], { encoding: 'utf-8', timeout: 5000 }).trim();
    if (firsttime === '' || firsttime === 'true') {
      log?.('  [detect] onboarding not completed → byokMode: 0');
      return 0;
    }
    log?.('  [detect] logged in + onboarding done → byokMode: 1');
    return 1;
  } catch (e) {
    log?.(`  [detect] sqlite3 failed: ${e.message} → byokMode: 1 (fallback)`);
    return 1;
  }
}

function release(filename, content, log, { force = false } = {}) {
  const dest = join(CCURSOR_DIR, filename);
  if (!force && existsSync(dest)) {
    log?.(`  ${filename} already exists, keep`);
    return false;
  }
  const existed = existsSync(dest);
  writeFileSync(dest, JSON.stringify(content, null, 2) + '\n', 'utf-8');
  log?.(`  ${filename} ${existed ? 'overwritten' : 'released'}`);
  return true;
}

// After packaging, __dirname points to the directory where cli.cjs is located (installer/dist/),

// Store models-catalog.json at the same level (copied when esbuild.js is built).

// When running directly from src/ in development mode, fallback to src/../assets/

function resolveAssetPath(filename) {
  const candidates = [
    join(__dirname, filename),                  // bundled: dist/<file>
    join(__dirname, '..', 'assets', filename),  // dev: src/../assets/<file>
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function copyAsset(filename, log, { force = false } = {}) {
  const dest = join(CCURSOR_DIR, filename);
  if (!force && existsSync(dest)) {
    log?.(`  ${filename} already exists, keep`);
    return false;
  }
  const src = resolveAssetPath(filename);
  if (!src) {
    log?.(`  ${filename} asset not bundled, skip`);
    return false;
  }
  const existed = existsSync(dest);
  copyFileSync(src, dest);
  const size = (readFileSync(dest).length / 1024).toFixed(1);
  log?.(`  ${filename} ${existed ? 'updated' : 'released'} (${size} KB)`);
  return true;
}

export function releaseDefaults(log) {
  log?.('[defaults] Releasing to ~/.ccursor/...');
  mkdirSync(CCURSOR_DIR, { recursive: true });

  const mode = detectByokMode(log);
  const routes = {
    ...DEFAULT_ROUTES,
    byokMode: mode,
    redirect: mode ? [...DEFAULT_REDIRECT] : [...BASE_REDIRECT],
  };
  release(ROUTES_FILE_NAME, routes, log, { force: true });
  release(PROVIDERS_FILE_NAME, DEFAULT_PROVIDERS, log);
  release(WEB_TOOLS_FILE_NAME, DEFAULT_WEB_TOOLS, log);
  copyAsset(MODELS_CATALOG_FILE_NAME, log, { force: true });

  log?.('[defaults] Done');
}
