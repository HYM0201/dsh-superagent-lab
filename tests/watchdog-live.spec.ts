/**
 * The shipped diagnosis, run against a real Ticket's shape from this deployment's own store, with its clock moved
 * back so the statuses that need ten minutes of silence can be seen without waiting ten minutes.
 *
 * The unit tests cover the rules with synthetic Tickets. This one asks a different question: does the shape the store
 * actually writes get diagnosed the way the rules intend? A field the store names differently from the tests' fixtures
 * would pass every unit test and still leave a stuck Ticket unreported — which is exactly what it found. A live Ticket
 * carries inputs and an assignment history, and asking `since(undefined)` for its evidence time read as infinity, so a
 * worker three minutes into a job was called stagnant instead of moving.
 *
 * Skipped when this host has no store, so the suite stays runnable on a fresh machine.
 */
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { diagnose, diagnoseAll } from '../src/app/progress-watch.ts'
import { SettingsSchema, type Settings } from '../src/policy.ts'
import type { Ticket } from '../src/core/index.ts'

/** The state directory the service on this host writes, which is where a real Ticket comes from. */
const STORE = 'E:\\dsh\\state\\superagent\\orchestrator.sqlite'

/** The newest Ticket the store holds with its settings, or undefined when this host has none. */
function storedTicket(): { ticket: Ticket; settings: Settings } | undefined {
  if (!existsSync(STORE)) return undefined
  const db = new DatabaseSync(STORE, { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM ticket ORDER BY rowid DESC LIMIT 1').get() as { value?: string } | undefined
    const saved = db.prepare('SELECT value FROM kv WHERE key=?').get('settings-version:7') as { value?: string } | undefined
    if (!row?.value || !saved?.value) return undefined
    return { ticket: JSON.parse(row.value) as Ticket, settings: SettingsSchema.parse(JSON.parse(saved.value).settings) }
  } finally { db.close() }
}

/**
 * The stored Ticket with every clock the diagnosis reads moved back by `minutes` together, so the silence measured is
 * exactly that many minutes and nothing is left artificially fresh. `now` is the stored update time, which is what a
 * poll at that moment would have seen.
 *
 * The report stays a `progress` one, because that is the case the plan is built to distrust: a self-report of work is
 * activity but not evidence.
 */
function aged(ticket: Ticket, minutes: number): { ticket: Ticket; now: number } {
  const base = Date.parse(ticket.updatedAt)
  const iso = (offset: number): string => new Date(base - offset * 60_000).toISOString()
  return { now: base, ticket: { ...ticket, ended: undefined, inputs: [],
    assignments: [{ id: 'a-live', state: 'running', createdAt: iso(minutes + 5), startedAt: iso(minutes + 5),
      report: { state: 'progress', summary: 'still working', at: iso(minutes) } }],
    updatedAt: iso(minutes) } }
}

const present = existsSync(STORE)
describe.skipIf(!present)('the diagnosis on a real stored Ticket', () => {
  it('reports moving, then suspect once the activity window passes', () => {
    const source = storedTicket()
    expect(source).toBeDefined()
    const { ticket, settings } = source!
    const outcomes: string[] = []
    for (const minutes of [3, 11, 25]) {
      const sample = aged(ticket, minutes)
      const entry = diagnose(sample.ticket, { tickets: [sample.ticket], settings, now: sample.now,
        slotFree: true, sessionExists: () => true })
      outcomes.push(entry.status)
    }
    // Activity and evidence are checked in that order, so silence past the activity window is `suspect` and does not
    // also become `no_progress`: the weaker claim explains the stronger one.
    expect(outcomes).toEqual(['moving', 'suspect', 'suspect'])
  })
  it('surfaces a long silence instead of hiding it', () => {
    const source = storedTicket()
    const { ticket, settings } = source!
    const sample = aged(ticket, 25)
    const surfaced = diagnoseAll({ tickets: [sample.ticket], settings, now: sample.now,
      slotFree: true, sessionExists: () => true })
    expect(surfaced.map(entry => entry.status)).toEqual(['suspect'])
  })
  it('does not call a young worker stagnant just because it has no evidence yet', () => {
    const source = storedTicket()
    const { ticket, settings } = source!
    const sample = aged(ticket, 3)
    const entry = diagnose(sample.ticket, { tickets: [sample.ticket], settings, now: sample.now,
      slotFree: true, sessionExists: () => true })
    expect(entry.status).toBe('moving')
    expect(entry.reason).toMatch(/none yet/)
  })
})
