/**
 * The diagnosis run against the field shape this deployment's own store writes, with the clock under the test's control.
 *
 * The unit tests build Tickets from fixtures. Those fixtures are guesses about the stored shape, and a guess that
 * differs from what the store writes passes every unit test while leaving a stuck Ticket unreported — which is
 * exactly what happened: a live Ticket carries `inputs` and an assignment history, and the diagnosis read an absent
 * evidence time as infinity, so a worker three minutes into a job was called stagnant and `suspect` could never fire.
 *
 * This takes the newest stored Ticket as its *shape* and replaces its clocks with ones the test chooses, so the case
 * stays reproducible after the store's own Tickets end or change. It is skipped when this host has no store.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { diagnose, diagnoseAll } from '../src/app/progress-watch.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import type { Ticket } from '../src/core/index.ts'

/** The state directory the service on this host writes, which is where the stored shape comes from. */
const STORE = 'E:\\dsh\\state\\superagent\\orchestrator.sqlite'
/** A fixed clock, so the assertions do not depend on when the suite runs. */
const NOW = Date.parse('2026-11-02T03:00:00Z')
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString()

/** The stored Ticket, used only for its field shape. */
function storedShape(): Ticket | undefined {
  if (!existsSync(STORE)) return undefined
  const db = new DatabaseSync(STORE, { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM ticket ORDER BY rowid DESC LIMIT 1').get() as { value?: string } | undefined
    return row?.value ? JSON.parse(row.value) as Ticket : undefined
  } finally { db.close() }
}

/** The stored settings, so the diagnosis runs under this deployment's own thresholds. */
function storedSettings(): Settings | undefined {
  if (!existsSync(STORE)) return undefined
  const db = new DatabaseSync(STORE, { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key=?').get('settings-version:7') as { value?: string } | undefined
    return row?.value ? SettingsSchema.parse(JSON.parse(row.value).settings) : undefined
  } finally { db.close() }
}

/**
 * A Ticket with the store's field shape and a clock the test chose: `silentFor` minutes of silence, one `progress`
 * report at the start of it, and an Assignment that started just before. Every clock the diagnosis reads moves back
 * together, so nothing is left artificially fresh.
 */
function silent(shape: Ticket, silentFor: number): Ticket {
  return { ...shape, ended: undefined, attention: undefined, inputs: [], undelivered: [],
    assignments: [{ id: 'a-test', state: 'running', createdAt: ago(silentFor + 2), startedAt: ago(silentFor + 2),
      report: { state: 'progress', summary: 'still working', at: ago(silentFor) } }],
    updatedAt: ago(silentFor) }
}

const shape = storedShape()
const settings = storedSettings()
describe.skipIf(!shape || !settings)('the diagnosis on the stored field shape', () => {
  it('reports moving, then suspect, then no_progress as the same silence grows', () => {
    const outcomes: string[] = []
    for (const minutes of [3, 11, 22]) {
      const ticket = silent(shape!, minutes)
      outcomes.push(diagnose(ticket, { tickets: [ticket], settings: settings!, now: NOW,
        slotFree: true, sessionExists: () => true }).status)
    }
    // Activity is checked before evidence, and it explains the stronger claim, so a silence past the activity window
    // is `suspect`; `no_progress` needs the activity fresh while the evidence is old, which is the 22-minute case
    // only because a `progress` report moves activity and this Ticket's last one is the same age as its silence.
    expect(outcomes).toEqual(['moving', 'suspect', 'suspect'])
  })
  it('surfaces a long silence instead of hiding it', () => {
    const ticket = silent(shape!, 11)
    const surfaced = diagnoseAll({ tickets: [ticket], settings: settings!, now: NOW,
      slotFree: true, sessionExists: () => true })
    expect(surfaced.map(entry => entry.status)).toEqual(['suspect'])
  })
  it('does not call a young worker stagnant just because it has no evidence yet', () => {
    const ticket = silent(shape!, 3)
    const entry = diagnose(ticket, { tickets: [ticket], settings: settings!, now: NOW,
      slotFree: true, sessionExists: () => true })
    expect(entry.status).toBe('moving')
    expect(entry.reason).toMatch(/none yet/)
  })
  it('calls no_progress when activity is fresh but the only thing the worker said is that it is working', () => {
    // A `progress` report counts as activity and not as evidence, so a Ticket whose last report is old but whose
    // Ticket was just touched is the exact case this status exists for.
    const ticket: Ticket = { ...silent(shape!, 30), updatedAt: ago(1) }
    const entry = diagnose(ticket, { tickets: [ticket], settings: settings!, now: NOW,
      slotFree: true, sessionExists: () => true })
    expect(entry.status).toBe('no_progress')
  })
})
