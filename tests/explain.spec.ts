/**
 * One screen for one Ticket.
 *
 * A Ticket's history is stored, but spread over four tables, each with its own reader: the message that asked, the record
 * of what its Source did with that message, the Decision with the Policy version it was judged under, and the Assignments
 * with their reports. Reading them by hand answers "why did this happen" differently each time. This view reads them
 * together, once, and a layer nothing produced is absent rather than empty — an answer that shows an empty decision would
 * claim a judgement nobody made.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store, key } from '../src/app/store.ts'
import type { Decision, Ticket, Trigger } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { ticketExplain } from '../src/app/views/explain.ts'
import { removeTree } from './fixtures/remove.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-explain-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); removeTree(directory) })

const AT = '2026-11-04T02:00:00Z'
const settings = SettingsSchema.parse({})
/** The host a view reads: the store, the Sources' kinds, and the settings a page is built under. */
const host = () => ({
  store,
  sources: { kind: () => undefined },
  links: () => ({ triggerId: undefined }),
} as never)

const channel = { source: 'feishu', thread: 'feishu:oc_1:om_root', address: { chatId: 'oc_1', messageId: 'om_1' } }
const trigger = (id: string, text: string): Trigger => ({
  id, source: 'feishu', threads: [{ source: 'feishu', id: 'om_root' }],
  actor: { source: 'feishu', id: 'ou_alice' }, human: true, addressed: 'direct', at: AT, text, channel,
  meta: { messageId: 'om_1' },
})
const decision = (id: string, triggerIds: string[], ticketId: string): Decision => ({
  id, threadKey: 'feishu:oc_1:om_root', triggerIds, kind: 'accept', strength: 'explicit',
  policyVersion: 'abcdef1234567890', basis: { via: 'addressed', sender: 'Alice' }, reason: [{ code: 'said', values: { text: 'asked' } }],
  rules: [{ id: 'r1', name: '一般任务', outcome: 'accept' }], at: AT, ticketId,
} as unknown as Decision)
const ticket = (id: string, originTrigger: string, decisionId: string): Ticket => ({
  id, title: 'Fix the login page', decisionId, channels: [channel], undelivered: [], origin: { triggerId: originTrigger, triggerIds: [originTrigger] },
  mandate: { strength: 'explicit', policyVersion: 'abcdef1234567890', basis: { via: 'addressed', sender: 'Alice', addressed: 'mention' },
    actor: { source: 'feishu', id: 'ou_alice' }, scope: 'fix the login regression' },
  inputs: [], createdAt: AT, updatedAt: AT,
  assignments: [
    { id: 'a1', state: 'ended', createdAt: AT, startedAt: AT, endedAt: '2026-11-04T02:20:00Z',
      model: { provider: 'qwen-token-plan-cn', model: 'kimi-k2.7-code', source: 'route' },
      tokens: { uncachedInput: 700, output: 120, cacheRead: 900, cacheWrite: 30 },
      report: { state: 'ready', summary: 'Fixed the redirect and added a test' } },
    { id: 'a2', state: 'running', createdAt: '2026-11-04T03:00:00Z' },
  ],
} as unknown as Ticket)

