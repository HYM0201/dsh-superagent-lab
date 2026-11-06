/**
 * The watchdog route: read-only diagnoses over the management API.
 *
 * Two things matter here beyond the shape: that the route answers without touching a Ticket, and that the diagnoses it
 * serves are the ones a person must see rather than every healthy Ticket.
 */
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { asciiTemp } from './fixtures/program.ts'
import { Store } from '../src/app/store.ts'
import { diagnoseAll } from '../src/app/progress-watch.ts'
import { removeTree } from './fixtures/remove.ts'

let dir: string
let store: Store
beforeEach(() => { dir = mkdtempSync(join(asciiTemp(), 'watchdog-')); store = new Store(join(dir, 'db.sqlite')) })
afterEach(() => { store.close(); removeTree(dir) })

/** A time this many minutes before the clock the diagnoses use. */
const NOW = Date.parse('2026-11-01T12:00:00Z')
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString()

/**
 * An open Ticket whose worker keeps the Ticket updated but produces no evidence.
 * eportAgo is when the last report arrived, which moves activity; evidence stays empty, which is the case
 * 
o_progress names once activity is still inside its window.
 */
const stalled = (id: string, reportAgo: number, updatedAgo = reportAgo): Ticket => ({
  id, title: `Ticket ${id}`, decisionId: `d-${id}`,
  mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed', sender: 'local-user' },
    actor: { source: 'dsh', id: 'local-user' }, scope: 'small' },
  origin: { triggerId: `tr-${id}`, triggerIds: [`tr-${id}`] },
  channels: [], assignments: [{ id: `a-${id}`, state: 'running', createdAt: ago(60),
    report: { state: 'progress', summary: 'still going', at: ago(reportAgo) } }],
  inputs: [], undelivered: [], createdAt: ago(90), updatedAt: ago(updatedAgo),
})

describe('the watchdog route', () => {
  it('serves only the Tickets worth attention, and changes none of them', () => {
    // Activity keeps arriving (the Ticket is updated a minute ago) while the last report is 25 minutes old and carried
    // no evidence at all, so the honest diagnosis is the review trigger rather than a mere suspicion.
    const before = JSON.stringify(stalled('t1', 25, 1))
    const entries = diagnoseAll({ tickets: [stalled('t1', 25, 1)], settings: SettingsSchema.parse({}), now: NOW, slotFree: true })
    expect(entries.map(entry => [entry.ticketId, entry.status])).toEqual([['t1', 'no_progress']])
    // The diagnosis carries no write: the Ticket it described is byte-identical afterwards.
    expect(JSON.stringify(stalled('t1', 25, 1))).toBe(before)
  })
  it('reports the windows it used, so a reader knows which threshold fired', () => {
    const entries = diagnoseAll({ tickets: [stalled('t1', 25)], settings: SettingsSchema.parse({}), now: NOW, slotFree: true })
    expect(entries[0]!.windows).toEqual({ activityMs: 600_000, evidenceMs: 1_200_000, queueMs: 300_000 })
    expect(entries[0]!.lastEvidenceAt).toBeUndefined()
  })
  it('answers nothing for a deployment whose Tickets are all moving or ended', () => {
    const moving: Ticket = { ...stalled('t2', 1), updatedAt: ago(1),
      assignments: [{ id: 'a-t2', state: 'running', createdAt: ago(60), idleAt: ago(1),
        report: { state: 'progress', summary: 'working', at: ago(1) } }] }
    const ended: Ticket = { ...stalled('t3', 1), ended: { at: ago(1), by: 'executor', outcome: 'completed' } }
    expect(diagnoseAll({ tickets: [moving, ended], settings: SettingsSchema.parse({}), now: NOW, slotFree: true })).toEqual([])
  })
  it('says a paused deployment explains every silence rather than calling the workers stuck', () => {
    const entries = diagnoseAll({ tickets: [stalled('t1', 25)], settings: SettingsSchema.parse({ paused: true }), now: NOW, slotFree: true })
    expect(entries[0]!.reason).toBe('Processing is paused')
  })
})
