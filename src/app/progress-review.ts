/**
 * The model review a watchdog runs when the deterministic monitor says a Ticket stopped producing evidence.
 *
 * The monitor can say "no new evidence for twenty minutes". It cannot say whether that is a long test run or a worker
 * rereading the same file. This layer asks a model that one question, with a bounded window of the Ticket's own record,
 * and accepts only an answer that cites evidence the window actually holds.
 *
 * A review is advice. It cannot write a Report, raise or clear an Attention, retry, stop, or restart anything; the
 * domain's rules stay with the Router. Everything here is pure except the injected `review`, so the whole decision path
 * is testable without a provider.
 */
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'

/** What a review may conclude. `unknown` is the answer for thin evidence, a bad response, or a failed call. */
export const ReviewVerdictSchema = z.object({
  verdict: z.enum(['progress', 'no_progress', 'expected_wait', 'unknown']),
  /** One sentence, in the language the person reads, naming what decided it. */
  reason: z.string().trim().min(1).max(400),
  /** Ids of the evidence the verdict rests on; a verdict citing none is unusable, and one citing absent ids is invalid. */
  evidence: z.array(z.string().min(1).max(200)).max(20).default([]),
}).strict()
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>

/** One piece of a Ticket's record, as the review sees it: an id, when it happened, and what it says. */
export interface EvidenceItem {
  readonly id: string
  readonly at: string
  /** A short description: a report's summary, an Input's text, a tool result's first line. */
  readonly text: string
}

/**
 * Whether a Ticket may be reviewed now, given when it last was.
 *
 * The plan spends at most one review per Ticket per window, because a stuck Ticket would otherwise cost a model call
 * every poll for as long as it stays stuck — the exact case the review exists for would be the one that drains the
 * budget. `lastAt` is when the previous review ran, or undefined when it never has.
 * @param lastAt - the previous review's time, in milliseconds, or undefined.
 * @param now - the clock to compare against, in milliseconds.
 */
export const reviewDue = (lastAt: number | undefined, now: number): boolean =>
  lastAt === undefined || now - lastAt >= REVIEW_LIMITS.perTicketMs

/**
 * The bounded window a review is given: what the plan allows, so a review can never cost more than this.
 */
export const REVIEW_LIMITS = {
  /** Events one review may read. */
  events: 100,
  /** Characters of the whole window, past which the oldest items are dropped. */
  chars: 32 * 1024,
  /** Output tokens the model may spend, enforced by the caller that owns the call. */
  outputTokens: 1000,
  /** Wall clock, after which the review is `unknown` rather than late. */
  timeoutMs: 30_000,
  /** Per-Ticket spacing, so a stuck Ticket cannot consume a model budget every round. */
  perTicketMs: 10 * 60_000,
} as const

/** The Ticket facts a review prompt names, kept as data so a test can assert what a model would see. */
export interface ReviewRequest {
  readonly ticketId: string
  readonly title: string
  readonly report?: { state: string; summary: string; at: string }
  readonly evidence: readonly EvidenceItem[]
}

/** Whom to ask, and with what budget; the caller owns the provider call and enforces the limits above. */
export type ReviewFn = (request: ReviewRequest, signal: AbortSignal) => Promise<string>

/** What a review produced, and whether it may be used. */
export interface ReviewOutcome {
  readonly verdict: ReviewVerdict
  /** Set when the review could not be used: a bad shape, an invented citation, a timeout, or a failed call. */
  readonly problem?: string
}

/**
 * The window of a Ticket's record a review may read.
 *
 * Items are taken newest first, because the newest decide whether work continues, and the window stops at either limit.
 * A `progress` report is included but labelled: the plan refuses to count a self-report of work as evidence, and the
 * prompt says so, so the model cannot be led into treating "still working" as new information.
 * @param ticket - the open Ticket under review.
 * @param extra - evidence the monitor collected beyond what the Ticket records, such as tool results.
 */
export function reviewWindow(ticket: Ticket, extra: readonly EvidenceItem[] = []): EvidenceItem[] {
  const assignment = ticket.assignments.at(-1)
  const items: EvidenceItem[] = [...extra]
  if (assignment?.report) {
    items.push({ id: `report:${assignment.id}:${assignment.report.at}`, at: assignment.report.at,
      text: `Report ${assignment.report.state}: ${assignment.report.summary}` })
  }
  // An Input carries text only in some shapes: a person's message, a typed note, a fact given from other work. The rest
  // record a Decision or a Policy change, which are not evidence of work and so are left out of the window.
  for (const input of ticket.inputs) {
    const text = 'text' in input ? input.text : 'note' in input ? input.note : undefined
    if (text) items.push({ id: `input:${input.id}`, at: input.at, text: `Input from a person: ${text}` })
  }
  const ordered = items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const kept: EvidenceItem[] = []
  let chars = 0
  for (const item of ordered) {
    if (kept.length >= REVIEW_LIMITS.events) break
    if (chars + item.text.length > REVIEW_LIMITS.chars) break
    kept.push(item)
    chars += item.text.length
  }
  return kept
}

/**
 * The outermost `{…}` of a reply, or undefined when it holds none.
 *
 * Braces are counted rather than searched from the end, so a reply with two objects, or with a brace inside a string,
 * still yields the first complete one. Text outside it is discarded: a model's "here is my answer" preamble is not a
 * reason to throw away an answer that is otherwise right, while the schema and the citation check still refuse a
 * reply that is actually wrong.
 */