describe('one screen for one Ticket', () => {
  it('shows the layers a Ticket has: its message, its disposition, its judgement, what ran, and what it wrote back', () => {
    const origin = trigger('e1', '修复登录页回归')
    store.triggers.save(origin)
    store.triggers.saveDisposition('e1', { fanout: ['t1'], at: AT })
    store.decisions.save(decision('d1', ['e1'], 't1'))
    store.tickets.save(ticket('t1', 'e1', 'd1'))
    store.receipts.add({ id: key('ack', 'e1'), channel, text: '收到，开始处理', kind: 'acknowledgement', ticketId: 't1', version: 1 })
    const view = ticketExplain(host(), 't1')
    expect(view?.ticket).toMatchObject({ id: 't1', title: 'Fix the login page', outcome: 'open' })
    expect(view?.trigger).toMatchObject({ id: 'e1' })
    expect(view?.disposition).toMatchObject({ fannedOut: ['t1'], at: AT })
    // The version it ran under is what a person compares against the current Policy, so it must survive this view.
    expect(view?.decision).toMatchObject({ policyVersion: 'abcdef1234567890' })
    expect(view?.assignments.map(item => item.id)).toEqual(['a1', 'a2'])
    expect(view?.messages.map(item => [item.id, item.status, item.version])).toEqual([[key('ack', 'e1'), 'pending', 1]])
  })

  it('carries what each Assignment measured, and says whether anything was measured at all', () => {
    store.triggers.save(trigger('e1', '修复登录页回归'))
    store.decisions.save(decision('d1', ['e1'], 't1'))
    store.tickets.save(ticket('t1', 'e1', 'd1'))
    const view = ticketExplain(host(), 't1')
    expect(view?.measured).toBe(true)
    expect(view?.assignments[0]).toMatchObject({ tokens: { uncachedInput: 700, output: 120, cacheRead: 900, cacheWrite: 30 } })
    // An Assignment nobody measured carries no number at all, so a reader cannot mistake it for one that cost nothing.
    expect(view?.assignments[1]).not.toHaveProperty('tokens')
  })

  it('says nothing was measured when no Assignment was, rather than showing zeros', () => {
    store.triggers.save(trigger('e1', '修复登录页回归'))
    store.decisions.save(decision('d1', ['e1'], 't1'))
    const bare = ticket('t1', 'e1', 'd1')
    bare.assignments = [{ id: 'a1', state: 'running', createdAt: AT }]
    store.tickets.save(bare)
    const view = ticketExplain(host(), 't1')
    expect(view?.measured).toBe(false)
    expect(view?.assignments[0]).not.toHaveProperty('tokens')
  })

  it('leaves out a layer nothing produced instead of showing it empty', () => {
    // No Trigger, no Decision: a Ticket whose origin was pruned out of the store.
    store.tickets.save(ticket('t1', 'gone', 'd-missing'))
    const view = ticketExplain(host(), 't1')
    expect(view).toBeDefined()
    expect(view).not.toHaveProperty('trigger')
    expect(view).not.toHaveProperty('decision')
    expect(view).not.toHaveProperty('disposition')
    expect(view?.assignments).toHaveLength(2)
  })

  it('shows a receipt written again with its newer version and the reference an edit uses', () => {
    store.triggers.save(trigger('e1', '修复登录页回归'))
    store.decisions.save(decision('d1', ['e1'], 't1'))
    store.tickets.save(ticket('t1', 'e1', 'd1'))
    const notice = { id: key('notice', 't1', 'during'), channel, text: '一条消息在工单运行时到了', kind: 'notice' as const, ticketId: 't1' }
    store.receipts.add({ ...notice, version: 1 })
    store.receipts.settle({ ...notice, version: 1 }, 'sent', '9001')
    store.receipts.add({ ...notice, version: 2, text: '三条消息在工单运行时到了' })
    const view = ticketExplain(host(), 't1')
    expect(view?.messages).toHaveLength(1)
    expect(view?.messages[0]).toMatchObject({ version: 2, status: 'pending', ref: '9001' })
    expect(view?.messages[0]?.preview).toContain('三条')
  })

  it('orders the receipts as they were queued, which is the order the conversation saw them', () => {
    store.triggers.save(trigger('e1', '修复登录页回归'))
    store.decisions.save(decision('d1', ['e1'], 't1'))
    store.tickets.save(ticket('t1', 'e1', 'd1'))
    for (const [id, text] of [['ack', '收到'], ['during', '一条到了'], ['approval', '需要你批准']] as const)
      store.receipts.add({ id: key('notice', 't1', id), channel, text, kind: 'notice', ticketId: 't1', version: 1 })
    expect(ticketExplain(host(), 't1')?.messages.map(item => item.preview)).toEqual(['收到', '一条到了', '需要你批准'])
  })

  it('is undefined for an id no Ticket has, so the route answers not found rather than an empty ticket', () => {
    expect(ticketExplain(host(), 'does-not-exist')).toBeUndefined()
  })
})


  it('finds the judgement of a Ticket whose Decision is not in the store, however many Decisions there are', () => {
    // The fallback used to read the newest fifty Decisions in the store and search them, which says nothing about a
    // particular Ticket and finds nothing once the store holds more than fifty.
    store.triggers.save(trigger('e1', '???????'))
    store.decisions.save(decision('d1', ['e1'], 't1'))
    for (let index = 0; index < 60; index++) store.decisions.save(decision(`filler-${index}`, ['other'], `other-${index}`))
    // The Ticket names a Decision that is not in the store: the fallback has to find the one that named its Trigger.
    store.tickets.save(ticket('t1', 'e1', 'gone'))
    expect(ticketExplain(host(), 't1')?.decision).toMatchObject({ policyVersion: 'abcdef1234567890' })
  })
