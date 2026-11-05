/**
 * The deterministic progress monitor: which of the plan's diagnoses one Ticket gets, and why.
 *
 * Each case pins one rule from the plan's table. The point of the table is that an earlier explanation wins, so a
 * `waiting` report is never called a stall and a paused deployment is never called a stuck worker.
 */
import { describe, expect, it } from 'vitest'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import type { Assignment, Ticket } from '../src/core/index.ts'
import { DEFAULT_WINDOWS, activityAt, diagnose, diagnoseAll, evidenceAt } from '../src/app/progress-watch.ts'
import { planSessionId } from '../src/executor/dsh.ts'

const NOW = Date.parse('2026-11-01T12:00:00Z')
/** An ISO time this many minutes before `NOW`. */
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString()

/** Settings with processing on, as `diagnose` reads them. */
const running = (overrides: Partial<Settings> = {}): Settings => SettingsSchema.parse(overrides)

/** One Assignment in the state given, created and reported at the times given. */
const assignment = (state: Assignment['state'], overrides: Partial<Assignment> = {}): Assignment =>
  ({ id: 'a1', state, createdAt: ago(30), ...overrides })

/** A Ticket with one Assignment and no inputs, as a worker's Ticket looks. */
const ticket = (overrides: Partial<Ticket> = {}, first: Partial<Assignment> = {}): Ticket => ({
  id: 't1', title: 'Fix the parser', decisionId: 'd1',
  mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed', sender: 'local-user' },
    actor: { source: 'dsh', id: 'local-user' }, scope: 'small' },
  origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
  channels: [], assignments: [assignment('running', first)], inputs: [], undelivered: [], createdAt: ago(40), updatedAt: ago(5),
  ...overrides,
})

describe('the two times a Ticket has', () => {
  it('counts a progress report as activity but not as evidence, because a worker can repeat one without working', () => {
    const busy = ticket({ updatedAt: ago(1) }, { report: { state: 'progress', summary: 'still going', at: ago(2) } })
    expect(activityAt(busy)).toBe(NOW - 60_000)
    // Nothing decisive has happened, so there is no evidence time at all.
    expect(evidenceAt(busy)).toBeUndefined()
  })
  it('counts a ready report, a person\'s input and a finished turn as evidence', () => {
    const ready = ticket({}, { report: { state: 'ready', summary: 'done', at: ago(3) } })
    expect(evidenceAt(ready)).toBe(NOW - 3 * 60_000)
    const withInput = ticket({ inputs: [{ id: 'i1', kind: 'text', text: 'try the other branch', at: ago(4) }] })
    expect(evidenceAt(withInput)).toBe(NOW - 4 * 60_000)
    const finished = ticket({}, { idleAt: ago(6) })
    expect(evidenceAt(finished)).toBe(NOW - 6 * 60_000)
  })
})

