/**
 * The step between a diagnosis and an alert: when the progress layer says a Ticket looks stuck, one model call decides
 * whether it really is before anyone is told.
 *
 * `progress-watch.ts` answers from timestamps alone, which is exactly why it must not be the last word. A long tool, a
 * subagent, or a person who stepped away produce the same silence as a worker that has wedged. The review is what
 * separates them, and it costs one narrow call per suspect Ticket — never per healthy one.
 *
 * A review that cannot decide leaves the diagnosis as it was. `unknown` is never upgraded to a problem, because a
 * failed call is not evidence of a stuck Ticket, and reporting it as one would train a reader to ignore the layer.
 */
import type { ProgressEntry } from './progress-watch.ts'
import { reviewDue, runReview, type ReviewFn, type ReviewOutcome, type ReviewVerdict } from './progress-review.ts'
import type { Ticket } from '../core/index.ts'

/** The statuses worth a call: both mean "the timestamps alone cannot tell". */
const REVIEWABLE: readonly ProgressEntry['status'][] = ['suspect', 'no_progress']

/**
 * How a verdict rewrites the diagnosis.
 *
 * `progress` clears the concern, because the model found the new result the timestamps could not see. `no_progress`
 * keeps the status and replaces the reason, so a reader learns what the model actually looked at. `expected_wait`
 * becomes a wait rather than a problem, which is the verdict that most often keeps an alert from firing. `unknown`
 * changes nothing.
 */
function rewritten(entry: ProgressEntry, outcome: ReviewOutcome): ProgressEntry {
  const { verdict, reason } = outcome.verdict
  if (verdict === 'unknown') return entry
  if (verdict === 'progress') return { ...entry, status: 'moving', reason: `Reviewed: ${reason}` }
  if (verdict === 'expected_wait') return { ...entry, status: 'expected_wait', reason: `Reviewed: ${reason}` }
  return { ...entry, status: 'no_progress', reason: `Reviewed: ${reason}` }
}

/** One Ticket's review, so a caller can log what was asked and what came back. */
export interface ReviewedEntry {
  readonly entry: ProgressEntry
  readonly verdict: ReviewVerdict['verdict']
  /** Set when the call could not be used, which is why the entry was left alone. */
  readonly unusable?: string
  /** Set when the Ticket was reviewed too recently to spend another call on. */
  readonly skipped?: string
}

/**
 * Reviews each suspect entry that names a Ticket, and returns the entries with the reviews applied in place.
 *
 * Entries keep their order and their count: a caller that shows a list does not want it reshaped by a helper. An entry
 * whose Ticket the store cannot return, or that was not suspect to begin with, passes through untouched.
 *
 * A Ticket reviewed inside its spacing window is skipped rather than asked again: the review exists for the case where
 * a Ticket stays stuck, and a stuck Ticket would otherwise spend one call every poll for as long as it stays stuck.
 * Skipping leaves the entry as the timestamps found it, which is what a person already saw.
 * @param entries - the diagnoses from `diagnoseAll`.
 * @param tickets - a lookup for the Ticket each entry names.
 * @param review - the model call, already routed and limited.
 * @param options - the per-call timeout, the abort signal, the clock, and when each Ticket was last reviewed.
 */
export async function reviewSuspects(entries: readonly ProgressEntry[], tickets: (id: string) => Ticket | undefined,
  review: ReviewFn, options: { timeoutMs?: number; signal?: AbortSignal; now?: number
    lastReviewed?: (ticketId: string) => number | undefined } = {}): Promise<ReviewedEntry[]> {
  const now = options.now ?? Date.now()
  const results: ReviewedEntry[] = []
  for (const entry of entries) {
    if (!REVIEWABLE.includes(entry.status)) { results.push({ entry, verdict: 'unknown' }); continue }
    const ticket = tickets(entry.ticketId)
    if (!ticket) { results.push({ entry, verdict: 'unknown' }); continue }
    if (!reviewDue(options.lastReviewed?.(entry.ticketId), now)) {
      results.push({ entry, verdict: 'unknown', skipped: 'Reviewed recently; this round spends no call' })
      continue
    }
    // `runReview` validates its options strictly, so an unset timeout must be omitted rather than passed as undefined.
    const outcome = await runReview(ticket, review, { ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }) })
    results.push(outcome.problem === undefined
      ? { entry: rewritten(entry, outcome), verdict: outcome.verdict.verdict }
      : { entry, verdict: outcome.verdict.verdict, unusable: outcome.problem })
  }
  return results
}
