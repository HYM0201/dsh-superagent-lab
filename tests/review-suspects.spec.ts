/**
 * The bridge from a timestamp diagnosis to an alert, checked without a provider.
 *
 * The four verdicts each change the entry differently, and the cases that must NOT change it are as important: a
 * failed call, an empty window, and an entry that was never suspect. Those are what keep a reader from learning to
 * ignore the layer.
 */
import { describe, expect, it, vi } from 'vitest'
import { reviewSuspects } from '../src/app/review-suspects.ts'
import type { ProgressEntry } from '../src/app/progress-watch.ts'
import type { Ticket } from '../src/core/index.ts'

/** An entry in the given status, with the fields the bridge reads. */
const entryOf = (status: ProgressEntry['status'], id = 't1'): ProgressEntry => ({ ticketId: id, status,
  reason: `timestamps say ${status}`, windows: { activityMs: 600_000, evidenceMs: 1_200_000, queueMs: 300_000 },
  checkedAt: '2026-11-02T02:00:00.000Z' })

/** A ticket with one report and no person inputs, so `reviewWindow` holds exactly that report. */
const ticketOf = (id = 't1'): Ticket => ({ id, title: 'Add a test', inputs: [], assignments: [{ id: 'a1', state: 'running',
  createdAt: '2026-11-02T01:00:00.000Z', report: { state: 'progress', summary: 'Wrote the file',
    at: '2026-11-02T01:10:00.000Z' } }] }) as never

/** The id `reviewWindow` gives the report of the ticket below, which is the only evidence it holds. */
const REPORT_ID = 'report:a1:2026-11-02T01:10:00.000Z'

/** A review that answers with the given verdict, citing the report the window actually holds. */
const answering = (verdict: string, reason = 'because', evidence: string[] = [REPORT_ID]) =>
  vi.fn(async () => JSON.stringify({ verdict, reason, evidence }))

describe('reviewSuspects', () => {
  it('clears a concern when the model finds the new result the timestamps could not see', async () => {
    const [result] = await reviewSuspects([entryOf('suspect')], () => ticketOf(), answering('progress'))
    expect(result!.entry.status).toBe('moving')
    expect(result!.entry.reason).toMatch(/^Reviewed: because/)
    expect(result!.verdict).toBe('progress')
  })
  it('turns a concern into a wait when the model says the silence is by design', async () => {
    const [result] = await reviewSuspects([entryOf('no_progress')], () => ticketOf(), answering('expected_wait'))
    expect(result!.entry.status).toBe('expected_wait')
  })
  it('keeps the concern and replaces the reason when the model confirms stagnation', async () => {
    const [result] = await reviewSuspects([entryOf('suspect')], () => ticketOf(), answering('no_progress'))
    expect(result!.entry.status).toBe('no_progress')
    expect(result!.entry.reason).toBe('Reviewed: because')
  })
  it('leaves the entry alone when the review cannot decide', async () => {
    const entry = entryOf('suspect')
    const [result] = await reviewSuspects([entry], () => ticketOf(), answering('unknown'))
    expect(result!.entry).toEqual(entry)
    expect(result!.verdict).toBe('unknown')
  })
  it('leaves the entry alone and records why when the call fails', async () => {
    const entry = entryOf('no_progress')
    const failing = vi.fn(async () => { throw new Error('provider refused') })
    const [result] = await reviewSuspects([entry], () => ticketOf(), failing)
    expect(result!.entry).toEqual(entry)
    expect(result!.unusable).toMatch(/provider refused/)
  })
  it('does not call the model for an entry that was never suspect', async () => {
    const review = vi.fn(async () => 'unused')
    const results = await reviewSuspects([entryOf('moving'), entryOf('queued')], () => ticketOf(), review)
    expect(review).not.toHaveBeenCalled()
    expect(results.map(r => r.entry.status)).toEqual(['moving', 'queued'])
  })
  it('passes an entry through untouched when its Ticket is gone, without calling the model', async () => {
    const review = vi.fn(async () => 'unused')
    const [result] = await reviewSuspects([entryOf('suspect')], () => undefined, review)
    expect(review).not.toHaveBeenCalled()
    expect(result!.entry.status).toBe('suspect')
  })
  it('keeps the list order and count', async () => {
    const results = await reviewSuspects([entryOf('moving', 'a'), entryOf('suspect', 'b'), entryOf('queued', 'c')],
      id => ticketOf(id), answering('progress'))
    expect(results.map(r => r.entry.ticketId)).toEqual(['a', 'b', 'c'])
    expect(results).toHaveLength(3)
  })

  it('skips a Ticket reviewed inside its spacing window, spending no call', async () => {
    const review = vi.fn(async () => 'unused')
    const now = 1_000_000
    const [result] = await reviewSuspects([entryOf('suspect')], () => ticketOf(), review,
      { now, lastReviewed: () => now - 60_000 })
    expect(review).not.toHaveBeenCalled()
    expect(result!.entry.status).toBe('suspect')
    expect(result!.skipped).toMatch(/Reviewed recently/)
  })
  it('asks again once the spacing window has passed', async () => {
    const review = answering('progress')
    const now = 1_000_000
    const [result] = await reviewSuspects([entryOf('suspect')], () => ticketOf(), review,
      { now, lastReviewed: () => now - 11 * 60_000 })
    expect(review).toHaveBeenCalled()
    expect(result!.entry.status).toBe('moving')
  })
})