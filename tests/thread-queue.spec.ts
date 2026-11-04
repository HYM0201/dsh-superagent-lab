/**
 * A Thread's queue says what waits for Eval, not just how much: a person looking at a busy conversation can see which
 * message is behind which, and a machine can tell the queue apart from silence.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { snapshot, threadSummary } from '../src/app/views/records.ts'
import { removeTree } from './fixtures/remove.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-queue-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
  store.saveSettings(SettingsSchema.parse({}))
})
afterEach(() => { store.close(); removeTree(directory) })

const trigger = (id: string, text: string, at: string, human = true) => ({
  id, source: 'feishu', thread: { source: 'feishu', id: 'oc_1' }, at, human, text, meta: {},
  actor: { source: 'feishu', id: 'ou_a' },
  channel: { source: 'feishu', thread: 'feishu:oc_1', address: { sessionId: 's', messageId: id } },
  threads: [{ source: 'feishu', id: 'oc_1' }] })

const host = () => {
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind)
  return snapshot({ store, sources, links: () => ({ url: '', label: { zh: 'x', en: 'x' } }) })
}

it('names what waits on a thread, in the order it arrived', () => {
  store.triggers.save(trigger('a', 'first request', '2026-11-01T00:00:00Z'))
  store.triggers.save(trigger('b', 'second request', '2026-11-01T00:01:00Z'))
  store.threads.save({ key: 'feishu:oc_1', ref: { source: 'feishu', id: 'oc_1' }, createdAt: '2026-11-01T00:00:00Z',
    lastAt: '2026-11-01T00:01:00Z', correlated: [], subscriptions: [], meta: {}, pending: ['a', 'b'] })
  const view = threadSummary(host(), store.threads.get('feishu:oc_1')!)
  expect(view.pending).toBe(2)
  expect(view.queue.map(item => [item.id, item.text, item.human])).toEqual([
    ['a', 'first request', true],
    ['b', 'second request', true],
  ])
})

it('leaves a Trigger it cannot read out of the queue rather than inventing a blank line', () => {
  store.threads.save({ key: 'feishu:oc_1', ref: { source: 'feishu', id: 'oc_1' }, createdAt: '2026-11-01T00:00:00Z',
    lastAt: '2026-11-01T00:00:00Z', correlated: [], subscriptions: [], meta: {}, pending: ['gone'] })
  const view = threadSummary(host(), store.threads.get('feishu:oc_1')!)
  expect(view.pending).toBe(1)
  expect(view.queue).toEqual([])
})