function extractObject(raw: string): string | undefined {
  const start = raw.indexOf('{')
  if (start === -1) return undefined
  let depth = 0
  let quoted = false
  let escaped = false
  for (let index = start; index < raw.length; index++) {
    const char = raw[index]
    if (escaped) { escaped = false; continue }
    if (char === '\\') { escaped = true; continue }
    if (char === '"') { quoted = !quoted; continue }
    if (quoted) continue
    if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return raw.slice(start, index + 1)
    }
  }
  return undefined
}

/**
 * Validates a review's answer against the window it was given.
 *
 * A citation the window does not hold makes the whole answer unusable rather than partially trusted: a model that
 * invents one id has told the reader its reasons are not grounded, and picking the citations it did get right would
 * launder that.
 * @param raw - the model's reply, as text.
 * @param window - the evidence the model was shown.
 */
export function parseReview(raw: string, window: readonly EvidenceItem[]): ReviewOutcome {
  // A model that was told "JSON only" still often wraps the object in a sentence or a code fence. Extracting the
  // outermost braces is what makes a correct answer usable; requiring the whole reply to be the object rejected
  // answers that were right, which is what a real call did. The window and the schema still decide validity, so a
  // reply that names an invented id or misses a field is refused exactly as before.
  const extracted = extractObject(raw)
  if (extracted === undefined) {
    return { verdict: { verdict: 'unknown', reason: 'The review did not answer with JSON', evidence: [] },
      problem: `Unreadable review: ${raw.trim() ? `no JSON object in ${raw.length} character(s)` : 'the answer was empty'}` }
  }
  let parsed: unknown
  try { parsed = JSON.parse(extracted) } catch (error) {
    return { verdict: { verdict: 'unknown', reason: 'The review did not answer with JSON', evidence: [] },
      problem: `Unreadable review: ${error instanceof Error ? error.message : String(error)}` }
  }
  const result = ReviewVerdictSchema.safeParse(parsed)
  if (!result.success) {
    return { verdict: { verdict: 'unknown', reason: 'The review did not answer with the required shape', evidence: [] },
      problem: `Invalid review: ${result.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join('; ')}` }
  }
  const value = result.data
  const known = new Set(window.map(item => item.id))
  const invented = value.evidence.filter(id => !known.has(id))
  if (invented.length) {
    return { verdict: { verdict: 'unknown', reason: 'The review cited evidence it was not shown', evidence: [] },
      problem: `Invented evidence: ${invented.join(', ')}` }
  }
  return { verdict: value }
}

/**
 * Runs one review under the plan's limits.
 *
 * A timeout, a thrown call, or an unusable answer all answer `unknown`: the plan forbids turning a missing answer into
 * either "healthy" or "stalled", because both would be a claim the evidence does not support.
 * @param ticket - the Ticket under review.
 * @param review - the caller-owned provider call.
 * @param options - the extra evidence and a clock/spacing the caller controls.
 */
export async function runReview(ticket: Ticket, review: ReviewFn, options: {
  extraEvidence?: readonly EvidenceItem[]
  signal?: AbortSignal
  timeoutMs?: number
} = {}): Promise<ReviewOutcome> {
  const window = reviewWindow(ticket, options.extraEvidence ?? [])
  if (!window.length) return { verdict: { verdict: 'unknown', reason: 'The Ticket holds no evidence to review', evidence: [] },
    problem: 'Empty window' }
  const request: ReviewRequest = { ticketId: ticket.id, title: ticket.title,
    ...ticket.assignments.at(-1)?.report ? { report: ticket.assignments.at(-1)!.report! } : {}, evidence: window }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? REVIEW_LIMITS.timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  try {
    const raw = await review(request, signal)
    return parseReview(raw, window)
  } catch (error) {
    return { verdict: { verdict: 'unknown', reason: 'The review did not complete', evidence: [] },
      problem: `Review failed: ${error instanceof Error ? error.message : String(error)}` }
  } finally { clearTimeout(timeout) }
}

/**
 * The prompt a review is asked with, so its wording is tested rather than written twice.
 *
 * It names what counts and what does not: code written must point at a tool result, verified must point at a test
 * result, and a repeated `progress` report is not new work.
 * @param request - the bounded window built by `reviewWindow`.
 */
export function reviewPrompt(request: ReviewRequest): string {
  return [
    'You are checking whether a Ticket is actually progressing. You are not planning work and not judging its quality.',
    `Ticket: ${request.title}`,
    request.report ? `Latest report: ${request.report.state} — ${request.report.summary}` : 'No report yet.',
    'Evidence window (newest first):',
    ...request.evidence.map(item => `- ${item.id} (${item.at}): ${item.text}`),
    'Answer with JSON only: {"verdict": "progress" | "no_progress" | "expected_wait" | "unknown", "reason": string, "evidence": string[]}.',
    'Rules: "progress" must cite an item that shows a new result. Code written must point at a tool result; verified must point at a test result.',
    'A repeated progress report is not new work. If the window cannot decide, answer "unknown" with the ids you would need.',
    'Cite only ids from the window above. An invented id makes your answer unusable.',
  ].join('\n')
}
