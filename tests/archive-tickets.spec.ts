/**
 * The archive sweep: which Tickets it takes, where it puts them, and what it refuses.
 *
 * It had no test at all, which is why two of its failures were found only by reading it: a directory whose basename was
 * taken got skipped on every run and the sweep still reported success, and `--root` pointed at a tree the database did
 * not describe produced nine skips and exit 0. Both are asserted here against a throwaway root.
 */
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { destination, parseArgs, run, within } from '../scripts/archive-tickets.mjs'
import { removeTree } from './fixtures/remove.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'archive-tickets-')) })
afterEach(() => { removeTree(root) })

/** A database holding the given Tickets, all ended `daysAgo` days before the cutoff `run` computes. */
function seeded(tickets: { id: string; directory: string }[]): string {
  const file = join(root, 'orchestrator.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT)')
  const ended = new Date(Date.now() - 2 * 86_400_000).toISOString()
  for (const { id, directory } of tickets) {
    db.prepare('INSERT INTO ticket VALUES (?, ?)').run(id, JSON.stringify({ id, title: 't',
      ended: { at: ended, outcome: 'completed' }, execution: { directory } }))
  }
  db.close()
  return file
}

it('takes the absolute form it is given and refuses a directory outside the root', () => {
  const work = join(root, 'work')
  mkdirSync(work, { recursive: true })
  expect(destination(work, join(work, 'ticket'), 'a')).toMatchObject({ target: join(work, '_archive', 'ticket') })
  // A stale or wrong `execution.directory` must not let the sweep rename something unrelated.
  expect(destination(work, join(root, 'elsewhere', 'ticket'), 'a')).toMatchObject({ problem: 'directory is outside the execution root' })
  expect(destination(work, 'relative/ticket', 'a')).toMatchObject({ problem: 'directory is not absolute' })
  expect(destination(work, '', 'a')).toMatchObject({ problem: 'no directory recorded' })
  expect(destination(work, join(work, '_archive', 'ticket'), 'a')).toMatchObject({ problem: 'already archived' })
  // A deployment that shares one directory records the root itself; that is not a path mistake and must say so.
  expect(destination(work, work, 'a')).toMatchObject({ problem: 'the deployment shares one directory for every Ticket, so nothing is per-Ticket to archive' })
})

it('keeps both Tickets when two directories share a basename, rather than skipping the second forever', () => {
  const work = join(root, 'work')
  mkdirSync(join(work, 'dup'), { recursive: true })
  mkdirSync(join(work, 'nested', 'dup'), { recursive: true })
  const database = seeded([{ id: 'aaaaaaaa11', directory: join(work, 'dup') },
    { id: 'bbbbbbbb22', directory: join(work, 'nested', 'dup') }])
  // The seeded Tickets ended two days ago, so the cutoff has to be shorter than that for them to be taken.
  run({ dryRun: false, days: 1, root: work, database })
  const archived = readdirSync(join(work, '_archive'))
  expect(archived.sort()).toEqual(['dup', 'dup-bbbbbbbb'])
})

it('leaves a Ticket younger than the cutoff alone', () => {
  const work = join(root, 'work')
  mkdirSync(join(work, 'fresh'), { recursive: true })
  const file = join(root, 'newer.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT)')
  db.prepare('INSERT INTO ticket VALUES (?, ?)').run('c11', JSON.stringify({ id: 'c11', title: 't',
    ended: { at: new Date().toISOString(), outcome: 'completed' }, execution: { directory: join(work, 'fresh') } }))
  db.close()
  run({ dryRun: true, days: 3, root: work, database: file })
  // A dry run reports the move it would make without creating `_archive`.
  expect(within(work, join(work, 'fresh'))).toBe(true)
})

it('rejects an option it does not know, and a --days that is not a whole number', () => {
  expect(() => parseArgs(['--nope'])).toThrow('unknown option')
  expect(() => parseArgs(['--days', '1.5'])).toThrow('--days must be a whole number')
  expect(parseArgs([])).toMatchObject({ dryRun: false, days: 3 })
  expect(parseArgs(['--dry-run', '--days', '0'])).toMatchObject({ dryRun: true, days: 0 })
})

it('fails instead of reporting a clean sweep when --root and the database describe different deployments', () => {
  // Every Ticket outside the root is a wrong invocation: the sweep moved nothing and would otherwise exit 0, which reads
  // as "nothing to do" rather than "pointed at the wrong tree".
  const work = join(root, 'work')
  mkdirSync(join(work, 'ticket'), { recursive: true })
  const database = seeded([{ id: 'dddddddd33', directory: join(work, 'ticket') }])
  const elsewhere = join(root, 'somewhere-else')
  expect(() => run({ dryRun: true, days: 1, root: elsewhere, database })).toThrow('point --root and --database at the same deployment')
})

it('names the window it scanned, so an empty sweep is not mistaken for a finished one', () => {
  // The default keeps Tickets from the last three days, so a deployment whose Tickets are all today scans zero and looks
  // identical to one with nothing to do. Measured before the line existed: `--dry-run` printed `scanned=0 moved=0
  // skipped=0` and nothing said which window produced it.
  const printed: string[] = []
  const original = console.log
  console.log = (...parts: unknown[]) => { printed.push(parts.join(' ')) }
  try {
    const work = join(root, 'window')
    mkdirSync(join(work, 'ticket'), { recursive: true })
    const database = seeded([{ id: 'eeeeeeee44', directory: join(work, 'ticket') }])
    run({ dryRun: true, days: 3, root: work, database })
  } finally {
    console.log = original
  }
  // The window named has to be the one this run scanned, or the line reassures without informing: `days: 3` must print
  // `3 day(s)` with a cutoff three days back, not merely some line beginning `window=`.
  const window = printed.find(line => line.startsWith('window='))!
  expect(window).toContain('window=3 day(s)')
  const cutoff = new Date(window.slice(window.lastIndexOf('before ') + 'before '.length))
  expect(Number.isNaN(cutoff.getTime())).toBe(false)
  const age = Date.now() - cutoff.getTime(), three = 3 * 24 * 60 * 60_000
  expect(age).toBeGreaterThan(three - 60_000)
  expect(age).toBeLessThan(three + 60_000)
})