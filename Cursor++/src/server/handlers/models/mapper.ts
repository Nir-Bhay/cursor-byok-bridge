/**
 * Model mapper — based on providersStore inverted index

 *
 * Input: modelName when the client initiates the request (from ModelDetails.modelName or chat request)

 * Output: ResolvedModel { provider, model, apiModel, thinking, context... }

 *
 * Hit failed:

 *   ModelId not registered in providers.json directly throws ModelNotFoundError,

 *   Translated by the upstream handler into a client-visible "model not found" error response —

 *   Never silently fallback to anthropic to trigger error requests to prevent callers from mistakenly thinking that the model is available.

 *
 *   No prefix inference is done - users must register the model themselves in ~/.ccursor/providers.json.

 */
import type { ProviderEntry, ProviderModel, ProviderType, ThinkingLevel } from '../../data/defaults'
import { lookupModel } from '../../config/providersStore'
import { logger } from '../../logger'
import { resolveRequestedModelId } from './requestedModelId'

export class ModelNotFoundError extends Error {
  readonly code = 'MODEL_NOT_FOUND'
  readonly modelId: string
  constructor(modelId: string) {
    super(`Model "${modelId}" not found in ~/.ccursor/providers.json — please add it first.`)
    this.name = 'ModelNotFoundError'
    this.modelId = modelId
  }
}

export interface ModelContextMetadata {
  contextTokenLimit: number
}

export interface ResolvedModel extends ModelContextMetadata {
  provider: ProviderType
  providerEntry: ProviderEntry | null
  apiModel: string
  thinking: boolean
  thinkingLevel?: ThinkingLevel
  thinkingBudgetTokens?: number
  maxOutputTokens: number
  /** Do not send max_output_tokens to LLM (openai-responses only) */

  noMaxTokens?: boolean
  serviceTier?: 'priority'
  anthropicBetas?: string[]
}

// The provider-level default contextTokenLimit is no longer provided - the user must fill it in explicitly on the ProviderModel.

// If it is not filled in, it will fallback to 0, and the context progress bar of Cursor UI will display 0/0 to prompt the user to configure.

const UNSET_CONTEXT_LIMIT = 0

/**
 * Main entrance: modelId → ResolvedModel

 *
 * If it is not registered, a ModelNotFoundError will be thrown directly without prefix guessing or fallback to anthropic.

 * The upstream handler should capture this error in try/catch and construct the corresponding client error response.

 */
export function resolveModel(modelId: string): ResolvedModel {
  // Client placeholder name ("default" / "auto" / empty) → providers.json Default model.

  // The specific ID is searched as it is without prefix inference.

  const effectiveModelId = resolveRequestedModelId(modelId)
  const hit = lookupModel(effectiveModelId)
  if (!hit) {
    logger.warn({ modelId, effectiveModelId }, '[MODEL] not found in providers.json — rejecting request')
    throw new ModelNotFoundError(modelId)
  }
  return {
    provider: hit.provider.type,
    providerEntry: hit.provider,
    apiModel: hit.model.apiModel,
    thinking: hit.model.thinking,
    thinkingLevel: hit.model.thinkingLevel,
    thinkingBudgetTokens: hit.model.thinkingBudgetTokens,
    maxOutputTokens: hit.model.maxOutputTokens ?? 8192,
    ...(hit.model.noMaxTokens ? { noMaxTokens: true } : {}),
    ...(hit.model.fastMode && hit.provider.type !== 'anthropic' ? { serviceTier: 'priority' as const } : {}),
    ...(hit.provider.type === 'anthropic' ? (() => {
      const betas: string[] = []
      if ((hit.model.contextTokenLimit ?? 0) >= 1_000_000) betas.push('context-1m-2025-08-07')
      if (hit.model.fastMode) betas.push('fast-mode-2026-02-01')
      return betas.length > 0 ? { anthropicBetas: betas } : {}
    })() : {}),
    ...inferModelContextMetadata(modelId, hit.provider.type, hit.model),
  }
}

export function inferModelContextMetadata(
  modelId: string,
  _provider: ProviderType,
  entry?: Partial<ProviderModel>,
): ModelContextMetadata {
  const contextTokenLimit = entry?.contextTokenLimit ?? UNSET_CONTEXT_LIMIT
  if (contextTokenLimit === UNSET_CONTEXT_LIMIT && entry) {
    logger.warn({ modelId }, '[MODEL] contextTokenLimit not set — progress bar will be inaccurate')
  }

  return { contextTokenLimit }
}
