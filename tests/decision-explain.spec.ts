/**
 * A Decision explains itself: its reasons by code, the Policy version it ran under, the rules the assessment judged, and
 * where its Ticket's work went. Without these a reader can see that a message was ignored and not why.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { decisionView, snapshot } from '../src/app/views/records.ts'
import { removeTree } from './fixtures/remove.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-decisions-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); removeTree(directory) })

const at = new Date().toISOString()
const host = () => {
  store.saveSettings(SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } },
    rules: [{ id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix copy' }] },
  executor: { route: { writer: [{ provider: 'trae', model: 'glm-5.3-flash' }] } } }))
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind)
  return snapshot({ store, sources, links: () => ({ url: '', label: { zh: 'x', en: 'x' } }) })
}

it('explains an ignore from what it recorded, and where a Ticket\'s work went', () => {
  store.tickets.save({ id: 't1', title: 'Fix', decisionId: 'd1', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: '' },
    origin: { triggerId: 'e0', triggerIds: ['e0'] }, inputs: [], taskKind: 'writer',
    assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, model: { provider: 'trae', model: 'glm-5.3-flash', source: 'route' } }] })
  store.decisions.save({ id: 'd1', evalId: 'e', threadKey: 'feishu:oc_1:om_root', triggerIds: ['f1'], policyVersion: 'pv-7', at,
    kind: 'ignore', reason: [{ code: 'noRuleMatched' }], strength: 'inferred', ticketId: 't1',
    audit: { rule_assessments: [{ rule_id: 'copy', matched: false, reason: 'another area' }] } })
  const view = decisionView(host(), store.decisions.get('d1')!)
  expect(view).toMatchObject({ kind: 'ignore', policyVersion: 'pv-7', strength: 'inferred',
    rules: [{ id: 'copy', name: 'Copy fixes', matched: false, reason: 'another area' }],
    route: { kind: 'writer', candidates: [{ provider: 'trae', model: 'glm-5.3-flash' }],
      model: { provider: 'trae', model: 'glm-5.3-flash', source: 'route' } } })
  expect(view.because).toBe('No enabled admission rule matched')
})

it('has no route to name for a decision that opened no Ticket', () => {
  store.decisions.save({ id: 'd2', evalId: 'e', threadKey: 'feishu:oc_1:om_root', triggerIds: ['f1'], policyVersion: 'pv-7', at,
    kind: 'ignore', reason: [{ code: 'noRuleMatched' }], strength: 'inferred' })
  expect(decisionView(host(), store.decisions.get('d2')!).route).toBeUndefined()
})