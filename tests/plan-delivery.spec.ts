import { describe, expect, it } from 'vitest'
import { DshExecutor, planSessionId, type ExecutorHost } from '../src/executor/dsh.ts'
import type { Ticket } from '../src/core/model.ts'

const TICKET = '626db8577c612614238b375b304da7f7'
const INPUT = 'input-1'
const AT = '2026-11-05T07:36:24.648Z'

/**
 * A plan Ticket with two running items and one undelivered human message. Each item runs in its own Session, so the
 * delivery must reach both of them even though `runningAssignment` only ever names the first.
 */
const fanoutTicket = (): Ticket => ({
  id: TICKET, title: 'write two summaries', decisionId: 'd',
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'chat', id: 'a' } },
  channels: [],
  assignments: [
    { id: 'a1', state: 'running', createdAt: AT, subtask: { planId: 'p1', subtaskId: 't1' } },
    { id: 'a2', state: 'running', createdAt: AT, subtask: { planId: 'p1', subtaskId: 't2' } },
  ],
  inputs: [{ id: INPUT, kind: 'trigger', triggerId: 'trig', at: AT, human: true }],
  undelivered: [INPUT],
  createdAt: AT, updatedAt: AT,
  origin: { triggerId: 'origin', triggerIds: ['origin'] },
} as never)

/**
 * The smallest host that drives `deliverQueued`: agents.get returns an idle agent so neither item's Session is rebuilt,
 * triggers.get returns nothing so the trigger card stays minimal, and inputsDelivered clears the queue the way the real
 * Engine does so the delivery loop terminates after one pass.
 */
const hostFor = (ticket: Ticket) => {
  const prompts: string[] = []
  const delivered: { ticketId: string; assignmentId: string; inputIds: string[] }[] = []
  const failed: string[] = []
  const host = {
    context: { agents: { get: () => ({ status: 'idle' }) } },
    store: {
      tickets: { get: () => ticket, open: () => [], save: () => {} },
      triggers: { get: () => undefined },
      settings: () => ({ executor: { maxWorkers: 3 } }),
      set: () => {}, atomic: (work: () => void) => work(), afterCommit: (work: () => void) => work(),
    },
    engine: {
      inputsDelivered: (ticketId: string, assignmentId: string, inputIds: string[]) => {
        delivered.push({ ticketId, assignmentId, inputIds })
        ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id))
      },
      deliveryFailed: (_ticketId: string, _assignmentId: string, error: string) => { failed.push(error) },
      assignmentStarted: () => {}, inputsRead: () => {}, turnEnded: () => {}, report: () => undefined,
      assignmentInterrupted: () => {},
    },
    effects: { enqueue: () => {}, handle: () => {} },
    sessions: {
      ensure: async () => {},
      prompt: (sessionId: string) => { prompts.push(sessionId); return Promise.resolve(true) },
      promptedId: () => undefined, relay: () => {}, holds: () => [],
    },
    health: {}, machine: { stateDir: '' }, lifetime: new AbortController().signal,
    closing: () => false, paused: () => false, environment: () => [],
    sourceLink: async () => ({}), repliedTo: () => undefined,
  } as unknown as ExecutorHost
  return { host, prompts, delivered, failed }
}

describe('delivering a message while a plan runs', () => {
  it('delivers an Input to every running item and records exactly one delivery', async () => {
    const ticket = fanoutTicket()
    const { host, prompts, delivered, failed } = hostFor(ticket)
    const executor = new DshExecutor(host)
    await (executor as unknown as { deliverQueued(ticketId: string): Promise<void> }).deliverQueued(TICKET)

    // Both items read the message; the second one is not abandoned by a liveness check that only sees the first.
    expect(prompts).toEqual([planSessionId(TICKET, 't1'), planSessionId(TICKET, 't2')])
    // One delivery is recorded, named after the first running assignment, and the Input leaves the queue.
    expect(delivered).toEqual([{ ticketId: TICKET, assignmentId: 'a1', inputIds: [INPUT] }])
    expect(ticket.undelivered).toEqual([])
    expect(failed).toEqual([])
  })
})
