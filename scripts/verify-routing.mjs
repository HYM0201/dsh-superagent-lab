#!/usr/bin/env node
/**
 * Report what the deployment did with the last messages, by Ticket kind and by the model its worker actually ran on.
 *
 * Written because verifying the routing by hand took five attempts and four of them were wrong for the same reason:
 * an answer to "did it route?" cannot be read off the panel, it has to be read off the Ticket and the worker Session's
 * request header. This prints those two side by side so a mismatch is visible instead of argued about.
 *
 * Read-only. Opens the database and the Session logs, writes nothing.
 *
 *   node scripts/verify-routing.mjs [--limit 5] [--state E:\dsh\state\superagent] [--sessions C:\Users\...\.dsh\sessions]
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdDecompressSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** zstd frames are concatenated in these Session logs, so each frame is decompressed and their text joined. */
export function readSessionLog(file) {
  const raw = readFileSync(file)
  const parts = []
  let offset = 0
  while (offset < raw.length) {
    const next = raw.indexOf(MAGIC, offset + 1)
    const end = next === -1 ? raw.length : next
    try { parts.push(zstdDecompressSync(raw.slice(offset, end))) } catch { /* frame boundary */ }
    offset = end
  }
  return Buffer.concat(parts).toString('utf8')
}

/** The worker Session directory for a Ticket, wherever the workspace directory put it. */
export function sessionFile(root, sessionId) {
  for (const workspace of readdirSync(root)) {
    const candidate = join(root, workspace, sessionId, 'session.v4.jsonl.zstd')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** The provider and model the worker's first request ran under, which is the routing decision made for its Ticket. */
export function workerModel(root, sessionId) {
  const file = sessionFile(root, sessionId)
  if (!file) return { missing: 'worker Session not found' }
  for (const line of readSessionLog(file).split('\n')) {
    if (!line) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event.type !== 'request/header') continue
    const config = event.data?.header?.config ?? {}
    return { provider: config.provider, model: config.model, effort: config.reasoningEffort }
  }
  return { missing: 'no request/header recorded' }
}

export function options(argv) {
  const parsed = { limit: 5, state: 'E:\\dsh\\state\\superagent', sessions: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const text = argv[index]
    if (text === '--limit') parsed.limit = Number(argv[(index += 1)])
    else if (text === '--state') parsed.state = argv[(index += 1)]
    else if (text === '--sessions') parsed.sessions = argv[(index += 1)]
    else if (text === '--help' || text === '-h') { console.log('usage: node scripts/verify-routing.mjs [--limit n] [--state dir] [--sessions dir]'); process.exit(0) }
    else throw new Error(`unknown option ${text}`)
  }
  parsed.sessions ??= join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', 'sessions')
  return parsed
}

// Importing this for a test must not print a report or exit the process.
const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) report()

function report() {
const { limit, state, sessions } = options(process.argv.slice(2))
const database = join(state, 'orchestrator.sqlite')
if (!existsSync(database)) {
  console.error(`verify-routing: no database at ${database}`)
  process.exit(2)
}

const db = new DatabaseSync(database, { readOnly: true })
const settings = db.prepare("SELECT key, value FROM kv WHERE key LIKE 'settings-version:%'").all()
  .map(row => ({ revision: Number(row.key.split(':')[1]), saved: JSON.parse(row.value) }))
  .sort((a, b) => b.revision - a.revision)[0]
const routes = settings?.saved?.settings?.executor?.route ?? {}

const tickets = db.prepare('SELECT value FROM ticket').all()
  .map(row => JSON.parse(row.value))
  .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  .slice(0, limit)
db.close()

console.log(`deployment   = ${state}`)
console.log(`route        = ${Object.entries(routes).map(([kind, list]) => `${kind}:${(list[0]?.model ?? '-')}`).join('  ')}`)
console.log('')

for (const ticket of tickets) {
  const kind = ticket.taskKind ?? '(none)'
  const routed = kind === '(none)' ? undefined : routes[kind]?.[0]
  const actual = workerModel(sessions, `worker-${ticket.id}`)
  const agreed = routed && actual.provider === routed.provider && actual.model === routed.model
  console.log(`${ticket.id.slice(0, 10)}  kind=${kind.padEnd(9)} ${ticket.ended ? `ended/${ticket.ended.outcome}` : 'OPEN'}`)
  console.log(`   ${String(ticket.title ?? '').slice(0, 62)}`)
  console.log(`   wanted  ${routed ? `${routed.provider}/${routed.model}` : '(main model)'}`)
  console.log(`   ran     ${actual.missing ?? `${actual.provider}/${actual.model}${actual.effort ? ` / ${actual.effort}` : ''}`}`)
  console.log(`   ${routed ? (agreed ? 'AGREES' : 'DIFFERS') : '(no kind recorded: ran on the main model by design)'}`)
  console.log('')
}
}
