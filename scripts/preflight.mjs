#!/usr/bin/env node
/**
 * The checks this repository needed the hard way, in one command.
 *
 * Every item here comes from a failure that cost time: a change whose diff was all line endings, a module guard that
 * kept percent-encoding, a stale build behind a running host, a settings document the schema refuses. Each is cheap to
 * check and expensive to miss.
 *
 * Scope is deliberately the working tree's changes, not the whole repository: a file that has carried CRLF since before
 * this shift is history, and `scripts/windows/*.ps1` uses CRLF on purpose. Reporting those would train a reader to
 * ignore the output.
 *
 * Read-only. Writes nothing, changes nothing.
 *
 *   node scripts/preflight.mjs            # the checks that need no running deployment
 *   node scripts/preflight.mjs --deploy   # also ask whether the running host loaded this build
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const REPO = 'E:\\dsh\\dsh-superagent'
const STATE = 'E:\\dsh\\state\\superagent'
const TEXT = /\.(ts|tsx|mjs|cjs|md|json|yml)$/

/** Paths this working tree has changed or added — the set a new problem can be introduced into. */
function changedFiles() {
  const out = execFileSync('git', ['-C', REPO, 'status', '--porcelain'], { encoding: 'utf8' })
  return out.split('\n').filter(Boolean).map(line => line.slice(3).trim()).filter(Boolean)
}

/** Changed text files that hold a CRLF ending, which makes a small change read as a full rewrite. */
function crlfFiles() {
  const offenders = []
  for (const path of changedFiles()) {
    const full = join(REPO, path)
    if (!TEXT.test(path) || !existsSync(full) || !statSync(full).isFile()) continue
    const bytes = readFileSync(full)
    for (let index = 1; index < bytes.length; index += 1) {
      if (bytes[index] === 10 && bytes[index - 1] === 13) { offenders.push(path); break }
    }
  }
  return offenders
}

/** Changed text files whose last byte is not a newline. */
function noTrailingNewline() {
  const offenders = []
  for (const path of changedFiles()) {
    const full = join(REPO, path)
    if (!TEXT.test(path) || !existsSync(full) || !statSync(full).isFile()) continue
    const bytes = readFileSync(full)
    if (bytes.length > 0 && bytes[bytes.length - 1] !== 10) offenders.push(path)
  }
  return offenders
}

/** Scripts that decide "am I the main module" with `pathname`, which keeps percent-encoding of spaces and non-ASCII. */
function unsafeModuleGuards() {
  const offenders = []
  const dir = join(REPO, 'scripts')
  for (const path of changedFiles()) {
    if (!path.startsWith('scripts/') || !/\.(mjs|cjs)$/.test(path)) continue
    const text = readFileSync(join(REPO, path), 'utf8')
    if (path === 'scripts/preflight.mjs') continue
    if (text.includes('new URL(import.meta.url).pathname')) offenders.push(path)
  }
  return offenders.length ? offenders : []
}

/** The build's mtime against the newest source file, so a stale `lib/` is visible before a restart. */
function buildAge() {
  const lib = join(REPO, 'lib', 'index.js')
  if (!existsSync(lib)) return { ok: false, detail: 'lib/index.js missing: run pnpm build' }
  const newest = dir => {
    const found = []
    const walk = path => {
      for (const entry of readdirSync(path)) {
        const next = join(path, entry)
        if (statSync(next).isDirectory()) walk(next)
        else found.push(statSync(next).mtimeMs)
      }
    }
    if (existsSync(dir)) walk(dir)
    return found
  }
  const times = [...newest(join(REPO, 'src')), ...newest(join(REPO, 'prompts'))]
  return Math.max(...times) > statSync(lib).mtimeMs
    ? { ok: false, detail: 'source is newer than lib: run pnpm build' }
    : { ok: true, detail: 'lib is newer than every source file' }
}

/** Whether the stored settings document survives the rule the build applies to it. */
function storedSettings() {
  const database = join(STATE, 'orchestrator.sqlite')
  if (!existsSync(database)) return { ok: true, detail: 'no deployment database here' }
  const db = new DatabaseSync(database, { readOnly: true })
  const revision = db.prepare("SELECT value FROM kv WHERE key = 'settings-revision'").get()?.value
  const saved = revision === undefined ? undefined : db.prepare('SELECT value FROM kv WHERE key = ?').get(`settings-version:${revision}`)
  db.close()
  if (!saved) return { ok: true, detail: 'no settings stored' }
  const directory = JSON.parse(saved.value).settings?.executor?.directory
  const accepted = directory === '' || /^(?:[A-Za-z]:[\\/]|[\\/][\\/])/.test(directory)
  return accepted
    ? { ok: true, detail: `directory ${JSON.stringify(directory)} is accepted` }
    : { ok: false, detail: `directory ${JSON.stringify(directory)} is refused on win32, so the read must fall back rather than throw` }
}

