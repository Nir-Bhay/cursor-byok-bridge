/**
 * routes.json loading + path resolution

 *
 * Defaults are defined in ./defaults.js (shared with the extension server).

 * This module only does reading and releasing, and the server side has a complete single-item atomic write implementation.

 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { CCURSOR_DIR_NAME, ROUTES_FILE_NAME, DEFAULT_ROUTES } from './defaults.js';

export const CCURSOR_DIR = join(homedir(), CCURSOR_DIR_NAME);
export const ROUTES_PATH = join(CCURSOR_DIR, ROUTES_FILE_NAME);

/**
 * Loading routes.json — returns built-in defaults if not present or corrupted.

 * Files are not automatically written here; the first release is handled uniformly by the install process.

 */
export function loadRoutes() {
  if (!existsSync(ROUTES_PATH)) return cloneDefaults();
  try {
    const parsed = JSON.parse(readFileSync(ROUTES_PATH, 'utf-8'));
    return mergeWithDefaults(parsed);
  } catch {
    return cloneDefaults();
  }
}

function cloneDefaults() {
  return JSON.parse(JSON.stringify(DEFAULT_ROUTES));
}

function mergeWithDefaults(loaded) {
  const fallback = cloneDefaults();
  if (!loaded || typeof loaded !== 'object') return fallback;
  return {
    $schemaVersion: loaded.$schemaVersion ?? fallback.$schemaVersion,
    server: {
      host: loaded.server?.host ?? fallback.server.host,
      port: loaded.server?.port ?? fallback.server.port,
    },
    collector: {
      host: loaded.collector?.host ?? fallback.collector.host,
      port: loaded.collector?.port ?? fallback.collector.port,
    },
    redirect: Array.isArray(loaded.redirect) && loaded.redirect.length > 0
      ? loaded.redirect.slice()
      : fallback.redirect,
  };
}
