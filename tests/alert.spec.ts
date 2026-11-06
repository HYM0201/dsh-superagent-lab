/**
 * Which diagnoses are said again.
 *
 * The cases that matter are the quiet ones: a status that holds must not be announced twice, and a Ticket that cleared
 * must be announced exactly once so a reader knows the layer noticed. A watchdog that repeats itself is a watchdog
 * nobody reads.
 */
import { describe, expect, it } from 'vitest'
import { alertAction, alertRecord, isConcern } from '../src/app/alert.ts'
import type { ProgressEntry } from '../src/app/progress-watch.ts'
import type { AlertRecord as Record } from '../src/kv.ts'

const NOW = Date.parse('2026-11-02T04:00:00Z')
const entryOf = (status: ProgressEntry['status']): ProgressEntry => ({ ticketId: 't1', status,
  reason: `timestamps say ${status}`, windows: { activityMs: 600_000, evidenceMs: 1_200_000, queueMs: 300_000 },
  checkedAt: new Date(NOW).toISOString() })
const recordOf = (status: string, sinceMs: number, rounds = 1): Record => ({ status, since: new Date(sinceMs).toISOString(),
  rounds, lastAt: new Date(sinceMs).toISOString() })

describe('which statuses are announced', () => {
  it('treats moving and the explained waits as fine', () => {
    expect(isConcern('moving')).toBe(false)
    expect(isConcern('expected_wait')).toBe(false)
  })
  it('treats every unexplained status as a concern', () => {
    for (const status of ['suspect', 'no_progress', 'session_missing', 'queued', 'unknown'] as const) {
      expect(isConcern(status)).toBe(true)
    }
  })
})

describe('what a poll says', () => {
  it('raises a concern the first time it sees one', () => {
    expect(alertAction(entryOf('suspect'), undefined, NOW)).toEqual({ kind: 'raised' })
  })
  it('stays quiet while the same concern holds, and counts the rounds', () => {
    const action = alertAction(entryOf('suspect'), recordOf('suspect', NOW - 30 * 60_000, 5), NOW)
    expect(action).toEqual({ kind: 'repeated', rounds: 6, heldMs: 30 * 60_000 })
  })
  it('says nothing at all about a Ticket that is fine and was never a concern', () => {
    expect(alertAction(entryOf('moving'), undefined, NOW)).toEqual({ kind: 'repeated', rounds: 0, heldMs: 0 })
  })
  it('says that a concern cleared, exactly once', () => {
    const action = alertAction(entryOf('moving'), recordOf('suspect', NOW - 40 * 60_000, 7), NOW)
    expect(action).toEqual({ kind: 'cleared', previous: 'suspect', heldMs: 40 * 60_000 })
  })
  it('does not clear twice: the second poll after a clear says nothing', () => {
    // A clear is announced once; the poll after it is fine and quiet again, and its count stays where the last raise left it.
    expect(alertAction(entryOf('moving'), recordOf('moving', NOW - 60_000, 1), NOW)).toEqual({ kind: 'repeated', rounds: 1, heldMs: 60_000 })
  })
  it('names the old concern when one concern becomes another', () => {
    expect(alertAction(entryOf('no_progress'), recordOf('suspect', NOW - 10 * 60_000, 3), NOW))
      .toEqual({ kind: 'changed', previous: 'suspect' })
  })
  it('raises rather than changes when the previous status was fine', () => {
    expect(alertAction(entryOf('suspect'), recordOf('moving', NOW - 60_000, 2), NOW)).toEqual({ kind: 'raised' })
  })
})

describe('the record a poll leaves', () => {
  it('keeps the first time a status was seen while it holds', () => {
    const kept = alertRecord(entryOf('suspect'), recordOf('suspect', NOW - 30 * 60_000, 5), NOW)
    expect(kept.status).toBe('suspect')
    expect(kept.since).toBe(new Date(NOW - 30 * 60_000).toISOString())
    expect(kept.rounds).toBe(6)
    expect(kept.lastAt).toBe(new Date(NOW).toISOString())
  })
  it('moves the first-seen time when the status changes', () => {
    const moved = alertRecord(entryOf('no_progress'), recordOf('suspect', NOW - 30 * 60_000, 5), NOW)
    expect(moved.status).toBe('no_progress')
    expect(moved.since).toBe(new Date(NOW).toISOString())
    expect(moved.rounds).toBe(1)
  })
})
