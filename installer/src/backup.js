/**
 * Backup and recovery - scope independent by tag

 *
 * Each patch step uses its own tag (e.g. 'inject' / 'always-local'),

 * The same file can have multiple backups with different tags at the same time without interfering with each other.

 *
 * Naming: <filePath>.backup-byok-<tag>-<iso-ts>

 *
 * Reverse order recovery example (take product.json as an example):

 *   install order: inject → always-local

 *   Separate backups:

 *     product.json.backup-byok-inject-<ts1> (original clean version)

 *     product.json.backup-byok-always-local-<ts2> (injected version only)

 *   uninstall reverse order:

 *     1. restore tag=always-local → product.json returns to "inject only" state

 *     2. restore tag=inject → product.json back to completely original state

 */
import { copyFileSync, existsSync, readdirSync, renameSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';

const PREFIX = 'backup-byok';

function backupNamePattern(base, tag) {
  // Matches <base>.backup-byok-<tag>-<ts>

  return `${base}.${PREFIX}-${tag}-`;
}

function listBackups(dir, base, tag) {
  if (!existsSync(dir)) return [];
  const prefix = backupNamePattern(base, tag);
  return readdirSync(dir).filter(f => f.startsWith(prefix)).sort();
}

export function createBackup(filePath, tag, log) {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const existing = listBackups(dir, base, tag);
  if (existing.length > 0) {
    log?.(`  Backup exists: ${existing[0]}`);
    return join(dir, existing[0]);
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupPath = `${filePath}.${PREFIX}-${tag}-${ts}`;
  copyFileSync(filePath, backupPath);
  log?.(`  Backup [${tag}]: ${basename(backupPath)}`);
  return backupPath;
}

export function restoreBackup(filePath, tag, log) {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const backups = listBackups(dir, base, tag);

  if (backups.length === 0) {
    log?.(`  No [${tag}] backup for ${base}`);
    return false;
  }

  // When there are multiple copies of the same tag, the earliest one (closest to the original) is taken, and other redundant copies are deleted.

  const primary = backups[0];
  renameSync(join(dir, primary), filePath);
  for (let i = 1; i < backups.length; i++) {
    try {
      unlinkSync(join(dir, backups[i]));
    }
    catch {}
  }
  log?.(`  Restored [${tag}]: ${base}`);
  return true;
}

export function hasBackup(filePath, tag) {
  const dir = dirname(filePath);
  const base = basename(filePath);
  if (!existsSync(dir)) return false;
  if (tag) {
    return listBackups(dir, base, tag).length > 0;
  }
  // When tag is not specified, detect whether there are any byok backups

  return readdirSync(dir).some(f => f.startsWith(`${base}.${PREFIX}-`));
}
