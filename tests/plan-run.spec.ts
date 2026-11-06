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

const draft = (items: Array<{ id: string; depends?: string[] }>): unknown => ({
  subtasks: items.map((item, index) => ({ id: item.id, title: `第 ${index + 1} 项`, task_kind: 'writer', depends_on: item.depends ?? [], artifacts: [] })),
})

/** A plan run the host would have produced, with host ids t1..tn in model order. */
const run = (items: Array<{ id: string; depends?: string[] }>, id = 'plan-1'): PlanRun => ({
  id,
  state: 'running',
  limits: { maxSubtasks: 6, subtaskTimeoutMs: 1_200_000, totalTimeoutMs: 3_600_000 },
  subtasks: planFrom(draft(items) as never, { maxSubtasks: 6 }),
  createdAt: at,
  updatedAt: at,
})

/** Reports the way the executor does: the Session names the item, so the report is routed by that name. */
const report = (engine: Engine, ticketId: string, assignment: Assignment, state: string, summary: string) => {
  // The mock executor never calls back, so the test does what it would: the item is pending until its Session starts.
  try { engine.assignmentStarted(ticketId, assignment.id) } catch { /* already running */ }
  return engine.report(ticketId, { state: state as never, summary }, { subtaskId: assignment.subtask!.subtaskId })
}
function harness({ plan, split = true, clock = () => at }: { plan?: PlanSwitch; split?: boolean; clock?: () => string } = {}) {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const requests: Candidate[] = []
  const assessor: Assessor = { request: vi.fn((candidate: Candidate) => { requests.push(candidate) }), release: vi.fn() }
  const starts: [Ticket, Assignment][] = []
  const subtaskStarts: [Ticket, Assignment][] = []
  const executor: Executor = {
    start: vi.fn((ticket: Ticket, assignment: Assignment) => { starts.push([ticket, assignment]) }),
    ...split ? { startSubtask: vi.fn((ticket: Ticket, assignment: Assignment) => { subtaskStarts.push([ticket, assignment]) }) } : {},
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
  const engine = new Engine({
    repo, scope, policy: () => policy, assessor, executor, outbox: queued,
    ...plan ? { plan } : {},
    now: clock,
  })
  const accept = (id: string, text: string): string => {
    engine.receive(trigger(id, text))
    engine.evaluateDue()
    const candidate = requests.at(-1)!
    const decision = engine.decide(candidate.triggers[0]!.id, {
      kind: 'accept', evalId: candidate.evalId, title: '三份周报', scope: 'H:\\study', taskKind: 'writer', reason: 'requested',
    } as never)
    return decision.ticketId!
  }
  return { engine, repo, outbox, starts, subtaskStarts, accept }
}

describe('a ticket that is split into a plan', () => {
  it('starts nobody while the plan is being asked for', () => {
    const asked: string[] = []
    const h = harness({ plan: { wanted: () => true, request: (_ticket, id) => { asked.push(id) } } })
    const ticketId = h.accept('1', '写三份周报')
    expect(asked).toEqual([ticketId])
    expect(h.starts).toHaveLength(0)
    expect(h.subtaskStarts).toHaveLength(0)
  })

  it('starts every item with no dependencies at once, each on its own assignment', () => {
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '写三份周报')
    h.engine.planReady(ticketId, run([{ id: 'a' }, { id: 'b' }]))
    expect(h.subtaskStarts).toHaveLength(2)
    expect(h.subtaskStarts.map(([, assignment]) => assignment.subtask)).toEqual([
      { planId: 'plan-1', subtaskId: 't1' }, { planId: 'plan-1', subtaskId: 't2' },
    ])
    expect(h.starts).toHaveLength(0)
  })

  it('holds an item until the one it depends on is done, then starts it', () => {
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '先写大纲再写正文')
    h.engine.planReady(ticketId, run([{ id: 'a' }, { id: 'b', depends: ['a'] }]))
    expect(h.subtaskStarts.map(([, assignment]) => assignment.subtask!.subtaskId)).toEqual(['t1'])
    report(h.engine, ticketId, h.subtaskStarts[0]![1], 'ready', '大纲写好了')
    expect(h.subtaskStarts.map(([, assignment]) => assignment.subtask!.subtaskId)).toEqual(['t1', 't2'])
  })

  it('skips what sits behind a failed item and ends the ticket saying what was done', () => {
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '先写大纲再写正文')
    h.engine.planReady(ticketId, run([{ id: 'a' }, { id: 'b', depends: ['a'] }]))
    report(h.engine, ticketId, h.subtaskStarts[0]![1], 'failed', '大纲写不出来')
    const ticket = h.repo.tickets.get(ticketId)!
    expect(ticket.plans![0]!.subtasks.map(task => task.state)).toEqual(['failed', 'skipped'])
    expect(ticket.ended).toMatchObject({ by: 'executor', outcome: 'dropped' })
    expect(ticket.ended?.reason).toContain('0/2 done')
    expect(h.subtaskStarts).toHaveLength(1)
    // The closing reply belongs to whichever worker reported last, so the round states itself in one line.
    expect(h.outbox.map(message => message.text).join('\n')).toContain('This Ticket ran as 2 items: t1 failed, t2 skipped')
  })

  it('fails an item whose worker never reports, once its own deadline passes', () => {
    let clock = at
    const h = harness({ plan: { wanted: () => true, request: () => {} }, clock: () => clock })
    const ticketId = h.accept('1', '写两份')
    const plan = run([{ id: 'a' }, { id: 'b' }])
    plan.limits = { maxSubtasks: 6, subtaskTimeoutMs: 1, totalTimeoutMs: 10 ** 9 }
    h.engine.planReady(ticketId, plan)
    clock = '2026-11-05T00:00:05.000Z'
    // Silence is not progress: the sweep is what turns a worker that never came back into a settled item.
    h.engine.evaluateDue()
    const ticket = h.repo.tickets.get(ticketId)!
    expect(ticket.plans![0]!.subtasks.map(task => task.state)).toEqual(['failed', 'failed'])
    expect(ticket.ended).toMatchObject({ by: 'executor', outcome: 'dropped' })
    expect(ticket.ended?.reason).toContain('0/2 done')
  })

  it('ends the ticket as completed once every item is done', () => {
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '写三份周报')
    h.engine.planReady(ticketId, run([{ id: 'a' }, { id: 'b' }]))
    for (const [, assignment] of h.subtaskStarts) report(h.engine, ticketId, assignment, 'ready', 'done')
    const ticket = h.repo.tickets.get(ticketId)!
    expect(ticket.ended).toMatchObject({ by: 'executor', outcome: 'completed' })
    expect(ticket.ended?.reason).toBeUndefined()
  })

  it('keeps a sub-task running when its worker only reports progress', () => {
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '写三份周报')
    h.engine.planReady(ticketId, run([{ id: 'a' }]))
    report(h.engine, ticketId, h.subtaskStarts[0]![1], 'waiting', 'still working')
    expect(h.repo.tickets.get(ticketId)!.plans![0]!.subtasks[0]!.state).toBe('running')
  })

  it('runs the request as one piece of work when the plan could not be produced, rather than dropping it', () => {
    // A plan is an optimisation: splitting one request into items lets several workers run at once, and a request that
    // cannot be split is still work a single worker can do. Ending the Ticket here lost a request nobody refused —
    // measured, an accepted request disappeared this way when the planning call answered with nothing twice.
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '寫三份週報')
    h.engine.planFailed(ticketId, 'the planning call finished without an answer')
    const ticket = h.repo.tickets.get(ticketId)!
    expect(ticket.ended).toBeUndefined()
    // The Assignment the accept created had never run; it is the one now launched.
    expect(h.starts).toHaveLength(1)
    // And the worker is told why it is doing the whole request alone.
    expect(ticket.inputs.filter(input => input.kind === 'text').map(input => input.text).join(' '))
      .toContain('without an answer')
  })
  it('keeps the single worker when the host does not split, and when the executor cannot run one item per session', () => {
    const off = harness()
    off.accept('1', '写三份周报')
    expect(off.starts).toHaveLength(1)

    const cannot = harness({ plan: { wanted: () => true, request: () => {} }, split: false })
    const ticketId = cannot.accept('1', '写三份周报')
    cannot.engine.planReady(ticketId, run([{ id: 'a' }]))
    // No `startSubtask`, so the item falls back to the Ticket's own worker rather than never starting at all.
    expect(cannot.subtaskStarts).toHaveLength(0)
    expect(cannot.starts).toHaveLength(1)
  })

  it('ignores a plan that arrives after the ticket ended', () => {
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '写三份周报')
    // Ended by a person, so a plan arriving afterwards has nothing left to start it.
    h.engine.stopTicket(ticketId, 'a person stopped it')
    h.engine.planReady(ticketId, run([{ id: 'a' }], 'plan-late'))
    expect(h.subtaskStarts).toHaveLength(0)
  })

  it('does not start the same plan twice', () => {
    const h = harness({ plan: { wanted: () => true, request: () => {} } })
    const ticketId = h.accept('1', '写三份周报')
    h.engine.planReady(ticketId, run([{ id: 'a' }]))
    h.engine.planReady(ticketId, run([{ id: 'a' }]))
    expect(h.subtaskStarts).toHaveLength(1)
    expect(h.repo.tickets.get(ticketId)!.plans).toHaveLength(1)
  })
})