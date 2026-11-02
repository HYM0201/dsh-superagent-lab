/**
 * The model review a watchdog runs, and the rules that make an unusable answer unusable.
 *
 * The point of these cases is the refusals: a review that answers `progress` without citing anything, cites evidence it
 * was not shown, or never answers at all must land on `unknown`. Turning a missing answer into "healthy" or "stalled"
 * would be a claim the evidence does not support, and the plan forbids both.
 */
import { describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { REVIEW_LIMITS, parseReview, reviewDue, reviewPrompt, reviewWindow, runReview, type EvidenceItem } from '../src/app/progress-review.ts'

/** A time this many minutes before a fixed clock. */
const NOW = Date.parse('2026-11-01T12:00:00Z')
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString()

/** An open Ticket with one running Assignment and the inputs given. */
const ticket = (overrides: Partial<Ticket> = {}): Ticket => ({
  id: 't1', title: 'Fix the parser', decisionId: 'd1',
  mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed', sender: 'local-user' },
    actor: { source: 'dsh', id: 'local-user' }, scope: 'small' },
  origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
  channels: [], assignments: [{ id: 'a1', state: 'running', createdAt: ago(30),
    report: { state: 'progress', summary: 'still working on the parser', at: ago(5) } }],
  inputs: [{ id: 'i1', kind: 'text', text: 'try the other branch', at: ago(8) }],
  undelivered: [], createdAt: ago(40), updatedAt: ago(5),
  ...overrides,
})

describe('the window a review reads', () => {
  it('orders newest first and labels a report so the model cannot mistake it for new work', () => {
    const window = reviewWindow(ticket())
    expect(window.map(item => item.id)).toEqual(['report:a1:' + ago(5), 'input:i1'])
    expect(window[0]!.text).toBe('Report progress: still working on the parser')
    expect(window[1]!.text).toBe('Input from a person: try the other branch')
  })
  it('leaves out Inputs that carry no text, such as a Decision or a Policy change', () => {
    const window = reviewWindow(ticket({ inputs: [
      { id: 'i2', kind: 'reopen', decisionId: 'd2', at: ago(3) },
      { id: 'i3', kind: 'note', text: 'the CI log is in the ticket', at: ago(9) },
    ] }))
    expect(window.map(item => item.id)).not.toContain('input:i2')
    expect(window.map(item => item.id)).toContain('input:i3')
  })
  it('stops at the event and character budgets, keeping the newest', () => {
    const extra: EvidenceItem[] = Array.from({ length: 150 }, (_, index) => ({ id: `e${index}`,
      at: ago(index), text: 'x'.repeat(400) }))
    const window = reviewWindow(ticket(), extra)
    expect(window.length).toBeLessThanOrEqual(REVIEW_LIMITS.events)
    expect(window.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThanOrEqual(REVIEW_LIMITS.chars)
    // The newest of the extras survived; the oldest did not.
    expect(window.some(item => item.id === 'e0')).toBe(true)
  })
})

describe('reading the answer', () => {
  it('accepts a verdict that cites evidence the window holds', () => {
    const window = reviewWindow(ticket())
    const outcome = parseReview(JSON.stringify({ verdict: 'no_progress', reason: 'the same report twice', evidence: [window[0]!.id] }), window)
    expect(outcome.problem).toBeUndefined()
    expect(outcome.verdict.verdict).toBe('no_progress')
  })
  it('rejects an invented citation, and does not launder the answer by keeping the ids it did get right', () => {
    const window = reviewWindow(ticket())
    const outcome = parseReview(JSON.stringify({ verdict: 'progress', reason: 'the tests pass',
      evidence: [window[0]!.id, 'report:a1:invented'] }), window)
    expect(outcome.verdict.verdict).toBe('unknown')
    expect(outcome.problem).toContain('report:a1:invented')
  })
  it('rejects an answer that is not JSON, and one with the wrong shape', () => {
    const window = reviewWindow(ticket())
    expect(parseReview('looks fine to me', window).verdict.verdict).toBe('unknown')
    expect(parseReview(JSON.stringify({ outcome: 'progress' }), window).problem).toContain('Invalid review')
  })
  it('rejects a verdict outside the four the plan allows', () => {
    const window = reviewWindow(ticket())
    expect(parseReview(JSON.stringify({ verdict: 'stalled', reason: 'because', evidence: [] }), window).problem).toContain('Invalid review')
  })
})

describe('one bounded review', () => {
  it('asks the model and returns its verdict, naming the limits in the prompt', async () => {
    const outcome = await runReview(ticket(), async request => {
      expect(reviewPrompt(request)).toContain('Answer with JSON only')
      expect(reviewPrompt(request)).toContain('An invented id makes your answer unusable')
      return JSON.stringify({ verdict: 'no_progress', reason: 'only the old progress report', evidence: [request.evidence[0]!.id] })
    })
    expect(outcome.verdict.verdict).toBe('no_progress')
    expect(outcome.problem).toBeUndefined()
  })
  it('answers unknown when the call throws, so a provider failure never reads as healthy or stalled', async () => {
    const outcome = await runReview(ticket(), async () => { throw new Error('provider said 503') })
    expect(outcome.verdict.verdict).toBe('unknown')
    expect(outcome.problem).toContain('503')
  })
  it('answers unknown when the call never finishes, past the timeout', async () => {
    const outcome = await runReview(ticket(), (_request, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')))
    }), { timeoutMs: 50 })
    expect(outcome.verdict.verdict).toBe('unknown')
  })
  it('answers unknown when the Ticket holds nothing to review, without calling the model at all', async () => {
    let called = false
    const outcome = await runReview(ticket({ inputs: [], assignments: [{ id: 'a1', state: 'running', createdAt: ago(30) }] }),
      async () => { called = true; return '{}' })
    expect(called).toBe(false)
    expect(outcome.verdict.verdict).toBe('unknown')
    expect(outcome.problem).toBe('Empty window')
  })
})

