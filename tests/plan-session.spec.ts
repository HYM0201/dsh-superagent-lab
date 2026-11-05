import { describe, expect, it } from 'vitest'
import { launchFailureBelongs, planSessionId, runningItems, sessionsOf, sessionOf, ticketOfSession, workerSessionId } from '../src/executor/dsh.ts'
import type { Assignment, Ticket } from '../src/core/model.ts'

const TICKET = '626db8577c612614238b375b304da7f7'

const assignment = (subtask?: { planId: string; subtaskId: string }): Assignment =>
  ({ id: 'a1', state: 'pending', createdAt: '2026-11-05T00:00:00.000Z', ...subtask ? { subtask } : {} })

describe('worker sessions for a split ticket', () => {
  it('names the session after the ticket and the item, so two items never share one', () => {
    expect(planSessionId(TICKET, 't1')).toBe(`worker-task-${TICKET}-t1`)
    expect(planSessionId(TICKET, 't2')).not.toBe(planSessionId(TICKET, 't1'))
    expect(sessionOf(TICKET, assignment({ planId: 'p1', subtaskId: 't2' }))).toBe(`worker-task-${TICKET}-t2`)
  })

  it('keeps the ticket session for an assignment that is not an item of a plan', () => {
    expect(sessionOf(TICKET, assignment())).toBe(workerSessionId(TICKET))
  })

  it('reads the ticket back from either kind of session, and nothing from a session that is not a worker', () => {
    expect(ticketOfSession(workerSessionId(TICKET))).toBe(TICKET)
    expect(ticketOfSession(planSessionId(TICKET, 't1'))).toBe(TICKET)
    expect(ticketOfSession('session-dc4aa9b3-a2c9-4336-a635-977cb6cc8037')).toBeUndefined()
    expect(ticketOfSession('worker-task-')).toBeUndefined()
  })
})

const ticketWith = (states: Array<'pending' | 'running' | 'ended'>): Ticket => ({
  id: TICKET, title: 't', decisionId: 'd', mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'chat', id: 'a' } },
  channels: [], assignments: states.map((state, index) => ({ id: `a${index + 1}`, state, createdAt: '2026-11-05T00:00:00.000Z' })),
  inputs: [], undelivered: [], createdAt: '2026-11-05T00:00:00.000Z', updatedAt: '2026-11-05T00:00:00.000Z',
  origin: { triggerId: '1', triggerIds: ['1'] },
} as never)

describe('a launch failure of one item of a plan', () => {
  it('belongs to that item even when another item was created after it', () => {
    const ticket = ticketWith(['running', 'running'])
    // The first item is not the latest: the old rule compared against the last assignment and dropped this failure.
    expect(launchFailureBelongs(ticket, 'a1')).toBe(true)
    expect(launchFailureBelongs(ticket, 'a2')).toBe(true)
  })

  it('is ignored for an item that already ended, or for an assignment this ticket never had', () => {
    const ticket = ticketWith(['ended', 'running'])
    expect(launchFailureBelongs(ticket, 'a1')).toBe(false)
    expect(launchFailureBelongs(ticket, 'a9')).toBe(false)
  })
})

describe('the sessions of a ticket', () => {
  it('names one Session per item, so a stop reaches every item a plan runs', () => {
    const ticket = ticketWith(['running', 'running'])
    ticket.assignments[0]!.subtask = { planId: 'p1', subtaskId: 't1' }
    ticket.assignments[1]!.subtask = { planId: 'p1', subtaskId: 't2' }
    expect(sessionsOf(ticket)).toEqual([planSessionId(TICKET, 't1'), planSessionId(TICKET, 't2')])
  })

  it('falls back to the whole ticket as one Session for a single worker, and never repeats one', () => {
    const single = ticketWith(['running'])
    expect(sessionsOf(single)).toEqual([workerSessionId(TICKET)])
    const twice = ticketWith(['running', 'ended'])
    expect(sessionsOf(twice)).toEqual([workerSessionId(TICKET)])
  })
})
describe('the items a message reaches while a plan runs', () => {
  it('names every running item, so one sentence is read by all of them', () => {
    const ticket = ticketWith(['running', 'running', 'ended'])
    expect(runningItems(ticket).map(item => item.id)).toEqual(['a1', 'a2'])
  })

  it('names none once nothing of the plan is running', () => {
    expect(runningItems(ticketWith(['ended', 'pending']))).toEqual([])
  })
})
