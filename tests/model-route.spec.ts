/** Choosing a worker's model from a ticket's kind: the candidate order, the fallbacks, and the record of what happened. */
import { describe, expect, it, vi } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'
import { candidatesFor, chooseWorkerModel, mainModel } from '../src/app/model-route.ts'

const route = SettingsSchema.parse({}).executor.route
const main = { provider: 'main-provider', model: 'main-model' }
/** A resolver that knows only the models named in `available`, keyed `provider/model`. */
const resolver = (available: string[]) => vi.fn(async (candidate: { provider: string; model: string }) =>
  available.includes(`${candidate.provider}/${candidate.model}`)
    ? { provider: candidate.provider, model: candidate.model } : undefined)

describe('choosing the model a ticket runs on', () => {
  it('uses the first candidate the deployment can reach, and records the rest as skipped', async () => {
    const configured = { ...route, code: [{ provider: 'minimax', model: 'MiniMax-M3.1-Flash' },
      { provider: 'trae', model: 'kimi-k2.7-code' }] }
    const resolve = resolver(['trae/kimi-k2.7-code'])
    const choice = await chooseWorkerModel(configured, 'code', resolve, main)
    // The first candidate is not reachable here, which is the whole reason an ordered list exists.
    expect(choice).toMatchObject({ source: 'route', candidate: 1, model: { provider: 'trae', model: 'kimi-k2.7-code' } })
    expect(choice.skipped).toHaveLength(1)
    expect(choice.skipped[0]!.candidate.model).toBe('MiniMax-M3.1-Flash')
  })
  it('falls back to the main model when nothing the kind wanted is reachable', async () => {
    const configured = { ...route, writer: [{ provider: 'gone', model: 'nope' }] }
    const choice = await chooseWorkerModel(configured, 'writer', resolver([]), main)
    // A worker on the main model still finishes the ticket; a refusal finishes nothing.
    expect(choice).toMatchObject({ source: 'main', candidate: -1, model: main })
    expect(choice.skipped).toHaveLength(1)
  })
  it('treats a ticket with no kind as ops, which runs on the main model unless ops names candidates', async () => {
    const resolve = resolver(['x/y'])
    const choice = await chooseWorkerModel(route, undefined, resolve, main)
    expect(choice).toMatchObject({ source: 'main', model: main })
    expect(resolve).not.toHaveBeenCalled()
    // Naming candidates for ops is allowed and then honoured; nothing about the default forbids configuring it.
    const withOps = { ...route, ops: [{ provider: 'x', model: 'y' }] }
    expect(await chooseWorkerModel(withOps, undefined, resolve, main))
      .toMatchObject({ source: 'route', model: { provider: 'x', model: 'y' } })
  })
  it('treats a candidate whose provider throws as unusable rather than as a failed ticket', async () => {
    const resolve = vi.fn(async (candidate: { provider: string; model: string }) => {
      if (candidate.provider === 'broken') throw new Error('no adapter registered')
      return candidate.model === 'ok' ? { provider: candidate.provider, model: candidate.model } : undefined
    })
    const configured = { ...route, research: [{ provider: 'broken', model: 'x' }, { provider: 'fine', model: 'ok' }] }
    const choice = await chooseWorkerModel(configured, 'research', resolve, main)
    expect(choice.source).toBe('route')
    expect(choice.model).toMatchObject({ provider: 'fine', model: 'ok' })
    expect(choice.skipped[0]!.reason).toContain('no adapter registered')
  })
  it('keeps the candidate and the main model apart, so a fallback reads as one', () => {
    expect(mainModel(SettingsSchema.parse({}))).toBeNull()
    expect(mainModel(SettingsSchema.parse({ executor: { model: main } }))).toEqual(main)
    // An unconfigured route offers nothing for any kind, which is the shape a deployment starts in.
    for (const kind of ['code', 'writer', 'research', 'ops'] as const) expect(candidatesFor(route, kind)).toEqual([])
  })
  it('carries the resolved effort, so a candidate can ask for a deeper reasoning level', async () => {
    const resolve = vi.fn(async () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }))
    const configured = { ...route, code: [{ provider: 'p', model: 'm', reasoningEffort: 'high' }] }
    const choice = await chooseWorkerModel(configured, 'code', resolve, main)
    expect(choice.model.reasoningEffort).toBe('high')
    // The candidate's own effort is what the provider was asked for.
    expect(resolve).toHaveBeenCalledWith({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  })
})
