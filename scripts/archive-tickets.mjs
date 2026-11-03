#!/usr/bin/env node
/**
 * Move the directories of long-finished Tickets out of the execution root and into `<root>\_archive\<name>`.
 *
 * The orchestrator database says which Tickets are done and where their Executor worked; the filesystem only says
 * whether a move is still possible. Opening the database read-only keeps the sweep from touching live Ticket state,
 * and keeping every per-Ticket problem (directory gone, archive name taken, rename refused) local means one stuck
 * directory cannot block the rest of the sweep. Nothing is ever deleted: a Ticket whose directory is already missing
 * is reported as skipped and left for a person.
 *
 * Usage: node scripts/archive-tickets.mjs [--dry-run] [--days <n>] [--root <dir>]
 *
 *   --dry-run    Print the moves without creating `_archive` or renaming anything.
 *   --days <n>   Archive Tickets ended more than n whole days ago (default 3).
 *   --root <dir> Execution root to archive under (default E:\dsh\state\superagent\work).
 *
 * `scanned` counts ended Tickets older than the cutoff, so moved + skipped === scanned. In a dry run `moved`
 * counts the moves that would happen.
 *
 * Exit codes: 0 the sweep finished (skips included), 1 bad usage, 2 the database could not be opened or read.
 */
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const DATABASE = 'E:\\dsh\\state\\superagent\\orchestrator.sqlite'
const WORK_ROOT = 'E:\\dsh\\state\\superagent\\work'
const ARCHIVE = '_archive'
const RETENTION_DAYS = 3
const DAY = 86_400_000
const USAGE = 'usage: node scripts/archive-tickets.mjs [--dry-run] [--days <n>] [--root <dir>] [--database <file>]'

class UsageError extends Error {}
class FatalError extends Error {}

const reason = (error) => (error instanceof Error ? error.message : String(error))

export function parseArgs(argv) {
  const parsed = { dryRun: false, days: RETENTION_DAYS, root: resolve(WORK_ROOT), help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const text = argv[i]
    const equals = text.indexOf('=')
    const flag = equals === -1 ? text : text.slice(0, equals)
    const inline = equals === -1 ? undefined : text.slice(equals + 1)
    const value = () => {
      const raw = inline ?? argv[(i += 1)]
      if (raw === undefined || raw === '') throw new UsageError(`${flag} needs a value`)
      return raw
    }
    switch (flag) {
      case '--dry-run':
        parsed.dryRun = true
        break
      case '--days': {
        const raw = value()
        const days = Number(raw)
        // A fraction or a negative would silently archive the wrong set, so reject it instead of rounding.
        if (!Number.isInteger(days) || days < 0) throw new UsageError(`--days must be a whole number, got ${raw}`)
        parsed.days = days
        break
      }
      case '--root':
        parsed.root = resolve(value())
        break
      case '--database':
        // The database says which Tickets are ended and where their directories are. Pointing --root at a tree the
        // database does not describe would skip every Ticket and still exit 0, so the two move together.
        parsed.database = resolve(value())
        break
      case '--help':
      case '-h':
        parsed.help = true
        break
      default:
        throw new UsageError(`unknown option ${text}`)
    }
  }
  return parsed
}

/**
 * Ended Tickets older than `cutoff`, oldest first so a run interrupted halfway leaves a stable prefix archived.
 * JSON is parsed here rather than with json_extract so a single damaged row is skipped instead of failing the query.
 */
export function endedTickets(cutoff, database) {
  let db
  try {
    db = new DatabaseSync(database, { readOnly: true })
    const found = []
    for (const row of db.prepare('SELECT id, value FROM ticket').all()) {
      let ticket
      try {
        ticket = JSON.parse(row.value)
      } catch {
        continue
      }
      const endedAt = Date.parse(ticket?.ended?.at ?? '')
      if (Number.isNaN(endedAt) || endedAt >= cutoff) continue
      found.push({ id: row.id, endedAt, directory: ticket?.execution?.directory })
    }
    return found.sort((a, b) => a.endedAt - b.endedAt || a.id.localeCompare(b.id))
  } catch (error) {
    throw new FatalError(`cannot read ${database}: ${reason(error)}`)
  } finally {
    db?.close()
  }
}

