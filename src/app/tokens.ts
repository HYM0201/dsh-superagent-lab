/**
 * What one Assignment cost in tokens, read from DSH's own usage projection.
 *
 * DSH's `tokenUsage` unit folds the whole durable Session log into a running total, so the only honest way to say what
 * one launch cost is to read that total when the launch starts and subtract it when the launch ends. A launch that
 * resumes a Session therefore counts only what the resume added, and a Session that was rebuilt from scratch reports
 * a total that went backwards rather than a negative cost.
 *
 * Only Executor Sessions are read: the main Session's assessments and the direct fallback judgement are model calls
 * outside the worker, and they are deliberately not counted here (see `docs/003-execution.md`). No price, no estimate,
 * and a missing projection reads as `undefined` rather than as zero —a cost nobody measured is not a cost of zero.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** The four buckets the usage projection keeps apart; a provider's input tokens split into cached and uncached reads. */
export interface Tokens { uncachedInput: number; output: number; cacheRead: number; cacheWrite: number }

/** A read total and the identity of the log it came from, so a rebuilt Session's smaller total is detectable. */
export interface Reading { at: number; totals: Tokens }

/** What DSH's `sessionProjections` service offers that this module reads. */
interface Projections {
  stateOf?: (session: Agent['session'], key: string) => unknown
}

/**
 * The projection's state shape: `totals` and `last`, as `@deepseek-ai/dsh-token-meter` declares it.
 *
 * The bare four buckets exist only on the client wire view (`wire: { view: state => state.totals }`); reading them
 * straight off the state finds nothing and reports every Assignment as costing nothing.
 */
interface State {
  totals?: Partial<Record<'uncachedInputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens', unknown>>
}

const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/**
 * Reads one Session's running token total, or `undefined` when the deployment has no usage projection.
 *
 * A projection that answers with a shape this module does not recognise is also `undefined`: reporting zero there
 * would claim a measurement nobody made.
 */
export function readTokens(ctx: Context, session: Agent['session'] | undefined): Reading | undefined {
  if (!session) return undefined
  try {
    const projections = ctx.get('sessionProjections') as Projections | undefined
    if (typeof projections?.stateOf !== 'function') return undefined
    const state = projections.stateOf(session, 'tokenUsage') as State | undefined
    const totals = state?.totals
    if (!totals || typeof totals !== 'object') return undefined
    return {
      at: session.header.createdAt,
      totals: {
        uncachedInput: count(totals.uncachedInputTokens),
        output: count(totals.outputTokens),
        cacheRead: count(totals.cacheReadTokens),
        cacheWrite: count(totals.cacheWriteTokens),
      },
    }
  } catch { return undefined }
}

/** Sum of the four buckets. */
export const total = (tokens: Tokens): number => tokens.uncachedInput + tokens.output + tokens.cacheRead + tokens.cacheWrite

/**
 * What happened between two reads: the difference, and whether the log was replaced under it.
 *
 * A Session rebuilt from nothing starts its total again from zero, so `current - baseline` can come out negative. That
 * is not a cost of minus something; the honest reading is that this launch's share can no longer be told apart, and
 * `replaced` says so while every bucket floors at zero.
 */
export function tokensDelta(current: Reading, baseline: Reading): Tokens & { replaced: boolean } {
  const replaced = current.at !== baseline.at || total(current.totals) < total(baseline.totals)
  const minus = (now: number, then: number): number => replaced ? 0 : Math.max(0, now - then)
  return {
    uncachedInput: minus(current.totals.uncachedInput, baseline.totals.uncachedInput),
    output: minus(current.totals.output, baseline.totals.output),
    cacheRead: minus(current.totals.cacheRead, baseline.totals.cacheRead),
    cacheWrite: minus(current.totals.cacheWrite, baseline.totals.cacheWrite),
    replaced,
  }
}
