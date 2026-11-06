/**
 * The one model call that turns a Ticket into a plan, and the prompt it is asked with.
 *
 * Kept apart from the assessment call on purpose. That one answers "is this work, and whose"; this one answers "what are
 * the parts". Sharing either prompt would make a single edit change both answers, and they are retried and audited
 * differently: an assessment is retried when the shape is wrong, a plan also when the graph is impossible.
 */
import type { Context } from '@deepseek-ai/cordis'
import { promptFile } from './skill-files.ts'
import { parsePlanDraft, type PlanDraft } from '../core/plan-schema.ts'

/** A planning answer is short: a handful of items with a sentence each, not an essay. */
export const PLAN_MAX_TOKENS = 1200

/** The provider and model a plan is asked of, which is the evaluation model: both judge, neither executes. */
export interface PlanRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

/** What a planning call is told about the Ticket it is splitting. */
export interface PlanInput {
  /** The accepted title, which the host wrote from the request. */
  title: string
  /** The request as the person wrote it, and the messages the Ticket gathered. */
  request: string
  /** What the worker would be told about scope, so a sub-task cannot widen it. */
  scope: string
  taskKind: 'code' | 'writer' | 'research' | 'ops'
  maxSubtasks: number
}

/**
 * Builds the prompt: the file's instructions, then the ceilings, then the request itself.
 *
 * The request goes last and unedited. A plan is only as good as the sentence it splits, and paraphrasing it here would
 * put the host's words in place of the person's.
 */
export function planPrompt(input: PlanInput): string {
  return [
    promptFile('plan'),
    '',
    '## This host will run',
    `- at most ${input.maxSubtasks} sub-tasks`,
    '- one level only: a sub-task is work, never a plan of its own',
    `- the Ticket was judged as \`${input.taskKind}\` work`,
    '',
    '## The Ticket',
    `Title: ${input.title}`,
    '',
    'Scope it was accepted with:',
    input.scope || '(none stated)',
    '',
    'The request as the person wrote it:',
    input.request,
    '',
    'Answer with the JSON object described above, and nothing else.',
  ].join('\n')
}

/**
 * A function that asks a model a prompt and returns its text.
 *
 * Extracted so the planner can be tested without a model: everything below this line is a real provider call, and
 * everything above it is text.
 */
export type Ask = (prompt: string, signal: AbortSignal) => Promise<string>

/** Binds `ask` to a provider and model, mirroring the assessment call's stream handling. */
export function planModelFn(ctx: Context, route: PlanRoute): Ask {
  return async (prompt, signal) => {
    const config = await ctx.llm.resolveCallConfig(
      {
        provider: route.provider,
        model: route.model,
      },
      signal,
    )
    let text = ''
    // What the stream actually carried, so a call with no answer says why rather than only that it had none.
    const seen = new Map<string, number>()
    for await (const chunk of ctx.llm.stream({
      provider: config.provider,
      model: config.model,
      // The reasoning effort is deliberately not asked for: a plan is one JSON object, and a model told to think spends
      // the whole `maxTokens` budget on thinking with no `text-delta` at all. Measured, that read downstream as "the
      // planning call returned no text" and dropped an accepted request.
      maxTokens: PLAN_MAX_TOKENS,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    })) {
      seen.set(chunk.type, (seen.get(chunk.type) ?? 0) + 1)
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') {
        const reason = chunk.reason as { kind?: string } | undefined
        // Half an answer parsed as a plan would drop items nobody ever sees.
        if (reason?.kind === 'error' || reason?.kind === 'aborted') {
          throw new Error(`The planning call finished without an answer: ${String(reason.kind)}`)
        }
      }
    }
    if (!text.trim()) {
      const carried = [...seen].map(([kind, count]) => `${kind} x${count}`).join(', ') || 'nothing'
      throw new Error(`The planning call returned no text (the stream carried ${carried})`)
    }
    return text
  }
}

/**
 * Asks for a plan, and asks once more when the answer could not be run.
 *
 * One retry, not a loop: the second attempt carries the first failure's message, which is what makes a model fix a
 * duplicate id or a cycle. A third attempt would spend another 30 seconds of a person's time on the same mistake, and the
 * Ticket already has a deadline it must leave room for.
 *
 * A failure of the call itself is not retried here — a network error or a timeout is not something the model can correct
 * by being asked again, and `JUDGE_MS`-style budgets exist so it fails once, visibly.
 */
export async function askPlan(
  ask: Ask,
  input: PlanInput,
  signal: AbortSignal,
  check: (draft: PlanDraft) => void = () => {},
): Promise<{ draft: PlanDraft; prompt: string; attempts: number }> {
  const prompt = planPrompt(input)
  const read = (text: string): PlanDraft => {
    const draft = parsePlanDraft(text)
    // The shape is only half of "can be run": a duplicate id or a cycle parses fine and still cannot be scheduled, and
    // the model is not told about it unless the check runs here, inside the retry.
    check(draft)
    return draft
  }
  const first = await ask(prompt, signal)
  try {
    return { draft: read(first), prompt, attempts: 1 }
  } catch (error) {
    const complaint = error instanceof Error ? error.message : String(error)
    const retry = `${prompt}\n\nThe answer above could not be run: ${complaint}. Answer again with the same JSON shape, fixing that.`
    const second = await ask(retry, signal)
    return { draft: read(second), prompt: retry, attempts: 2 }
  }
}