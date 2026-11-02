/**
 * The review adapter, checked against a stub provider rather than a real one.
 *
 * What matters is the shape of the call and what counts as an answer: the prompt is the rules module's own prompt, the
 * effort and the answer budget are passed through, and an error or abort finish must not leave partial text that would
 * be parsed as a verdict the model never gave. A real provider call is not worth a test, because its transcript says
 * nothing about these four facts.
 */
import { describe, expect, it, vi } from 'vitest'
import { reviewModelFn, reviewRoute } from '../src/app/review-model.ts'
import type { ReviewRequest } from '../src/app/progress-review.ts'
import { reviewPrompt } from '../src/app/progress-review.ts'

/** The request a review would be built from; the adapter only forwards it into the prompt. */
const request: ReviewRequest = { ticketId: 't1', title: 'Add a test',
  report: { state: 'progress', summary: 'Wrote the file', at: '2026-11-02T01:00:00.000Z' },
  evidence: [{ id: 'e1', at: '2026-11-02T01:00:00.000Z', text: 'Wrote the file', kind: 'report' } as never] }

/** A context whose `llm` answers with the given chunks, and records what it was asked. */
function contextOf(chunks: readonly { type: string; [key: string]: unknown }[], resolved = { provider: 'deepseek', model: 'flash', reasoningEffort: undefined as unknown }) {
  const seen: { resolve?: unknown; stream?: unknown } = {}
  const ctx = { llm: {
    resolveCallConfig: async (config: unknown) => { seen.resolve = config; return resolved },
    stream: (options: unknown) => { seen.stream = options
      return (async function* () { for (const chunk of chunks) yield chunk })() },
  } } as never
  return { ctx, seen }
}

describe('the review adapter', () => {
  it('asks the rules module prompt with the routed model and the answer budget', async () => {
    const { ctx, seen } = contextOf([{ type: 'text-delta', text: '{"verdict":"progress","reason":"wrote it","evidence":["e1"]}' },
      { type: 'finish', reason: { kind: 'normal' } }])
    const text = await reviewModelFn(ctx, { provider: 'deepseek', model: 'flash' })(request, new AbortController().signal)
    const stream = seen.stream as { provider: string; model: string; maxTokens: number; messages: { content: { text: string }[] }[] }
    expect(stream.provider).toBe('deepseek')
    expect(stream.model).toBe('flash')
    // Above the rules module's 1000 because a provider that reasons first spends part of the budget there.
    expect(stream.maxTokens).toBe(2000)
    expect(stream.messages[0]!.content[0]!.text).toBe(reviewPrompt(request))
    expect(text).toBe('{"verdict":"progress","reason":"wrote it","evidence":["e1"]}')
  })
  it('joins several text deltas and ignores a reasoning delta', async () => {
    const { ctx } = contextOf([{ type: 'reasoning-delta', text: 'thinking…' }, { type: 'text-delta', text: '{"verdict":' },
      { type: 'text-delta', text: '"unknown"}' }, { type: 'finish', reason: { kind: 'normal' } }])
    const text = await reviewModelFn(ctx, { provider: 'deepseek', model: 'flash' })(request, new AbortController().signal)
    expect(text).toBe('{"verdict":"unknown"}')
    expect(text).not.toContain('thinking')
  })
  it('throws on a failed finish rather than returning partial text as an answer', async () => {
    const { ctx } = contextOf([{ type: 'text-delta', text: '{"verdict":"prog' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'PROVIDER_ERROR' } } }])
    await expect(reviewModelFn(ctx, { provider: 'deepseek', model: 'flash' })(request, new AbortController().signal))
      .rejects.toThrow(/without an answer/)
  })
  it('passes the reasoning effort through when the route names one', async () => {
    const { ctx, seen } = contextOf([{ type: 'text-delta', text: '{"verdict":"unknown","reason":"thin","evidence":[]}' },
      { type: 'finish', reason: { kind: 'normal' } }])
    await reviewModelFn(ctx, { provider: 'deepseek', model: 'pro', reasoningEffort: 'high' })(request, new AbortController().signal)
    const resolve = seen.resolve as { reasoningEffort?: string }
    // The effort crosses the boundary as the branded id the provider expects, not as the raw string.
    expect(String(resolve.reasoningEffort)).toBe('high')
  })
  it('throws when the provider finishes without any text, so an empty answer is never parsed as a verdict', async () => {
    const { ctx } = contextOf([{ type: 'finish', reason: { kind: 'normal' } }])
    await expect(reviewModelFn(ctx, { provider: 'deepseek', model: 'flash' })(request, new AbortController().signal))
      .rejects.toThrow(/returned no text/)
  })
})

describe('the review route', () => {
  it('is undefined when the deployment named no model', () => {
    expect(reviewRoute(null)).toBeUndefined()
    expect(reviewRoute(undefined)).toBeUndefined()
  })
  it('carries the effort only when one is named', () => {
    expect(reviewRoute({ provider: 'deepseek', model: 'flash' })).toEqual({ provider: 'deepseek', model: 'flash' })
    expect(reviewRoute({ provider: 'deepseek', model: 'flash', reasoningEffort: 'high' }))
      .toEqual({ provider: 'deepseek', model: 'flash', reasoningEffort: 'high' })
  })
})
