/**
 * The `ReviewFn` a deployment actually uses: one narrow model call whose only job is to say whether a Ticket is
 * progressing.
 *
 * `progress-review.ts` keeps the verdict rules, the evidence window and the limits, and takes the call as an injected
 * function. This is that function's real implementation, kept apart so the rules stay testable without a provider and
 * this adapter stays small enough to read in one pass.
 *
 * Two things the call must not do: it must not stream into a Session (a review is not a conversation), and it must
 * not be given the model's private reasoning back — only the text answer, because the answer is parsed as JSON and a
 * reasoning preamble would make it unusable.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ReviewFn, ReviewRequest } from './progress-review.ts'
import { reviewPrompt } from './progress-review.ts'
import type { RoleModel } from '../policy.ts'

/** What a review needs: the live provider, and which route to ask. */
export interface ReviewModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/**
 * Builds the `ReviewFn` for one configured route.
 *
 * The answer is read from the stream's `text-delta` chunks only. A `finish` chunk that reports an error or an abort
 * throws rather than returning partial text, because `runReview` turns a throw into `unknown`, while partial text
 * would be parsed as a verdict the model never gave. A `finish` that ends normally returns what was collected.
 * @param ctx - the plugin context, whose `llm` service owns provider dispatch.
 * @param route - the provider and model to ask, resolved once by the caller.
 */
export function reviewModelFn(ctx: Context, route: ReviewModel): ReviewFn {
  return async (request: ReviewRequest, signal: AbortSignal): Promise<string> => {
    const config = await ctx.llm.resolveCallConfig({ provider: route.provider, model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: ReasoningEffortId(route.reasoningEffort) } : {}) }, signal)
    let text = ''
    let deltas = 0
    let finished: string | undefined
    for await (const chunk of ctx.llm.stream({
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
      maxTokens: REVIEW_MAX_TOKENS,
      messages: [{ role: 'user', content: [{ type: 'text', text: reviewPrompt(request) }] }],
      signal,
    })) {
      if (chunk.type === 'text-delta') { text += chunk.text; deltas++ }
      else if (chunk.type === 'finish') {
        const reason = chunk.reason as { kind?: string } | undefined
        finished = reason?.kind
        // A failed or aborted finish carries the failure inside `reason`, so partial text must not be returned: it
        // would be parsed as a verdict the model never gave. `runReview` turns a throw into `unknown`, which is right.
        if (reason?.kind === 'error' || reason?.kind === 'aborted') throw new Error(`The review call finished without an answer: ${String(reason.kind)}`)
      }
    }
    if (!text.trim()) throw new Error(`The review call returned no text: ${deltas} delta(s), finish=${finished ?? 'none'}`)
    return text
  }
}

/**
 * The answer budget, matching `REVIEW_LIMITS.outputTokens` in `progress-review.ts`.
 *
 * Kept as a literal here rather than imported, because it is a request parameter rather than a rule: the rules module
 * deliberately holds no provider knowledge.
 */
const REVIEW_MAX_TOKENS = 2000

/** The route to ask, from the settings' `eval` model, or undefined when the deployment named none. */
export const reviewRoute = (named: RoleModel | null | undefined): ReviewModel | undefined =>
  named ? { provider: named.provider, model: named.model, ...(named.reasoningEffort ? { reasoningEffort: named.reasoningEffort } : {}) } : undefined
