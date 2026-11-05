/**
 * The progress layer a watchdog checks: whether a running Ticket is actually moving, past whether its process is alive.
 *
 * `watchdog-loop.ps1` can see that the API answers. `model-watch.ts` can see that the models exist. Neither can see a
 * worker that keeps reporting `progress` while reading the same file twelve times. This module separates three times a
 * Ticket has — activity, evidence, and report — and turns them into one diagnosis per open Ticket.
 *
 * A diagnosis is advice for a person. It never writes `Ticket.report`, never raises or clears `Attention`, and never
 * retries or stops a Ticket: those change what the domain believes, and the domain's rules are the Router's to apply.
 */
import type { Ticket } from '../core/index.ts'
import { sessionOf } from '../executor/dsh.ts'
import type { Settings } from '../policy.ts'

/** What the monitor concluded about one open Ticket. None of these is a Report state, and none reaches one. */
export type ProgressStatus =
  /** Moving: a new event or a new piece of task evidence arrived inside the window. */
  | 'moving'
  /** Waiting by design: paused, an open question for a person, a `waiting` report, or ended work with no fresh input. */
  | 'expected_wait'
  /** Queued: an Assignment exists but no worker slot has taken it yet. */
  | 'queued'
  /** The Assignment claims to run, but the Session it names is missing. */
  | 'session_missing'
  /** Running with no new event inside the activity window; a long tool or subagent may explain it. */
  | 'suspect'
  /** No new task evidence inside the evidence window; the model review decides whether this is real stagnation. */
  | 'no_progress'
  /** Not enough to say; the review could not decide, or the evidence is thin. Never reported as healthy. */
  | 'unknown'

/** One Ticket's diagnosis, in the terms a person acts on. */
export interface ProgressEntry {
  readonly ticketId: string
  /** The Assignment the diagnosis is about; a Ticket between Assignments has none. */
  readonly assignmentId?: string
  readonly sessionId?: string
  readonly status: ProgressStatus
  /** Why, in one sentence, naming the time or report that produced the conclusion. */
  readonly reason: string
  /** When the Ticket last showed any activity: a report, an Input, or a Session event. */
  readonly lastActivityAt?: string
  /** When the Ticket last produced task evidence, which `progress` reports alone do not count as. */
  readonly lastEvidenceAt?: string
  /** How long each window was, so a reader knows which threshold fired. */
  readonly windows: { activityMs: number; evidenceMs: number }
  readonly checkedAt: string
}

/** The thresholds, in milliseconds; a deployment may widen them per machine. */
export interface WatchWindows {
  /** After this much silence with no event, a running Ticket becomes `suspect`. */
  readonly activityMs: number
  /** After this much silence with no task evidence, a running Ticket goes to the model review. */
  readonly evidenceMs: number
  /** How long a pending Assignment may wait for a free slot before the scheduling itself is the problem. */
  readonly queueMs: number
}

/** The defaults the plan sets: ten minutes of silence, twenty without evidence, five queued. */
export const DEFAULT_WINDOWS: WatchWindows = { activityMs: 10 * 60_000, evidenceMs: 20 * 60_000, queueMs: 5 * 60_000 }

/** What the monitor reads: the open Tickets, the settings, and the clock. */
export interface WatchInput {
  readonly tickets: readonly Ticket[]
  readonly settings: Settings
  readonly now: number
  /** True when a worker slot is free, which explains a pending Assignment and its absence explaining a stuck queue. */
  readonly slotFree: boolean
  /** Whether the Session named by an Assignment exists, or `undefined` where the host cannot answer. */
  readonly sessionExists?: (sessionId: string) => boolean | undefined
  readonly windows?: Partial<WatchWindows>
}

