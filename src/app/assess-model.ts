/**
 * The model call behind a proactive assessment, used when the main Session does not answer an Eval in time.
 *
 * The main Session is the assessor by design: it can read the thread and the repository with `orchestrator_eval_read`
 * before deciding. That design assumes the Session actually runs a turn for the card, and a Session that is closed,
 * asleep or wedged silently never does — the card sits in its inbox and the Eval expires. This module is the stand-in
 * for that case: the same judgement from one narrow call whose only input is the instructions, the enabled rules and
 * the trigger's own words, and whose only output is the JSON the Session would have produced.
 *
 * It is deliberately weaker than the Session path (no thread paging, no repository reads), so the Session keeps
 * priority: the fallback runs only after the card has been delivered and nothing came back.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Candidate } from '../core/index.ts'
import { AssessmentSchema } from './assessment.ts'
import { promptFile } from './skill-files.ts'

/** The provider and model a fallback assessment is asked of. */
export interface AssessRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** One enabled admission rule, as the instructions refer to it. */
export interface AssessRule {
  readonly id: string
  readonly name: string
  readonly instruction: string
}

/** The answer budget: the JSON object is bounded and a longer answer means the model went off script. */
const ASSESS_MAX_TOKENS = 1500

/**
 * The longest one judgement may take, both attempts included.
 *
 * A configured evaluation model can spend tens of seconds on its first token, and a request that names several files
 * asks for a longer answer than a one-line one. A budget sized for a fast model turns every heavy request into a
 * silent timeout, which reads as "the plugin ignored me" rather than "the judgement was slow".
 *
 * This is a ceiling, not the budget: the Eval's own deadline bounds the call first (`MasterAssessor.remaining`), because
 * an answer that arrives after it names an Eval that has already been requeued and is dropped however good it was.
 */
export const JUDGE_MS = 240_000

/**
 * Builds the prompt: the instructions, the enabled rules, the message, and the tickets already opened on the thread.
 * @param rules - every enabled rule, which the answer must judge exactly once each.
 * @param candidate - the evaluation being decided.
 */
export function assessPrompt(rules: readonly AssessRule[], candidate: Candidate): string {
  const listed = rules.map(rule => `- ${rule.id} (${rule.name}): ${rule.instruction}`).join('\n')
  const texts = candidate.triggers.map(trigger => `- ${trigger.text ?? ''}`.trim()).filter(line => line !== '-').join('\n')
  const opened = candidate.tickets.length
    ? `\n\nTickets already opened on this thread; the same work again is not new work:\n${candidate.tickets.map(ticket => `- ${ticket.title}`).join('\n')}`
    : ''
  return `${promptFile('assess')}

## Enabled rules
${listed || '- none'}

## The message
${texts}${opened}

Answer with the JSON object described above, and nothing else.`
}

/**
 * Reads the answer as the assessment it claims to be.
 *
 * A model may wrap the object in a code fence or add a sentence around it, so the object is located rather than
 * required to be the whole answer; the schema then rejects a shape the host cannot act on.
 * @throws when no object is present or it fails the assessment schema.
 */
export function parseAssessment(text: string): ReturnType<typeof AssessmentSchema.parse> {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('The assessment returned no JSON object')
  return AssessmentSchema.parse(JSON.parse(text.slice(start, end + 1)))
}

/**
 * Asks once, and once more when the answer is not a JSON object.
 *
 * A model that answers in prose has still read the message and the rules, so repeating the shape costs one call and
 * saves the Eval; the second answer is parsed exactly as strictly as the first.
 * @param ask - the model call for the configured route.
 * @param rules - every enabled rule, which the answer must judge exactly once each.
 * @param candidate - the evaluation being decided.
 * @param signal - the deadline of the whole judgement.
 */
export async function askAssessment(
  ask: (prompt: string, signal: AbortSignal) => Promise<string>,
  rules: readonly AssessRule[],
  candidate: Candidate,
  signal: AbortSignal,
): Promise<ReturnType<typeof AssessmentSchema.parse>> {
  const prompt = assessPrompt(rules, candidate)
  const first = await ask(prompt, signal)
  try {
    return parseAssessment(first)
  } catch {
    const second = await ask(`${prompt}\n\nThe answer above was not that JSON object. Return the JSON object and nothing else.`, signal)
    return parseAssessment(second)
  }
}

/**
 * Builds the call for one configured route.
 * @param ctx - the plugin context, whose `llm` service owns provider dispatch.
 * @param route - the provider and model to ask.
 */
export function assessModelFn(ctx: Context, route: AssessRoute): (prompt: string, signal: AbortSignal) => Promise<string> {
  return async (prompt, signal) => {
    // The reasoning effort is deliberately not asked for. A judgement is one small JSON object, and a model told to
    // think spends the answer's whole `maxTokens` budget on thinking: the stream then carries no `text-delta` at all,
    // which reads downstream as "the call returned no text" after minutes of waiting. Measured, every judgement failed
    // this way on a provider that answers in seconds when asked for the object alone, and the same budget broke planning.
    const config = await ctx.llm.resolveCallConfig({ provider: route.provider, model: route.model }, signal)
    let text = ''
    // What the stream actually carried, so a call with no answer says why rather than only that it had none.
    const seen = new Map<string, number>()
    // What the provider resolved to on its own, which is what a failed call must report: the effort is not asked for
    // here, so anything the provider adds is the provider's choice and the first thing to suspect.
    const effort = config.reasoningEffort as string | undefined
    for await (const chunk of ctx.llm.stream({ provider: config.provider, model: config.model, maxTokens: ASSESS_MAX_TOKENS,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], signal })) {
      seen.set(chunk.type, (seen.get(chunk.type) ?? 0) + 1)
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') {
        const reason = chunk.reason as { kind?: string } | undefined
        // Partial text from a failed call would be parsed as a verdict the model never gave.
        if (reason?.kind === 'error' || reason?.kind === 'aborted') throw new Error(`The assessment call finished without an answer: ${String(reason.kind)}`)
      }
    }
    if (!text.trim()) {
      const carried = [...seen].map(([kind, count]) => `${kind} x${count}`).join(', ') || 'nothing'
      throw new Error(`The assessment call returned no text (the stream carried ${carried}${effort ? `, effort ${effort}` : ''})`)
    }
    return text
  }
}