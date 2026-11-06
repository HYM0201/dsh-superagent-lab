/**
 * What an Assignment cost, measured as the difference a launch made in its worker Session's running total.
 *
 * The usage projection's state is `{ totals, last }`; the bare buckets exist only on the client wire view. Reading the
 * wrong layer finds nothing and reports every Assignment as free, so the reverse case below — a state with no `totals` — must stay
 * `undefined` rather than become zero.
 */
import { expect, it, describe } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { readTokens, tokensDelta, total, type Reading, type Tokens } from '../src/app/tokens.ts'

/** The smallest thing `readTokens` needs: a Session whose header carries the log's identity. */
const session = (createdAt = 1_767_225_600_000) => ({ header: { createdAt } }) as unknown as Agent['session']

/** A Cordis context offering only the projection service, in the shape a deployment registers it. */
const context = (stateOf: ((session: unknown, key: string) => unknown) | undefined): Context =>
  ({ get: (name: string) => name === 'sessionProjections' ? stateOf ? { stateOf } : undefined : undefined }) as unknown as Context

const state = (uncachedInputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0) =>
  ({ totals: { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }, last: null })

describe('readTokens', () => {
  it('reads the total off the projection state, not off the state itself', () => {
    const reading = readTokens(context((_, key) => key === 'tokenUsage' ? state(120, 60, 300, 20) : undefined), session())
    expect(reading?.totals).toEqual({ uncachedInput: 120, output: 60, cacheRead: 300, cacheWrite: 20 })
    expect(reading?.at).toBe(1_767_225_600_000)
  })

  it('is undefined when the state carries the buckets bare, which is the client wire view and not the state', () => {
    // The shape this module must NOT read. Reported as a measurement of zero it would tell every Assignment it was free.
    const bare = { uncachedInputTokens: 99, outputTokens: 99, cacheReadTokens: 99, cacheWriteTokens: 99 }
    expect(readTokens(context(() => bare), session())).toBeUndefined()
  })

  it('is undefined without the projection, rather than a cost of zero', () => {
    expect(readTokens(context(undefined), session())).toBeUndefined()
    expect(readTokens(context(() => undefined), session())).toBeUndefined()
    expect(readTokens(context(() => ({ totals: null })), session())).toBeUndefined()
    expect(readTokens(context(() => { throw new Error('no projection') }), session())).toBeUndefined()
  })

  it('is undefined without a Session to read', () => {
    expect(readTokens(context(() => state(1, 1)), undefined)).toBeUndefined()
  })

  it('floors a malformed bucket at zero instead of letting it poison the total', () => {
    const uneven = { totals: { uncachedInputTokens: 12, outputTokens: -5, cacheReadTokens: 'many', cacheWriteTokens: Number.NaN } }
    expect(readTokens(context(() => uneven), session())?.totals).toEqual({ uncachedInput: 12, output: 0, cacheRead: 0, cacheWrite: 0 })
  })
})

describe('tokensDelta', () => {
    const tokens = (n: number): Tokens => ({ uncachedInput: n, output: n, cacheRead: n, cacheWrite: n })
  const reading = (n: number, at = 1_767_225_600_000): Reading => ({ at, totals: tokens(n) })

  it('subtracts the baseline, so a second launch is its own share and not the Session total', () => {
    // Without the subtraction the second Assignment would report everything the first one spent too.
    const delta = tokensDelta(reading(900), reading(300))
    expect(delta).toEqual({ uncachedInput: 600, output: 600, cacheRead: 600, cacheWrite: 600, replaced: false })
    expect(total(delta)).toBe(2400)
    expect(total(reading(900).totals)).not.toBe(total(delta))
  })

  it('keeps each bucket apart rather than flattening them', () => {
    const now: Reading = { at: 1_767_225_600_000, totals: { uncachedInput: 400, output: 80, cacheRead: 900, cacheWrite: 20 } }
    const then: Reading = { at: 1_767_225_600_000, totals: { uncachedInput: 100, output: 10, cacheRead: 300, cacheWrite: 5 } }
    expect(tokensDelta(now, then)).toEqual({ uncachedInput: 300, output: 70, cacheRead: 600, cacheWrite: 15, replaced: false })
  })

  it('reports a replaced Session as replaced, and floors instead of returning a negative cost', () => {
    // A Session rebuilt from nothing starts its total again from zero; minus a cost is not a cost.
    const rebuilt = tokensDelta(reading(50, 1_767_225_700_000), reading(900))
    expect(rebuilt).toEqual({ uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, replaced: true })
  })

  it('treats a total that went backwards without the identity changing as replaced too', () => {
    expect(tokensDelta(reading(40), reading(900))).toMatchObject({ replaced: true, uncachedInput: 0, output: 0 })
  })

  it('is zero for a launch that spent nothing, and not replaced', () => {
    expect(tokensDelta(reading(900), reading(900))).toEqual({ uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, replaced: false })
  })

  it('keeps a bucket that only grew', () => {
    const now: Reading = { at: 1, totals: { uncachedInput: 10, output: 0, cacheRead: 0, cacheWrite: 0 } }
    const then: Reading = { at: 1, totals: { uncachedInput: 4, output: 0, cacheRead: 0, cacheWrite: 0 } }
    expect(tokensDelta(now, then).uncachedInput).toBe(6)
  })
})
