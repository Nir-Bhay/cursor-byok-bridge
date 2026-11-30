import type { ProviderModel, ProvidersConfig } from '../data/defaults'
import { expect, it } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { isModelDefaultOn } from '../data/defaults'
import { buildByokAvailableModels } from '../handlers/models/byokModelBuilder'
import { handleGetDefaultModel } from '../services/core/AiService'

/**
 * The judgment standard of defaultOn - AvailableModels and GetDefaultModel must be consistent.

 *
 * Regression point: GetDefaultModel used `defaultOn !== false` to select candidates,

 * And byokModelBuilder issues AvailableModel.defaultOn with `?? false`.

 * Therefore, the model without defaultOn is closed in the selector, but will be pushed to the default model.

 */

function model(id: string, extra: Partial<ProviderModel> = {}): ProviderModel {
  return {
    id,
    apiModel: id,
    displayName: id,
    thinking: false,
    contextTokenLimit: 200000,
    ...extra,
  }
}

function useProviders(models: ProviderModel[]): void {
  const config: ProvidersConfig = {
    $schemaVersion: 1,
    providers: [
      {
        id: 'p1',
        name: 'P1',
        type: 'anthropic',
        baseUrl: '',
        auth: { kind: 'apiKey', value: 'test-key' },
        models,
      },
    ],
  }
  setProvidersForTests(config)
}

it('treats a missing defaultOn as off', () => {
  expect(isModelDefaultOn(model('a'))).toBe(false)
  expect(isModelDefaultOn(model('b', { defaultOn: false }))).toBe(false)
  expect(isModelDefaultOn(model('c', { defaultOn: true }))).toBe(true)
})

it('does not push a default model when none is enabled', async () => {
  useProviders([model('no-flag'), model('explicitly-off', { defaultOn: false })])

  // There are no enabled models → Return empty, the client retains the last selection

  expect(await handleGetDefaultModel()).toEqual({})
})

it('picks the first enabled model, and the first enabled thinking model', async () => {
  useProviders([
    model('off-but-first'),
    model('enabled-plain', { defaultOn: true }),
    model('enabled-thinking', { defaultOn: true, thinking: true }),
  ])

  const res = await handleGetDefaultModel() as Record<string, unknown>

  expect(res.model).toBe('enabled-plain')
  expect(res.thinkingModel).toBe('enabled-thinking')
})

it('never pushes a model that AvailableModels reports as off', async () => {
  useProviders([
    model('no-flag'),
    model('explicitly-off', { defaultOn: false }),
    model('enabled', { defaultOn: true }),
  ])

  const pushed = (await handleGetDefaultModel() as Record<string, unknown>).model
  const offInPicker = buildByokAvailableModels()
    .filter(m => !m.defaultOn)
    .map(m => m.name)

  expect(offInPicker).toEqual(['no-flag', 'explicitly-off'])
  expect(offInPicker).not.toContain(pushed)
})
