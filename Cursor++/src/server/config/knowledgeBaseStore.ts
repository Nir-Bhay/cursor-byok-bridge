/**
 * knowledge-base.json local CRUD

 *
 * Corresponds to the backend storage of Cursor client knowledgeBaseService.

 * The official server stores items in the user account cloud; BYOK uses local JSON instead.

 *
 * Data form:

 *   { items: [ { id, knowledge, title, createdAt, isGenerated } ] }
 *
 * Provide external list / add / update / remove, semantic alignment aiserver.v1.AiService

 * knowledgeBase{List,Add,Update,Remove} four endpoints.

 */
import { randomUUID } from 'node:crypto'
import { logger } from '../logger'
import { readJsonOrNull, withSerial, writeJsonAtomic } from './atomic'
import { getKnowledgeBaseFilePath } from './paths'

export interface KnowledgeItem {
  id: string
  knowledge: string
  title: string
  createdAt: string
  isGenerated: boolean
}

interface KnowledgeBaseFile {
  items: KnowledgeItem[]
}

function emptyFile(): KnowledgeBaseFile {
  return { items: [] }
}

function normalize(loaded: { items?: unknown } | null): KnowledgeBaseFile {
  if (!loaded || !Array.isArray(loaded.items))
    return emptyFile()
  const out: KnowledgeItem[] = []
  for (const raw of loaded.items) {
    if (!raw || typeof raw !== 'object')
      continue
    const it = raw as Partial<KnowledgeItem>
    out.push({
      id: typeof it.id === 'string' && it.id.length > 0 ? it.id : randomUUID(),
      knowledge: typeof it.knowledge === 'string' ? it.knowledge : '',
      title: typeof it.title === 'string' ? it.title : '[Untitled]',
      createdAt: typeof it.createdAt === 'string' ? it.createdAt : new Date().toISOString(),
      isGenerated: !!it.isGenerated,
    })
  }
  return { items: out }
}

/**
 * Read all items; returns empty array if file does not exist/is corrupted.

 *
 * Self-healing: If duplicate entries with identical content (title + knowledge) are detected,

 * Keep only the oldest copy and automatically clean files. This handles addKnowledgeItem

 * Historical duplicate data accumulated before idempotent.

 */
export function listKnowledgeItems(): KnowledgeItem[] {
  const path = getKnowledgeBaseFilePath()
  const file = normalize(readJsonOrNull<Partial<KnowledgeBaseFile>>(path))

  const seen = new Map<string, KnowledgeItem>()
  const deduped: KnowledgeItem[] = []
  let duplicateCount = 0

  for (const item of file.items) {
    const contentKey = `${item.title}\0${item.knowledge}`
    if (seen.has(contentKey)) {
      duplicateCount++
      continue
    }
    seen.set(contentKey, item)
    deduped.push(item)
  }

  if (duplicateCount > 0) {
    file.items = deduped
    writeJsonAtomic(path, file)
    logger.info({ removed: duplicateCount, remaining: deduped.length }, '[CFG] knowledge-base self-heal: deduplicated')
  }

  return deduped.slice()
}

/**
 * Append an item and return the newly generated id.

 *
 * Idempotence guarantee: If an item with exactly the same content (knowledge + title) already exists,

 * Returns existing item without appending. This aligns with the official server for maybeAddOldUserRules()

 * Deduplication behavior of waiting for repeated migration calls - the client will call it every time it starts

 * knowledgeBaseAdd("Migrated User Rules", personalContext),
 * The official cloud removes duplication through account-level unique constraints, and BYOK needs to do the same thing at the storage layer.

 */
export async function addKnowledgeItem(input: {
  knowledge: string
  title: string
  isGenerated?: boolean
}): Promise<KnowledgeItem> {
  const path = getKnowledgeBaseFilePath()
  return withSerial(path, () => {
    const file = normalize(readJsonOrNull<Partial<KnowledgeBaseFile>>(path))
    const titleNorm = input.title.trim() || '[Untitled]'
    const knowledgeNorm = input.knowledge

    // Idempotent: items with the same content are not created repeatedly

    const existing = file.items.find(
      it => it.title === titleNorm && it.knowledge === knowledgeNorm,
    )
    if (existing) {
      logger.info({ id: existing.id, title: existing.title }, '[CFG] knowledge-base item already exists (idempotent)')
      return existing
    }

    const item: KnowledgeItem = {
      id: randomUUID(),
      knowledge: knowledgeNorm,
      title: titleNorm,
      createdAt: new Date().toISOString(),
      isGenerated: !!input.isGenerated,
    }
    file.items.unshift(item)
    writeJsonAtomic(path, file)
    logger.info({ id: item.id, title: item.title }, '[CFG] knowledge-base item added')
    return item
  })
}

/** Update knowledge + title by id. */

export async function updateKnowledgeItem(id: string, patch: { knowledge?: string, title?: string }): Promise<boolean> {
  const path = getKnowledgeBaseFilePath()
  return withSerial(path, () => {
    const file = normalize(readJsonOrNull<Partial<KnowledgeBaseFile>>(path))
    const idx = file.items.findIndex(it => it.id === id)
    if (idx < 0)
      return false
    if (typeof patch.knowledge === 'string')
      file.items[idx].knowledge = patch.knowledge
    if (typeof patch.title === 'string')
      file.items[idx].title = patch.title.trim() || '[Untitled]'
    writeJsonAtomic(path, file)
    logger.info({ id }, '[CFG] knowledge-base item updated')
    return true
  })
}

/** Delete by id and return whether it is hit. */

export async function removeKnowledgeItem(id: string): Promise<boolean> {
  const path = getKnowledgeBaseFilePath()
  return withSerial(path, () => {
    const file = normalize(readJsonOrNull<Partial<KnowledgeBaseFile>>(path))
    const before = file.items.length
    file.items = file.items.filter(it => it.id !== id)
    if (file.items.length === before)
      return false
    writeJsonAtomic(path, file)
    logger.info({ id }, '[CFG] knowledge-base item removed')
    return true
  })
}