/**
 * A model that was told "JSON only" still often wraps its answer, and a real call here wrapped it in nothing at all
 * but returned no text. These pin what a usable answer may look like, so the refusal rules keep applying to the
 * object rather than to the wrapper.
 */
describe('what a real reply may look like', () => {
  const window: EvidenceItem[] = [{ id: 'report:a1:x', at: ago(5), text: 'Report progress: still working' }]
  const body = { verdict: 'progress', reason: 'the report names a new result', evidence: ['report:a1:x'] }

  it('accepts an object a sentence was put in front of', () => {
    const outcome = parseReview(`Here is my answer.\n${JSON.stringify(body)}`, window)
    expect(outcome.problem).toBeUndefined()
    expect(outcome.verdict.verdict).toBe('progress')
  })
  it('accepts an object inside a fenced code block', () => {
    const outcome = parseReview('```json\n' + JSON.stringify(body) + '\n```', window)
    expect(outcome.problem).toBeUndefined()
    expect(outcome.verdict.verdict).toBe('progress')
  })
  it('accepts an object with text after it', () => {
    const outcome = parseReview(`${JSON.stringify(body)}\nLet me know if you need more.`, window)
    expect(outcome.problem).toBeUndefined()
    expect(outcome.verdict.verdict).toBe('progress')
  })
  it('still refuses an invented citation inside a wrapped answer', () => {
    const outcome = parseReview(`Sure:\n${JSON.stringify({ ...body, evidence: ['report:a1:x', 'report:made-up'] })}`, window)
    expect(outcome.verdict.verdict).toBe('unknown')
    expect(outcome.problem).toMatch(/Invented evidence/)
  })
  it('names an empty answer as empty rather than as unparseable JSON', () => {
    const outcome = parseReview('', window)
    expect(outcome.verdict.verdict).toBe('unknown')
    expect(outcome.problem).toMatch(/empty/)
  })
  it('says when there is no object at all, rather than quoting a parse error', () => {
    const outcome = parseReview('I would rather not decide.', window)
    expect(outcome.verdict.verdict).toBe('unknown')
    expect(outcome.problem).toMatch(/no JSON object/)
  })
})
describe('the per-Ticket spacing', () => {
  it('reviews a Ticket that was never reviewed', () => {
    expect(reviewDue(undefined, 1_000_000)).toBe(true)
  })
  it('skips a Ticket reviewed inside the window, and asks again once it has passed', () => {
    const now = 1_000_000
    expect(reviewDue(now - 60_000, now)).toBe(false)
    expect(reviewDue(now - REVIEW_LIMITS.perTicketMs + 1, now)).toBe(false)
    expect(reviewDue(now - REVIEW_LIMITS.perTicketMs, now)).toBe(true)
  })
})