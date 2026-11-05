import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories } from '../src/core/index.ts'
import type { Assessor, Assignment, Candidate, EngineOptions, Executor, OutboundMessage, PlanSwitch, Policy, Ticket, Trigger } from '../src/core/index.ts'
import { planFrom } from '../src/core/plan-schema.ts'
import type { PlanRun } from '../src/core/plan.ts'

const member = { source: 'chat', id: 'alice' }
const at = '2026-11-05T00:00:00.000Z'

const trigger = (id: string, text: string): Trigger => ({
  id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: member, human: true,
  at, text, channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {},
})

/** A plan run with two independent items, as the host would have produced it. */
const run = (): PlanRun => ({
  id: 'plan-1',
  state: 'running',
  limits: { maxSubtasks: 6, subtaskTimeoutMs: 1_200_000, totalTimeoutMs: 3_600_000 },
  subtasks: planFrom({ subtasks: [
    { id: 'a', title: '第一项', task_kind: 'writer', depends_on: [], artifacts: [] },
    { id: 'b', title: '第二项', task_kind: 'writer', depends_on: [], artifacts: [] },
  ] } as never, { maxSubtasks: 6 }),
  createdAt: at,
  updatedAt: at,
})

function harness() {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const requests: Candidate[] = []
  const assessor: Assessor = { request: vi.fn((candidate: Candidate) => { requests.push(candidate) }), release: vi.fn() }
  const subtaskStarts: [Ticket, Assignment][] = []
  const executor: Executor = {
    start: vi.fn(),
    startSubtask: vi.fn((ticket: Ticket, assignment: Assignment) => { subtaskStarts.push([ticket, assignment]) }),
    deliver: vi.fn(), stop: vi.fn(),
  }
  const policy: Policy = {
    get version() { return 'v1' }, get paused() { return false }, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true, admitsInferred: () => true,
  }
  const scope: EngineOptions['scope'] = { scope: () => ({ listened: true, observed: false }) }
  const queued: EngineOptions['outbox'] = {
    send: message => { if (!outbox.some(item => item.id === message.id)) outbox.push(message) },
    status: id => (outbox.some(item => item.id === id) ? 'pending' : undefined),
    withdraw: () => {},
  }
  const plan: PlanSwitch = { wanted: () => true, request: () => {} }
  const engine = new Engine({ repo, scope, policy: () => policy, assessor, executor, outbox: queued, plan, now: () => at })
  engine.receive(trigger('1', '把三份周报写出来'))
  engine.evaluateDue()
  const candidate = requests.at(-1)!
  const ticketId = engine.decide(candidate.triggers[0]!.id, {
    kind: 'accept', evalId: candidate.evalId, title: '三份周报', scope: 'H:\\study', taskKind: 'writer', reason: 'requested',
  } as never).ticketId!
  engine.planReady(ticketId, run())
  const ticket = repo.tickets.get(ticketId)!
  const [first, second] = ticket.assignments.filter(item => item.subtask)
  // What the executor reports when each worker's Session actually starts: an item is pending until then.
  engine.assignmentStarted(ticketId, first!.id)
  engine.assignmentStarted(ticketId, second!.id)
  return { engine, repo, ticketId, first: first!, second: second! }
}

const assignmentOf = (repo: MemoryRepositories, ticketId: string, id: string) =>
  repo.tickets.get(ticketId)!.assignments.find(item => item.id === id)!

describe('a report from an item of a plan', () => {
  it('routes each report to the assignment of the session it came from', () => {
    const h = harness()
    // The second item reports first: with "the running assignment" it would have been recorded against the first.
    h.engine.report(h.ticketId, { state: 'ready', summary: '第二项写完了' }, { subtaskId: h.second.subtask!.subtaskId })
    h.engine.report(h.ticketId, { state: 'ready', summary: '第一项写完了' }, { subtaskId: h.first.subtask!.subtaskId })
    expect(assignmentOf(h.repo, h.ticketId, h.second.id).report?.summary).toBe('第二项写完了')
    expect(assignmentOf(h.repo, h.ticketId, h.first.id).report?.summary).toBe('第一项写完了')
    expect(h.repo.tickets.get(h.ticketId)!.plans![0]!.subtasks.map(item => item.state)).toEqual(['done', 'done'])
  })

  it('records a turn end on the item that ended it, not on the first one running', () => {
    const h = harness()
    h.engine.turnEnded(h.ticketId, h.second.id)
    expect(assignmentOf(h.repo, h.ticketId, h.second.id).idleAt).toBeDefined()
    expect(assignmentOf(h.repo, h.ticketId, h.first.id).idleAt).toBeUndefined()
  })

  it('keeps a settled item settled when the same item reports again', () => {
    const h = harness()
    const item = h.first.subtask!.subtaskId
    h.engine.report(h.ticketId, { state: 'ready', summary: '第一项写完了' }, { subtaskId: item })
    // Refused (the item has no running assignment any more) or accepted: either way the second report must not reopen
    // the item, because the plan has already moved on from it.
    try { h.engine.report(h.ticketId, { state: 'ready', summary: '又写了一遍' }, { subtaskId: item }) } catch { /* refused */ }
    const settled = h.repo.tickets.get(h.ticketId)!.plans![0]!.subtasks.find(entry => entry.id === item)!
    expect(settled.state).toBe('done')
    expect(settled.result?.summary).toBe('第一项写完了')
  })

  it('stops the plan with the ticket, instead of leaving its items running', () => {
    const h = harness()
    h.engine.stopTicket(h.ticketId, 'a person stopped it')
    const plan = h.repo.tickets.get(h.ticketId)!.plans![0]!
    expect(plan.state).toBe('stopped')
    expect(plan.subtasks.map(item => item.state)).toEqual(['failed', 'failed'])
    expect(plan.subtasks[0]!.reason).toBe('a person stopped it')
  })

  it('leaves the single-worker path unchanged', () => {
    const repo = new MemoryRepositories()
    const requests: Candidate[] = []
    const assessor: Assessor = { request: vi.fn((candidate: Candidate) => { requests.push(candidate) }), release: vi.fn() }
    const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
    const policy: Policy = {
      get version() { return 'v1' }, get paused() { return false }, evalTimeoutMs: 60_000,
      gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
      revalidate: () => true, admitsInferred: () => true,
    }
    const scope: EngineOptions['scope'] = { scope: () => ({ listened: true, observed: false }) }
    const queued: EngineOptions['outbox'] = { send: () => {}, status: () => undefined, withdraw: () => {} }
    const engine = new Engine({ repo, scope, policy: () => policy, assessor, executor, outbox: queued, now: () => at })
    engine.receive(trigger('1', '建 ok.txt'))
    engine.evaluateDue()
    const candidate = requests.at(-1)!
    const ticketId = engine.decide(candidate.triggers[0]!.id, {
      kind: 'accept', evalId: candidate.evalId, title: '建 ok.txt', scope: 'H:\\study', taskKind: 'ops', reason: 'requested',
    } as never).ticketId!
    const ended = engine.report(ticketId, { state: 'ready', summary: 'done' })
    expect(ended.ended?.outcome).toBe('completed')
  })
})