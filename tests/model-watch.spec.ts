/**
 * The model layer a watchdog checks: whether the models this deployment named still exist on the providers it offers.
 *
 * A service whose HTTP route answers and whose process is alive still cannot assess or execute when a provider's
 * catalog failed to load, so these cases cover each way that happens and the line an operator reads.
 */
import { describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { modelWatchLine, namedModels, watchModels } from '../src/app/model-watch.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'

/** A catalog naming `deepseek` with two models and one provider whose lookup failed. */
const catalog = (overrides: Partial<ModelCatalog> = {}): ModelCatalog => ({
  default: { provider: 'deepseek', model: 'chat' },
  routableProviders: ['deepseek'],
  groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' },
    { id: 'reasoner', name: 'Reasoner', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }] }],
  failures: [{ id: 'offline', name: 'Offline', message: 'connection refused' }],
  ...overrides,
})

/** Settings naming a model for each role. */
const settings = (evaluation: unknown, executor: unknown) =>
  SettingsSchema.parse({ eval: { model: evaluation }, executor: { model: executor } })

describe('the models the settings name', () => {
  it('reports one entry per role that names a model, and none for a role that lets the host default apply', () => {
    expect(namedModels(settings(null, null))).toEqual([])
    expect(namedModels(settings({ provider: 'deepseek', model: 'chat' }, null)).map(entry => entry.role)).toEqual(['eval'])
    expect(namedModels(settings({ provider: 'deepseek', model: 'chat', reasoningEffort: 'high' }, { provider: 'deepseek', model: 'reasoner' })))
      .toEqual([{ role: 'eval', provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
        { role: 'worker', provider: 'deepseek', model: 'reasoner' }])
  })
})

describe('the model check', () => {
  it('passes when every named model is on a provider this host offers', () => {
    const watch = watchModels(settings({ provider: 'deepseek', model: 'reasoner', reasoningEffort: 'high' }, { provider: 'deepseek', model: 'chat' }), catalog())
    expect(watch).toEqual({ state: 'ok', problems: [], failedProviders: ['offline'] })
    expect(modelWatchLine(watch)).toBe('models: every named model is available')
  })
  it('says a deployment named nothing, rather than calling it healthy', () => {
    const watch = watchModels(settings(null, null), catalog())
    expect(watch.state).toBe('unconfigured')
    expect(modelWatchLine(watch)).toBe('models: no model is named, so each role uses the host default')
  })
  it('reports a provider whose catalog did not load, with what the provider answered', () => {
    const watch = watchModels(settings({ provider: 'offline', model: 'chat' }, null), catalog())
    expect(watch.state).toBe('broken')
    expect(watch.problems).toEqual(['The eval role uses offline, whose catalog did not load: connection refused'])
  })
  it('reports a model the provider no longer offers, naming the role that would fail', () => {
    const watch = watchModels(settings({ provider: 'deepseek', model: 'retired' }, null), catalog())
    expect(watch.state).toBe('broken')
    expect(watch.problems).toEqual(['The eval role uses retired on deepseek, which that provider no longer offers'])
  })
  it('reports a provider this host does not offer at all', () => {
    const watch = watchModels(settings({ provider: 'nowhere', model: 'chat' }, null), catalog())
    expect(watch.problems).toEqual(['The eval role uses nowhere, which this host does not offer'])
  })
  it('reports a reasoning effort the model does not declare, which the API would reject at request time', () => {
    // `chat` declares no reasoning at all, so asking it for `high` fails at the request rather than here.
    const watch = watchModels(settings({ provider: 'deepseek', model: 'chat', reasoningEffort: 'high' }, null), catalog())
    expect(watch.state).toBe('broken')
    expect(watch.problems).toHaveLength(1)
    expect(watch.problems[0]).toContain('reasoning effort high on chat')
  })
  it('reports a catalog this host could not read as unverifiable, not as healthy', () => {
    const watch = watchModels(settings({ provider: 'deepseek', model: 'chat' }, { provider: 'deepseek', model: 'reasoner' }), undefined)
    expect(watch.state).toBe('broken')
    expect(watch.problems).toEqual(['The host read no model catalog, so eval and worker cannot be verified'])
  })
})
