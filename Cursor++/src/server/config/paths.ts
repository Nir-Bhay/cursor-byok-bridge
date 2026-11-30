/**
 * The absolute path of each resource file in the ~/.ccursor directory

 *
 * Single source: All store / db / installer take paths from here to avoid scattered hardcoding.

 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CCURSOR_DIR_NAME, DB_FILE_NAME, KNOWLEDGE_BASE_FILE_NAME, MANAGED_SKILLS_FILE_NAME, MODELS_CATALOG_FILE_NAME, PROVIDERS_FILE_NAME, ROUTES_FILE_NAME, WEB_TOOLS_FILE_NAME } from '../data/defaults'

export function getCcursorDir(): string {
  return join(homedir(), CCURSOR_DIR_NAME)
}

export function getRoutesFilePath(): string {
  return join(getCcursorDir(), ROUTES_FILE_NAME)
}

export function getProvidersFilePath(): string {
  return join(getCcursorDir(), PROVIDERS_FILE_NAME)
}

export function getDatabaseFilePath(): string {
  return join(getCcursorDir(), DB_FILE_NAME)
}

/**
 * KnowledgeBase items persistence path.

 * Corresponds to "User Rules" (client knowledgeBaseService.items) in the Cursor settings page.

 * The BYOK server acts as the official server. It needs to store items by itself and merge them into rules when requested by the Agent.

 */
export function getKnowledgeBaseFilePath(): string {
  return join(getCcursorDir(), KNOWLEDGE_BASE_FILE_NAME)
}

/**
 * models.dev snapshot path (released by installer).

 * The UI side loads this file to do auto-completion + default value filling in the "Add Model" panel.

 */
export function getModelsCatalogFilePath(): string {
  return join(getCcursorDir(), MODELS_CATALOG_FILE_NAME)
}

export function getWebToolsFilePath(): string {
  return join(getCcursorDir(), WEB_TOOLS_FILE_NAME)
}

export function getManagedSkillsFilePath(): string {
  return join(getCcursorDir(), MANAGED_SKILLS_FILE_NAME)
}

/** Log directory ~/.ccursor/logs */

export function getLogsDir(): string {
  return join(getCcursorDir(), 'logs')
}

/**
 * Each window has an independent log file to avoid concurrent writing conflicts among multiple instances.

 *   windowId comes from [N-M] in VSCODE_PROCESS_TITLE,

 *   workspace comes from vscode.workspace.name (use 'no-workspace' when there is no workspace).

 *
 * Example file names: "4-CometixCode.log" / "1-no-workspace.log"

 */
export function getSessionLogFilePath(windowId: number, workspaceName: string): string {
  const safeName = (workspaceName || 'no-workspace').replace(/[^\w.-]+/g, '_')
  return join(getLogsDir(), `${windowId}-${safeName}.log`)
}
