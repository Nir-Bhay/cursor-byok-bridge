/**
 * Vitest global setup — injects shared test providers.

 *
 * Design motivation:

 *   After Cursor++ switches to using providersStore as the single source of truth, `resolveModel(unknownId)` will

 *   Throwing ModelNotFoundError directly is the correct behavior for the production side (avoiding silent anthropic),

 *   But it is impossible to inject providers into each file in the test, so here we pass vitest

 *   setupFiles mechanism, writes the synthesized TEST_PROVIDERS at once before running all test cases

 *   providersStore's in-memory cache.

 *
 *   In this way, the modelId that appears in any test file (claude-sonnet-4, qwen3.5-plus, glm-5,

 *   gpt-5.4-medium, gemini-3.1-pro-preview) will be parsed correctly.

 *
 *   composer-* / Other unregistered modelId will still trigger ModelNotFoundError —

 *   The former uses the fallback branch of promptProfile.ts to bypass resolveModel.

 *   The latter is to test the expected behavior of "unregistered → reject request".

 *
 *   auth.value must be non-empty: openai SDK v6+ verifies apiKey when client is constructed,

 *   An empty string will cause resolveProviderRuntime/routeModel to throw Missing credentials directly.

 */
import type { ProvidersConfig } from '../data/defaults'
import { setProvidersForTests } from '../config/providersStore'

const TEST_PROVIDERS: ProvidersConfig = {
  $schemaVersion: 1,
  providers: [
    {
      id: 'test-openai',
      name: 'Test OpenAI',
      type: 'openai-chat',
      baseUrl: '',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [
        {
          id: 'gpt-5.4-medium',
          apiModel: 'gpt-5.4-medium',
          displayName: 'GPT 5.4 Medium',
          thinking: false,
          contextTokenLimit: 400000,
        },
        {
          id: 'qwen3.6-plus',
          apiModel: 'qwen3.6-plus',
          displayName: 'Qwen3.6 Plus',
          thinking: false,
          contextTokenLimit: 1000000,
        },
      ],
    },
    {
      id: 'test-gemini',
      name: 'Test Gemini',
      type: 'gemini',
      baseUrl: '',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [
        {
          id: 'gemini-3.1-pro-preview',
          apiModel: 'gemini-3.1-pro-preview',
          displayName: 'Gemini 3.1 Pro',
          thinking: false,
          contextTokenLimit: 1000000,
        },
      ],
    },
    {
      id: 'test-anthropic',
      name: 'Test Anthropic',
      type: 'anthropic',
      baseUrl: '',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [
        {
          id: 'claude-sonnet-4',
          apiModel: 'claude-sonnet-4',
          displayName: 'Claude Sonnet 4',
          thinking: false,
          contextTokenLimit: 200000,
        },
        {
          id: 'qwen3.5-plus',
          apiModel: 'qwen3.5-plus',
          displayName: 'Qwen3.5 Plus',
          thinking: false,
          contextTokenLimit: 1000000,
        },
        {
          id: 'glm-5',
          apiModel: 'glm-5',
          displayName: 'GLM 5',
          thinking: false,
          contextTokenLimit: 200000,
        },
      ],
    },
  ],
}

setProvidersForTests(TEST_PROVIDERS)
