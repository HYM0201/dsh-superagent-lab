/** The notice a Session receives when its message's Eval expired past its last requeue. */
import { describe, expect, it } from 'vitest'
import { Engine, MemoryRepositories } from '../src/core/index.ts'
import type { Assessor, Candidate, DomainEvent, Executor, OutboundMessage, Policy, Trigger } from '../src/core/index.ts'
import { evalNotice, evalTimeoutNotice, quote, type EvalNoticeHost } from '../src/app/eval-notice.ts'

/** A message a person wrote in a Session, which is what an Eval judges. */
function message(text: string, source = 'dsh'): Trigger {
  return { id: 'm1', source, threads: [{ source, id: 's1' }], actor: { source, id: 'local-user' }, human: true,
    at: '2026-11-02T00:00:01Z', text,
    channel: source === 'dsh' ? { source, thread: `${source}:s1`, address: { sessionId: 's1', messageId: 'm1' } }
      : { source, thread: `${source}:1`, address: { number: '1' } }, meta: {} }
}

/**
 * An Engine whose Evals never get decided, so they expire, plus the announcement host wired the way the Runtime wires it.
 * `now` is a clock the test moves forward past the Eval timeout.
 */
function harness(trigger: Trigger) {
  const repo = new MemoryRepositories()
  const candidates: Candidate[] = []
  const assessor: Assessor = { request: candidate => { candidates.push(candidate) }, release: () => {} }
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true, admitsInferred: () => false }
  const executor: Executor = { start: async () => {}, deliver: async () => {}, stop: async () => {} }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  let clock = 0
  const events: DomainEvent[] = []
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy: () => policy, assessor, executor,
    outbox, emit: event => { events.push(event) }, now: () => new Date(Date.UTC(2026, 10, 2, 0, 0, clock)).toISOString() })
  const sent: OutboundMessage[] = []
  const announced = new Map<string, number>()
  const host: EvalNoticeHost = { store: repo,
    announced: { has: id => announced.has(id), add: id => { announced.set(id, Date.now()) }, clear: id => { announced.delete(id) } },
    send: async message => { sent.push(message); return { status: 'sent' as const } } }
  /** Let every Eval of the queued message expire: delivered, timed out, requeued twice, then recorded unavailable. */
  const expire = () => {
    engine.receive(trigger)
    for (let round = 0; round < 3; round++) { engine.evaluateDue(); engine.candidateDelivered(candidates.at(-1)!.evalId); clock += 61 }
    engine.evaluateDue()
  }
  /** What the Runtime's `emit` does with each recorded event, awaited so the test observes the send. */
  const announce = async () => { for (const event of events) await evalNotice(host, event) }
  return { repo, engine, events, sent, announced, expire, announce }
}

describe('eval timeout notice', () => {
  it('announces an unavailable Decision once, into the Session its message came from', async () => {
    const h = harness(message('重构一下  src/app/runtime.ts   里的启动流程'))
    h.expire()
    expect(h.repo.decisions.byThread('dsh:s1')).toEqual([expect.objectContaining({ kind: 'unavailable', reason: [{ code: 'timeout' }] })])
    await h.announce()
    expect(h.sent).toEqual([{ id: expect.any(String), channel: message('').channel, kind: 'notice', version: 1,
      text: '评估超时未处理：「重构一下 src/app/runtime.ts 里的启动流程」，再说一次就重新判断。' }])
    // A restarted host replays the same event; the person reads the line once.
    await h.announce()
    expect(h.sent).toHaveLength(1)
  })
  it('says nothing for a Source whose Channel this layer does not write to', async () => {
    const h = harness(message('please fix the build', 'github'))
    h.expire()
    expect(h.repo.decisions.byThread('github:s1')).toHaveLength(1)
    await h.announce()
    expect(h.sent).toEqual([])
    expect(h.announced.size).toBe(0)
  })
  it('keeps the line within one short line, quoting the message\'s start and compressing its whitespace', () => {
    expect(evalTimeoutNotice('  a\n\n b  ')).toBe('评估超时未处理：「a b」，再说一次就重新判断。')
    expect(Array.from(evalTimeoutNotice('字'.repeat(200)))).toHaveLength(60)
    expect(evalTimeoutNotice('   ')).toBe('评估超时未处理：「(没有文字)」，再说一次就重新判断。')
    expect(Array.from(quote('😀'.repeat(100)))).toHaveLength(39)
  })
})