/**
 * Whether the Tickets created after this build carry the kind that picks their model.
 *
 * A Ticket from before the field existed has no kind and must not be counted: the check would then never pass and a
 * reader would learn to ignore it. Only Tickets created after `lib/index.js` was written are judged, because only those
 * ran under this build.
 */
function recentTicketKinds() {
  const database = join(STATE, 'orchestrator.sqlite')
  if (!existsSync(database)) return { ok: true, detail: 'no deployment database here' }
  const builtAt = Date.parse(statSync(join(REPO, 'lib', 'index.js')).mtime.toISOString())
  const db = new DatabaseSync(database, { readOnly: true })
  const tickets = db.prepare('SELECT value FROM ticket').all().map(row => JSON.parse(row.value))
  db.close()
  const after = tickets.filter(ticket => Date.parse(ticket.createdAt ?? '') > builtAt)
  if (after.length === 0) return { ok: true, detail: `none created since this build (${tickets.length} older)` }
  const missing = after.filter(ticket => !ticket.taskKind)
  return missing.length
    ? { ok: false, detail: `${missing.length} of ${after.length} created since this build carry no kind: check the accept path` }
    : { ok: true, detail: `all ${after.length} created since this build carry a kind` }
}
/** Whether a running host loaded this build, by comparing its start time with lib's mtime. */
function deploymentLoaded() {
  const lib = join(REPO, 'lib', 'index.js')
  if (!existsSync(lib)) return { ok: false, detail: 'lib/index.js missing' }
  let started
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | " +
      "Sort-Object StartTime | Select-Object -First 1 -ExpandProperty StartTime | " +
      "ForEach-Object { $_.ToString('o') }"], { encoding: 'utf8' }).trim()
    started = out ? Date.parse(out) : undefined
  } catch { started = undefined }
  if (!started) return { ok: false, detail: 'no running host found: check by hand' }
  return started > statSync(lib).mtimeMs
    ? { ok: true, detail: 'the running host started after this build' }
    : { ok: false, detail: 'the running host started before this build: restart to load it' }
}

const results = []
const check = (name, run) => {
  try {
    const verdict = run()
    results.push({ name, ok: verdict.ok, detail: verdict.detail })
  } catch (error) {
    results.push({ name, ok: false, detail: `threw: ${error.message}` })
  }
}

check('changed files use LF', () => {
  const offenders = crlfFiles()
  return offenders.length ? { ok: false, detail: offenders.join(', ') } : { ok: true, detail: 'none' }
})
check('changed files end with a newline', () => {
  const offenders = noTrailingNewline()
  return offenders.length ? { ok: false, detail: offenders.join(', ') } : { ok: true, detail: 'none' }
})
check('module guards use fileURLToPath', () => {
  const offenders = unsafeModuleGuards()
  return offenders.length ? { ok: false, detail: offenders.join(', ') } : { ok: true, detail: 'none' }
})
/**
 * Spec file changes whose teardown removes a scratch directory with a bare `rmSync`.
 *
 * A directory something still holds open is refused with EPERM on Windows, so a bare removal makes a test fail on
 * teardown instead of on what it asserts. Eighteen specs carried that; they all go through `removeTree` now, and this
 * keeps a new one from reintroducing it. A targeted removal of one file is not flagged: there is no such window.
 */
function bareRemovals() {
  const offenders = []
  for (const path of changedFiles()) {
    if (!path.startsWith('tests/') || !/\.spec\.tsx?$/.test(path)) continue
    const text = readFileSync(join(REPO, path), 'utf8')
    for (const line of text.split('\n')) {
      if (!/rmSync\(\w+, \{ recursive: true, force: true \}\)/.test(line)) continue
      if (!/afterEach|finally|teardown|stop\s*=/.test(line)) continue
      offenders.push(path)
      break
    }
  }
  return offenders
}
check('the build is newer than the source', buildAge)
check('the stored settings survive the schema', storedSettings)
check('spec teardowns use removeTree', () => {
  const offenders = bareRemovals()
  return offenders.length ? { ok: false, detail: offenders.join(', ') } : { ok: true, detail: 'none' }
})
check('Tickets created since this build carry a kind', recentTicketKinds)
if (process.argv.includes('--deploy')) check('the running host loaded this build', deploymentLoaded)

const width = Math.max(...results.map(result => result.name.length))
let failed = 0
for (const result of results) {
  if (!result.ok) failed += 1
  console.log(`${result.ok ? 'ok  ' : 'FAIL'}  ${result.name.padEnd(width)}  ${result.detail}`)
}
console.log('')
console.log(`${results.length - failed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
