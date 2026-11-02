/**
 * Which diagnoses are worth saying again.
 *
 * A watchdog that repeats a stuck Ticket on every poll teaches its reader to ignore it, and then a real stagnation
 * goes unnoticed. The rule this module applies is the one a person would: say it when it starts, stay quiet while it
 * holds, and say it once when it clears or changes. That is what turns a poll into a notice.
 *
 * Time is part of the record rather than of the comparison, so a report can say how long a status has held and a
 * caller can decide how often to remind. Nothing here reads the store.
 */
import type { AlertRecord } from '../kv.ts'
import type { ProgressEntry } from './progress-watch.ts'

/** What a poll should do about one Ticket, given what it last said and what it says now. */
export type AlertAction =
  /** The status is new for this Ticket: say it. */
  | { readonly kind: 'raised' }
  /** The status is unchanged: stay quiet, but keep counting so a later report can say how long. */
  | { readonly kind: 'repeated'; readonly rounds: number; readonly heldMs: number }
  /** The status changed from a concern to something fine: say that it cleared. */
  | { readonly kind: 'cleared'; readonly previous: string; readonly heldMs: number }
  /** The status changed between concerns: say the new one, and name the old. */
  | { readonly kind: 'changed'; readonly previous: string }

/** Statuses that are a concern worth announcing. A `moving` Ticket is fine and needs no notice. */
const CONCERN = new Set(['suspect', 'no_progress', 'session_missing', 'queued', 'unknown'])

/** Whether this status is something a person should hear about. */
export const isConcern = (status: ProgressEntry['status']): boolean => CONCERN.has(status)

/**
 * Decides what to say about one Ticket.
 *
 * `previous` is what the last poll said, or undefined when this Ticket has not been reported before. `now` is the
 * current time in milliseconds, and the record's `since` is used to measure how long the status has held.
 * @param entry - the diagnosis from this poll.
 * @param previous - the record the last poll wrote, or undefined.
 * @param now - the current time in milliseconds.
 */
export function alertAction(entry: ProgressEntry, previous: AlertRecord | undefined, now: number): AlertAction {
  const heldMs = previous ? Math.max(0, now - Date.parse(previous.since)) : 0
  // A Ticket that is fine says nothing at all, whether or not it was announced before. `rounds` counts the polls that
  // have reported this status, so a Ticket that was never a concern holds no count to raise.
  if (!isConcern(entry.status)) {
    return previous && isConcern(previous.status as ProgressEntry['status'])
      ? { kind: 'cleared', previous: previous.status, heldMs }
      : { kind: 'repeated', rounds: previous?.rounds ?? 0, heldMs }
  }
  if (!previous) return { kind: 'raised' }
  if (previous.status === entry.status) return { kind: 'repeated', rounds: previous.rounds + 1, heldMs }
  // It was fine before and is a concern now: that is a raise, not a change.
  return isConcern(previous.status as ProgressEntry['status'])
    ? { kind: 'changed', previous: previous.status }
    : { kind: 'raised' }
}

/**
 * The record this poll should leave behind.
 *
 * Written for every Ticket the poll saw, so a Ticket that clears keeps enough history for the next poll to notice that
 * it cleared and not announce it twice. `since` moves only when the status changes, which is what makes `heldMs`
 * meaningful.
 * @param entry - the diagnosis from this poll.
 * @param previous - the record the last poll wrote, or undefined.
 * @param now - the current time in milliseconds.
 */
export function alertRecord(entry: ProgressEntry, previous: AlertRecord | undefined, now: number): AlertRecord {
  const at = new Date(now).toISOString()
  return previous && previous.status === entry.status
    ? { status: entry.status, since: previous.since, rounds: previous.rounds + 1, lastAt: at }
    : { status: entry.status, since: at, rounds: 1, lastAt: at }
}
