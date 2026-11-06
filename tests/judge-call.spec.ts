/** The judgement call itself: what it asks the provider for, and what it does with a stream that carries no text. */
import { expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { assessModelFn } from '../src/app/assess-model.ts'

/**
 * A context whose `llm` records the call it was asked for and streams whatever the answer is set to carry.
 *
 * The judgement never reached a test before this: it is the call that decides an Eval when the main Session does not
 * answer its card, and every failure of it looked identical from outside — "the call returned no text" after minutes.
 */
const context = (answer: unknown[]) => {
  const asked: { resolve?: unknown; stream?: Record<string, unknown> } = {}
  const ctx = {
    llm: {
      resolveCallConfig: async (request: Record<string, unknown>) => {
        asked.resolve = request
        // The provider may add fields of its own; the call must not ask for a reasoning effort, which is what spends the
        // answer's whole budget on thinking and leaves no text to read.
        return { ...request, reasoningEffort: 'high' }
      },
      stream: async function* (request: Record<string, unknown>) {
        asked.stream = request
        for (const chunk of answer) yield chunk
      },
    },
  }
  return { ctx: ctx as unknown as Context, asked }
}

it('asks for the object alone, never for a reasoning effort that would spend the answer on thinking', async () => {
  const { ctx, asked } = context([{ type: 'text-delta', text: '{"decision":"ignore"}' }])
  await assessModelFn(ctx, { provider: 'acme', model: 'judge', reasoningEffort: 'high' })('prompt', new AbortController().signal)
  // The configured effort is not forwarded: a judgement is one small JSON object, and a model told to think returns no
  // `text-delta` at all within the answer budget. Measured, that is why every judgement failed on a provider that answers
  // in seconds when asked for the object alone.
  expect(asked.resolve).toEqual({ provider: 'acme', model: 'judge' })
  expect(asked.stream).not.toHaveProperty('reasoningEffort')
  expect(asked.stream).toMatchObject({ provider: 'acme', model: 'judge' })
})

it('returns the text the stream carried', async () => {
  const { ctx } = context([
    { type: 'text-delta', text: '{"decision":' },
    { type: 'text-delta', text: '"ignore"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  expect(await assessModelFn(ctx, { provider: 'acme', model: 'judge' })('prompt', new AbortController().signal))
    .toBe('{"decision":"ignore"}')
})

it('says what the stream carried when it had no text, so a failure names its cause', async () => {
  // A stream of thinking and a finish, which is what a call with an answer budget spent on reasoning looks like.
  const { ctx } = context([{ type: 'reasoning-delta', text: 'thinking…' }, { type: 'finish', reason: { kind: 'stop' } }])
  await expect(assessModelFn(ctx, { provider: 'acme', model: 'judge' })('prompt', new AbortController().signal))
    .rejects.toThrow('the stream carried reasoning-delta x1, finish x1')
})

it('refuses an empty stream rather than reporting it as an answer', async () => {
  const { ctx } = context([])
  await expect(assessModelFn(ctx, { provider: 'acme', model: 'judge' })('prompt', new AbortController().signal))
    .rejects.toThrow('the stream carried nothing')
})
