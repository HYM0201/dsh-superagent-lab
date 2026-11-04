/**
 * Usage is what the Tickets recorded: who ran the work, for how long, and how it ended. The store keeps no token
 * counts, and this view must not pretend otherwise.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { usageView } from '../src/app/usage.ts'
import { removeTree } from './fixtures/remove.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-usage-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); removeTree(directory) })

const NOW = Date.parse('2026-11-04T12:00:00Z')
const at = (offsetMinutes: number) => new Date(Date.parse('2026-11-04T10:00:00Z') + offsetMinutes * 60_000).toISOString()

type Work = { id: string; from: number; to: number; provider?: string; model?: string; report?: 'ready' | 'failed' }
const ticket = (id: string, kind: 'code' | 'writer' | 'ops', assignments: Work[]) => ({
  id, title: `work ${id}`, decisionId: `d-${id}`, channels: [], undelivered: [], origin: { triggerId: 'e', triggerIds: ['e'] },
  mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'listed' as const },
    actor: { source: 'feishu', id: 'ou_a' }, scope: '' },
  inputs: [], createdAt: at(0), updatedAt: at(60), taskKind: kind,
  assignments: assignments.map(item => ({ id: item.id, state: 'ended' as const, createdAt: at(item.from),
    startedAt: at(item.from), endedAt: at(item.to),
    ...item.provider && item.model ? { model: { provider: item.provider, model: item.model, source: 'route' as const } } : {},
    ...item.report ? { report: { state: item.report, summary: 'done', at: at(item.to) } } : {} })),
})

it('sums the work by the provider that did it, and says tokens are not recorded', () => {
  store.tickets.save(ticket('t1', 'writer', [{ id: 'a1', from: 0, to: 10, provider: 'trae', model: 'glm-5.3-flash', report: 'ready' }]))
  store.tickets.save(ticket('t2', 'code', [
    { id: 'a2', from: 0, to: 4, provider: 'qwen-token-plan-cn', model: 'kimi-k2.7-code', report: 'ready' },
    { id: 'a3', from: 4, to: 20, provider: 'qwen-token-plan-cn', model: 'kimi-k2.7-code', report: 'failed' }]))
  const view = usageView(store, NOW)
  expect(view.recorded.tokens).toBe(false)
  expect(view.totals).toEqual({ tickets: 2, assignments: 3, timeMs: (10 + 4 + 16) * 60_000, completed: 2, failed: 1 })
  expect(view.providers.map(line => [line.provider, line.model, line.assignments, line.tickets, line.timeMs])).toEqual([
    ['qwen-token-plan-cn', 'kimi-k2.7-code', 2, 1, 20 * 60_000],
    ['trae', 'glm-5.3-flash', 1, 1, 10 * 60_000],
  ])
  expect(view.providers[0]).toMatchObject({ source: 'route', completed: 1, failed: 1 })
  expect(view.kinds.map(line => line.kind)).toEqual(['code', 'writer'])
  expect(view.recent.map(item => [item.id, item.provider, item.outcome])).toEqual([['t2', 'qwen-token-plan-cn', 'open'], ['t1', 'trae', 'open']])
})

it('counts a Ticket once per model even when it ran several assignments on it, and leaves an unassigned Ticket out of the lines', () => {
  store.tickets.save(ticket('t3', 'ops', [
    { id: 'a4', from: 0, to: 2, provider: 'trae', model: 'glm-5.3-flash', report: 'ready' },
    { id: 'a5', from: 2, to: 6, provider: 'trae', model: 'glm-5.3-flash', report: 'ready' }]))
  store.tickets.save(ticket('t4', 'ops', [{ id: 'a6', from: 0, to: 3, report: 'ready' }]))
  const view = usageView(store, NOW)
  const named = view.providers.find(line => line.model === 'glm-5.3-flash')!
  const unnamed = view.providers.find(line => line.model === '')!
  expect([named.assignments, named.tickets, named.timeMs]).toEqual([2, 1, 6 * 60_000])
  expect([unnamed.assignments, unnamed.tickets, unnamed.timeMs, unnamed.source]).toEqual([1, 1, 3 * 60_000, 'unknown'])
})