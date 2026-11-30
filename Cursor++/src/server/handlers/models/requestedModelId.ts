/**
 * Client "default model" placeholder id resolution

 *
 * In some scenarios, the Cursor client will not send the specific model id, but will send the placeholder name:

 *   - The modelName saved when the session was created is still "default" (the default value for Auto/Routed views)

 *   - Agent Window new/old session, model selection never completed specific id

 *   - modelDetails.modelId in the request is default

 *
 * The official server has a routing layer that can reroute placeholder names to the real model; BYOK does not have this layer.

 * The placeholder name will fall directly into the reverse index of providers.json. If the hit fails, the performance is as follows:

 * "Model \"default\" not found in ~/.ccursor/providers.json" (Issue #34)。
 *
 * Therefore, the placeholder names are uniformly mapped to the default model in providers.json - with

 * The default model pushed to Composer / Cmd+K by AiService.getDefaultModel is the same selection function,

 * Enable the unified judgment of isModelDefaultOn (the default is considered to be off, consistent with the delivery of AvailableModels, PR #18).

 */
import type { ResolvedProviderModel } from '../../config/providersStore'
import { flattenModels } from '../../config/providersStore'
import { isModelDefaultOn } from '../../data/defaults'

const DEFAULT_MODEL_ALIASES: ReadonlySet<string> = new Set(['', 'default', 'auto'])

/** Whether it is the placeholder name of the client's "default model" (an empty string also counts - the client does not provide a model) */

export function isDefaultModelAlias(modelId: string | undefined | null): boolean {
  if (typeof modelId !== 'string')
    return true
  return DEFAULT_MODEL_ALIASES.has(modelId.trim().toLowerCase())
}

/** Models enabled in the selector (in providers.json order) - GetDefaultModel is shared with placeholder name mapping */

export function enabledModelEntries(): ResolvedProviderModel[] {
  return flattenModels().filter(x => isModelDefaultOn(x.model))
}

/**
 * The model id to which the placeholder name should be mapped: the first enabled model (i.e. the one pushed by GetDefaultModel);

 * When none is enabled, fall back to the first configuration model to ensure that "default" requests can still be served;

 * Returns null if providers.json is empty.

 */
export function resolveDefaultModelId(): string | null {
  const enabled = enabledModelEntries()[0]
  return (enabled ?? flattenModels()[0])?.model.id ?? null
}

/**
 * Normalize the modelId sent by the client to the id registered in providers.json.

 *
 * Placeholder name → default model id; if there is a specific id → return as is (without any prefix inference).

 * If the placeholder name is used and there is no available model, return the original placeholder name and let the upstream report ModelNotFoundError as usual.

 * Users can see the real reason why "providers.json is empty".

 */
export function resolveRequestedModelId(modelId: string | undefined | null): string {
  if (!isDefaultModelAlias(modelId))
    return modelId as string
  return resolveDefaultModelId() ?? (modelId ?? '')
}