/** Reads a timestamp, or undefined when a stored value is absent or unreadable; a bad value must not read as "now". */
const at = (value: string | undefined): number | undefined => {
  if (!value) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** The latest of the timestamps given, ignoring absent ones. */
const latest = (...values: (number | undefined)[]): number | undefined => {
  const present = values.filter((value): value is number => value !== undefined)
  return present.length ? Math.max(...present) : undefined
}

/**
 * The Assignment the diagnosis is about: an open Ticket's latest one, which is the one a person is waiting on.
 * An ended Ticket has none, because its diagnosis stops mattering once it is closed.
 */
const currentAssignment = (ticket: Ticket): Ticket['assignments'][number] | undefined => ticket.assignments.at(-1)

/**
 * When this Ticket last produced task evidence, as far as the Ticket itself records it.
 *
 * The Ticket records a `progress` report with a summary and a time; that is a self-report of work, which the plan
 * explicitly refuses to count as evidence on its own. What it does record are the things a worker cannot fake by
 * repeating: a `ready` result, a person's Input, and the end of a turn that took work in. A `progress` report therefore
 * moves the activity time, and only the other three move the evidence time.
 */
export function evidenceAt(ticket: Ticket): number | undefined {
  const assignment = currentAssignment(ticket)
  const report = assignment?.report
  // A `ready` report names a verified result; blocked and failed name a stopped one, which is also information.
  const decisive = report && report.state !== 'progress' ? at(report.at) : undefined
  const inputs = ticket.inputs.map(input => at(input.at))
  return latest(decisive, assignment?.deliveredAt ? at(assignment.deliveredAt) : undefined,
    assignment?.idleAt ? at(assignment.idleAt) : undefined, ...inputs)
}

/** When this Ticket last showed activity: anything above, plus the mere fact of a report and of the Ticket's own update. */
export function activityAt(ticket: Ticket): number | undefined {
  const assignment = currentAssignment(ticket)
  return latest(evidenceAt(ticket), at(assignment?.report?.at), at(assignment?.createdAt), at(assignment?.startedAt),
    at(ticket.updatedAt), at(ticket.createdAt))
}

/**
 * Diagnoses one open Ticket.
 *
 * The order of the checks is the order of the plan's table, and each earlier one explains a later silence: a `waiting`
 * report means the worker is waiting by design, so an old activity time is expected rather than suspicious. That is why
 * `expected_wait` is decided before any silence threshold.
 * @param ticket - one open Ticket.
 * @param input - the settings, clock, slot state, and Session lookup.
 * @returns the diagnosis, which is advice and changes no Ticket state.
 */
export function diagnose(ticket: Ticket, input: WatchInput): ProgressEntry {
  const windows = { ...DEFAULT_WINDOWS, ...input.windows }
  const checkedAt = new Date(input.now).toISOString()
  const assignment = currentAssignment(ticket)
  const activity = activityAt(ticket)
  const evidence = evidenceAt(ticket)
  const base = { ticketId: ticket.id, ...assignment ? { assignmentId: assignment.id } : {},
    ...assignment ? { sessionId: sessionOf(ticket.id, assignment) } : {},
    ...activity !== undefined ? { lastActivityAt: new Date(activity).toISOString() } : {},
    ...evidence !== undefined ? { lastEvidenceAt: new Date(evidence).toISOString() } : {},
    windows: { activityMs: windows.activityMs, evidenceMs: windows.evidenceMs }, checkedAt }
  const since = (value: number | undefined): number => value === undefined ? Number.POSITIVE_INFINITY : input.now - value

  // An ended Ticket is not a stalled one; its last diagnosis stays readable but is not re-judged.
  if (ticket.ended) return { ...base, status: 'expected_wait', reason: `Ended ${ticket.ended.by === 'human' ? 'by a person' : 'by the host'} at ${ticket.ended.at}` }
  // Paused processing or an open question explains every silence the checks below would otherwise suspect.
  if (input.settings.paused) return { ...base, status: 'expected_wait', reason: 'Processing is paused' }
  if (ticket.attention) {
    return { ...base, status: 'expected_wait', reason: `Waiting for a person: ${ticket.attention.question}` }
  }
  const report = assignment?.report
  if (report?.state === 'waiting') return { ...base, status: 'expected_wait', reason: `Its worker reported waiting: ${report.summary}` }
  // A stopped worker stays stopped until a person acts, so its silence is expected once the report is older than the window.
  if (report && (report.state === 'blocked' || report.state === 'failed')) {
    const fresh = (at(assignment?.deliveredAt) ?? 0) >= (at(report.at) ?? 0)
    if (!fresh) return { ...base, status: 'expected_wait', reason: `Its worker reported ${report.state}: ${report.summary}` }
  }
  if (!assignment) return { ...base, status: 'expected_wait', reason: 'The Ticket has no Assignment yet' }
  if (assignment.state === 'pending') {
    const waited = since(at(assignment.createdAt))
    return input.slotFree && waited >= windows.queueMs
      ? { ...base, status: 'queued', reason: `Queued ${Math.round(waited / 1000)}s with a free worker slot: the launch itself is stuck` }
      : { ...base, status: 'queued', reason: `Queued ${Math.round(waited / 1000)}s waiting for a worker slot` }
  }
  // A Session the host cannot find means the Assignment claims work that no Session holds; a launch may still be making one.
  const sessionId = sessionOf(ticket.id, assignment)
  if (input.sessionExists) {
    const exists = input.sessionExists(sessionId)
    if (exists === false) return { ...base, status: 'session_missing', reason: `Assignment ${assignment.id} names Session ${sessionId}, which the host does not hold` }
  }
  // Activity is checked before evidence because it is the weaker claim: any event at all explains the silence, and a
  // worker that is visibly doing something must not be called stagnant just because it has not delivered a result yet.
  if (since(activity) >= windows.activityMs) {
    return { ...base, status: 'suspect', reason: `No event for ${Math.round(since(activity) / 1000)}s; a long tool or subagent may explain it` }
  }
  // An absent evidence time is not an infinitely old one: a worker that never delivered an Input and never reported a
  // result simply has no evidence yet, and its age is the Assignment's age rather than a number that outranks every
  // window. Measuring from the Assignment keeps a young worker out of `no_progress` and a long-running one inside it.
  const evidenceAge = evidence === undefined ? since(at(assignment.startedAt) ?? at(assignment.createdAt)) : since(evidence)
  if (evidenceAge >= windows.evidenceMs) {
    return { ...base, status: 'no_progress', reason: evidence === undefined
      ? `No task evidence yet after ${Math.round(evidenceAge / 1000)}s; a progress report alone does not count`
      : `No task evidence for ${Math.round(evidenceAge / 1000)}s; a progress report alone does not count` }
  }
  return { ...base, status: 'moving', reason: `Activity ${Math.round(since(activity) / 1000)}s ago, evidence ${evidence === undefined ? 'none yet' : `${Math.round(since(evidence) / 1000)}s ago`}` }
}

/**
 * Diagnoses every open Ticket, which is what the watchdog route answers.
 *
 * Tickets needing nothing are dropped from the answer rather than listed as `moving`: a monitor that reports every
 * healthy Ticket teaches a reader to ignore it, which is how a real stagnation goes unnoticed.
 * @param input - the open Tickets and the facts the diagnoses share.
 */
export function diagnoseAll(input: WatchInput): ProgressEntry[] {
  return input.tickets.filter(ticket => !ticket.ended).map(ticket => diagnose(ticket, input))
    .filter(entry => entry.status !== 'moving').sort((a, b) => a.ticketId.localeCompare(b.ticketId))
}