/** Strict descendant test: the parent itself does not count, because a Ticket directory is never the root. */
export function within(parent, child) {
  const rel = relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** A Ticket directory can vanish between the database read and the move; that is a skip, not a crash. */
export function directoryState(path) {
  try {
    return statSync(path).isDirectory() ? 'directory' : 'file'
  } catch {
    return 'missing'
  }
}

/**
 * Where a Ticket directory should go, or why it cannot go there.
 * The containment check keeps a bad or stale `execution.directory` from renaming something unrelated to the root.
 */
export function destination(root, directory, id) {
  if (typeof directory !== 'string' || directory === '') return { problem: 'no directory recorded' }
  if (!isAbsolute(directory)) return { problem: 'directory is not absolute' }
  const source = resolve(directory)
  // A deployment that shares one directory records the root itself as every Ticket's directory. Saying "outside the
  // execution root" for that would send a person looking for a path mistake that is not there; the honest answer is
  // that there is nothing per-Ticket to move, and that archiving is meaningless until the deployment stops sharing.
  if (source === resolve(root)) return { problem: 'the deployment shares one directory for every Ticket, so nothing is per-Ticket to archive' }
  if (!within(root, source)) return { problem: 'directory is outside the execution root' }
  const archive = join(root, ARCHIVE)
  if (source === archive || within(archive, source)) return { problem: 'already archived' }
  // Two Tickets may share a directory name. Suffixing the Ticket id keeps a repeat run moving them instead
  // of skipping the second one forever, which is what "target exists" did before.
  const target = join(archive, basename(source))
  return { source, target, alternate: join(archive, `${basename(source)}-${String(id ?? '').slice(0, 8)}`) }
}

export function run({ dryRun, days, root, database }) {
  const cutoff = Date.now() - days * DAY
  const archive = join(root, ARCHIVE)
  const tickets = endedTickets(cutoff, database ?? DATABASE)
  // Dry runs must not create `_archive`, so a planned target is remembered here instead of on disk.
  const planned = new Set()
  let moved = 0
  let skipped = 0
  let rootMismatch = 0
  const skip = (label, problem) => {
    skipped += 1
    if (problem === `directory is outside the execution root`) rootMismatch += 1
    console.log(`skip ${label} (${problem})`)
  }

  for (const ticket of tickets) {
    const plan = destination(root, ticket.directory, ticket.id)
    const label = plan.source ?? ticket.directory ?? `ticket ${ticket.id}`
    if (plan.problem) {
      skip(label, plan.problem)
      continue
    }
    const state = directoryState(plan.source)
    if (state !== 'directory') {
      skip(plan.source, state === 'missing' ? 'directory missing' : 'not a directory')
      continue
    }
    // A name already in the archive belongs to another Ticket, so the id keeps both on record rather than skipping one.
    let target = plan.target
    if (existsSync(target) || planned.has(target)) target = plan.alternate
    if (existsSync(target) || planned.has(target)) {
      skip(plan.source, 'target exists')
      continue
    }
    planned.add(target)
    if (!dryRun) {
      try {
        mkdirSync(archive, { recursive: true })
        // Rename, never copy: the archive is on the same volume and a partial copy would be worse than a skip.
        renameSync(plan.source, target)
      } catch (error) {
        skip(plan.source, `rename failed: ${reason(error)}`)
        continue
      }
    }
    console.log(`move ${plan.source} -> ${target}`)
    moved += 1
  }

  // A sweep where every Ticket was skipped for the same root mismatch means --root and the database describe
  // different deployments: that is a wrong invocation, not a finished sweep, so it fails rather than reporting success.
  if (moved === 0 && skipped === tickets.length && tickets.length > 0 && rootMismatch > 0) {
    throw new UsageError(`every Ticket was outside ${root}; point --root and --database at the same deployment`)
  }
  // The window is said out loud because a sweep that finds nothing looks identical to a sweep with nothing to do:
  // the default is "ended more than three days ago", so a deployment whose Tickets are all today scans zero.
  console.log(`window=${days} day(s) before ${new Date(cutoff).toISOString()}`)
  console.log(`scanned=${tickets.length} moved=${moved} skipped=${skipped}`)

  }


// Only when invoked directly: importing this for a test must not touch the archive.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      console.log(USAGE)
      process.exit(0)
    }
    run(options)
  } catch (error) {
    console.error(`archive-tickets: ${reason(error)}`)
    if (error instanceof UsageError) {
      console.error(USAGE)
      process.exit(1)
    }
    process.exit(2)
  }
}