describe('one diagnosis per Ticket', () => {
  it('leaves an ended Ticket alone, naming who ended it', () => {
    const entry = diagnose(ticket({ ended: { at: ago(1), by: 'human', outcome: 'stopped' } }), { tickets: [], settings: running(), now: NOW, slotFree: true })
    expect(entry.status).toBe('expected_wait')
    expect(entry.reason).toContain('Ended by a person')
  })
  it('reports paused processing as expected, not as a stall', () => {
    const entry = diagnose(ticket({ updatedAt: ago(600) }), { tickets: [], settings: running({ paused: true }), now: NOW, slotFree: true })
    expect(entry.status).toBe('expected_wait')
    expect(entry.reason).toBe('Processing is paused')
  })
  it('reports an open question as expected, quoting the question', () => {
    const entry = diagnose(ticket({ attention: { id: 'q1', question: 'Which branch?' }, updatedAt: ago(600) }),
      { tickets: [], settings: running(), now: NOW, slotFree: true })
    expect(entry.status).toBe('expected_wait')
    expect(entry.reason).toBe('Waiting for a person: Which branch?')
  })
  it('reports a waiting worker as expected, and a stopped one until a person sends something', () => {
    const waiting = ticket({}, { report: { state: 'waiting', summary: 'needs a decision', at: ago(1) } })
    expect(diagnose(waiting, { tickets: [], settings: running(), now: NOW, slotFree: true }).reason).toContain('reported waiting')
    const failed = ticket({}, { report: { state: 'failed', summary: 'tests red', at: ago(1) } })
    expect(diagnose(failed, { tickets: [], settings: running(), now: NOW, slotFree: true }).status).toBe('expected_wait')
    // An Input delivered after the report puts the worker back to work, so its silence is judged again.
    const retried = ticket({}, { report: { state: 'failed', summary: 'tests red', at: ago(20) }, deliveredAt: ago(1) })
    expect(diagnose(retried, { tickets: [], settings: running(), now: NOW, slotFree: true }).status).not.toBe('expected_wait')
  })
  it('reports a pending Assignment as queued, and calls it stuck only when a slot is free past the queue window', () => {
    const pending = ticket({}, { state: 'pending', createdAt: ago(2) })
    expect(diagnose(pending, { tickets: [], settings: running(), now: NOW, slotFree: false }).status).toBe('queued')
    const stuck = ticket({}, { state: 'pending', createdAt: ago(6) })
    const entry = diagnose(stuck, { tickets: [], settings: running(), now: NOW, slotFree: true })
    expect(entry.status).toBe('queued')
    expect(entry.reason).toContain('the launch itself is stuck')
  })
  it('reports a Session the host does not hold as missing, which a live launch explains away', () => {
    const entry = diagnose(ticket({}, { startedAt: ago(30) }), { tickets: [], settings: running(), now: NOW, slotFree: true, sessionExists: () => false })
    expect(entry.status).toBe('session_missing')
    expect(entry.reason).toContain('worker-t1')
    // A host that cannot answer must not be read as "missing".
    const unsure = diagnose(ticket({}, { startedAt: ago(30) }), { tickets: [], settings: running(), now: NOW, slotFree: true, sessionExists: () => undefined })
    expect(unsure.status).not.toBe('session_missing')
  })
  it('names a plan item\'s own Session, not the Ticket\'s single-worker one', () => {
    const plan = ticket({ assignments: [assignment('running', { id: 'a2', subtask: { planId: 'p1', subtaskId: 't2' } })] },
      { startedAt: ago(30) })
    const entry = diagnose(plan, { tickets: [], settings: running(), now: NOW, slotFree: true })
    // base.sessionId (and the session_exists check) must point at the item's Session, not `worker-t1`.
    expect(entry.sessionId).toBe(planSessionId('t1', 't2'))
    const missing = diagnose(plan, { tickets: [], settings: running(), now: NOW, slotFree: true, sessionExists: () => false })
    expect(missing.status).toBe('session_missing')
    expect(missing.reason).toContain(planSessionId('t1', 't2'))
  })
  it('separates silence from absence of evidence, so a long quiet spell asks for a review before calling it a stall', () => {
    const quiet = ticket({ updatedAt: ago(11) }, { report: { state: 'progress', summary: 'still going', at: ago(11) } })
    expect(diagnose(quiet, { tickets: [], settings: running(), now: NOW, slotFree: true }).status).toBe('suspect')
    // Past the evidence window the same record becomes the question a model must answer.
    // Activity keeps happening (the Ticket's own updatedAt), while the only evidence is a 21-minute-old progress report:
    // a progress report moves activity and never moves evidence, which is exactly the case `no_progress` names.
    const longer = ticket({ updatedAt: ago(1), createdAt: ago(60) }, { createdAt: ago(60), report: { state: 'progress', summary: 'still going', at: ago(21) } })
    expect(diagnose(longer, { tickets: [], settings: running(), now: NOW, slotFree: true }).status).toBe('no_progress')
  })
  it('reports a Ticket moving inside both windows as moving, which the route deliberately drops', () => {
    // A finished turn is real evidence, so a Ticket that took work in a minute ago is moving on both times.
    const fresh = ticket({ updatedAt: ago(1) }, { report: { state: 'progress', summary: 'working', at: ago(1) }, idleAt: ago(1) })
    expect(diagnose(fresh, { tickets: [], settings: running(), now: NOW, slotFree: true }).status).toBe('moving')
  })
  it('honours a window a deployment widened, instead of deciding from the defaults', () => {
    const quiet = ticket({ updatedAt: ago(12) }, { report: { state: 'progress', summary: 'working', at: ago(12) } })
    const wide = diagnose(quiet, { tickets: [], settings: running(), now: NOW, slotFree: true, windows: { activityMs: 30 * 60_000 } })
    expect(wide.status).not.toBe('suspect')
    expect(wide.windows.activityMs).toBe(30 * 60_000)
  })
})

describe('the route\'s answer', () => {
  it('drops moving Tickets and ended ones, so a healthy monitor stays quiet', () => {
    // A finished turn is the evidence that makes this one genuinely moving.
    const moving = ticket({ id: 't-ok', updatedAt: ago(1) }, { report: { state: 'progress', summary: 'working', at: ago(1) }, idleAt: ago(1) })
    const ended = ticket({ id: 't-done', ended: { at: ago(1), by: 'executor', outcome: 'completed' } })
    const stuck = ticket({ id: 't-stuck' }, { report: { state: 'progress', summary: 'still going', at: ago(25) } })
    const entries = diagnoseAll({ tickets: [moving, ended, stuck], settings: running(), now: NOW, slotFree: true })
    expect(entries.map(entry => entry.ticketId)).toEqual(['t-stuck'])
    expect(entries[0]!.status).toBe('no_progress')
    // The default windows are the plan's numbers.
    expect(DEFAULT_WINDOWS).toEqual({ activityMs: 600_000, evidenceMs: 1_200_000, queueMs: 300_000 })
  })
})
