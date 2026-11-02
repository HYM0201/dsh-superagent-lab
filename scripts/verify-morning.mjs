#!/usr/bin/env node
/**
 * The morning check, in one command: is this deployment healthy, does it run the build on disk, and did its Tickets route
 * where their kinds say.
 *
 * Written because verifying it by hand needs three tools and a database query, and the one thing a person waking up
 * wants is a single line saying whether the night's work landed.
 *
 * Read-only. Opens the database and Session logs; writes nothing.
 *
 *   node scripts/verify-morning.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const REPO = 'E:\\dsh\\dsh-superagent'
const STEPS = [
  { name: 'preflight', argv: ['scripts/preflight.mjs', '--deploy'],
    explains: 'line endings, module guards, build age, the stored settings, and whether the running host loaded this build' },
  { name: 'routing', argv: ['scripts/verify-routing.mjs', '--limit', '5'],
    explains: 'which model each Ticket ran on, against the model its kind names' },
  { name: 'archive', argv: ['scripts/archive-tickets.mjs', '--dry-run', '--days', '3'],
    explains: 'what a sweep would move out of the execution root, without moving it' },
]

let failed = 0
for (const step of STEPS) {
  console.log(`=== ${step.name} ===`)
  console.log(`    ${step.explains}`)
  console.log('')
  try {
    const out = execFileSync(process.execPath, [join(REPO, step.argv[0]), ...step.argv.slice(1)], { encoding: 'utf8', cwd: REPO })
    process.stdout.write(out.split('\n').map(line => `  ${line}`).join('\n').trimEnd() + '\n')
  } catch (error) {
    failed += 1
    // A step that reports problems is information, so its output is shown rather than swallowed; only a step that could
    // not run at all is marked as a failure of the check itself.
    const out = String(error.stdout ?? '')
    if (out) process.stdout.write(out.split('\n').map(line => `  ${line}`).join('\n').trimEnd() + '\n')
    if (!out) console.log(`  could not run: ${error.message.split('\n')[0]}`)
  }
  console.log('')
}

console.log('=== what to do with a red line ===')
console.log('  restart to load the build        the running host started before lib/index.js was written')
console.log('  the stored settings survive      the panel saved a path this platform refuses; the read falls back, but fix it')
console.log('  Tickets created since this build the accept path dropped task_kind again')
console.log('  DIFFERS                          a Ticket ran on a model its kind does not name: read route.<kind>')
console.log('')
if (existsSync(join(REPO, 'docs', 'pitfalls.md'))) console.log('background: docs/pitfalls.md')
process.exit(failed === 0 ? 0 : 1)
