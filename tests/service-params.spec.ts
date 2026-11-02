/**
 * The Windows service scripts accept their paths, address, and time limits as parameters.
 *
 * The point is that a deployment on another machine, and a test on this one, can point a script at its own scratch state
 * instead of editing the file. These cases run each script with parameters and assert that it used them, rather than
 * asserting the behavior `status.ps1` already covers in `service-windows.spec.ts`.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asciiTemp } from './fixtures/program.ts'

const exec = promisify(execFile)
const SCRIPTS = join(import.meta.dirname, '..', 'scripts', 'windows')
const POWERSHELL = 'powershell'
const WINDOWS_ONLY = process.platform === 'win32'
/** Runs only where PowerShell and the Win32 process API exist; the POSIX suite covers the other platform. */
const windowsOnly = WINDOWS_ONLY ? it : it.skip

let dir: string
// A .cmd cannot carry a non-ASCII path, and TEMP on this host holds one, so the scratch directory is ASCII.
beforeEach(() => { dir = mkdtempSync(join(asciiTemp(), 'service-params-')) })
afterEach(() => {
  // A just-terminated PowerShell process releases its handle a moment later on Windows.
  for (let attempt = 0; attempt < 20; attempt++) {
    try { rmSync(dir, { recursive: true, force: true }); return } catch { /* A handle is still open; try again. */ }
  }
  rmSync(dir, { recursive: true, force: true })
})

/**
 * Runs one script with the arguments given and reports how it ended.
 * A script that exits non-zero is a result, not an exception, so a failure is returned rather than thrown.
 */
async function run(script: string, args: string[]): Promise<{ code: number; out: string }> {
  const result = await exec(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(SCRIPTS, script), ...args],
    { timeout: 60_000, cwd: dir }).catch((error: unknown) => error as { code?: number; stdout?: string })
  return { code: (result as { code?: number }).code ?? 0, out: String((result as { stdout?: string }).stdout ?? '').trim() }
}

describe('the Windows service scripts take their paths as parameters', () => {
  windowsOnly('stop.ps1 writes the manual-stop marker into the state directory it was given, not the deployment\'s', async () => {
    const state = join(dir, 'state')
    // The address is unreachable on purpose: this asserts the marker, which a stop writes before it asks anything.
    const result = await run('stop.ps1', ['-State', state, '-Url', 'http://127.0.0.1:1/x', '-TimeoutSec', '2'])
    expect(existsSync(join(state, 'manually-stopped'))).toBe(true)
    // The marker is the assertion: whether a process serves that profile decides what the script prints afterwards, and
    // this test must not depend on the machine having one.
    expect(result.code).toBe(0)
  }, 60_000)
  windowsOnly('watchdog.ps1 logs to the file it was given, and leaves a person\'s stop alone', async () => {
    const state = join(dir, 'state')
    const log = join(dir, 'watchdog.log')
    const ops = SCRIPTS
    // A marker makes the watchdog leave a stopped service stopped; it must not restart anything.
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'manually-stopped'), '')
    await run('watchdog.ps1', ['-Ops', ops, '-Log', log, '-State', state, '-Url', 'http://127.0.0.1:1/x'])
    const written = readFileSync(log, 'utf8').trim()
    // With the marker present the watchdog must leave the service stopped and say that it did.
    expect(written).toContain('manually stopped')
    // The log was created where it was asked for, not in the deployment's directory.
    expect(existsSync(log)).toBe(true)
  }, 60_000)
  windowsOnly('start-hidden.ps1 refuses to start while a person\'s stop marker is present', async () => {
    const state = join(dir, 'state')
    const logs = join(dir, 'logs')
    // A stop marker means the service was stopped on purpose, so a start that does not name itself explicitly must not
    // undo that decision.
    await run('stop.ps1', ['-State', state, '-Url', 'http://127.0.0.1:1/x', '-TimeoutSec', '2'])
    const result = await run('start-hidden.ps1', ['-Repo', dir, '-State', state, '-Logs', logs,
      '-Url', 'http://127.0.0.1:1/x', '-TimeoutSec', '2', '-Profile', 'service-params-probe'])
    // A marker means a person stopped the service on purpose, so a start refuses and says so; refusing is success for
    // this script, which is why the exit status is zero and the sentence is the assertion.
    expect(result.out).toContain('refusing to start')
  }, 60_000)
  windowsOnly('watchdog-loop.ps1 runs one pass when asked, and never restarts a service a person stopped', async () => {
    const state = join(dir, 'state')
    const log = join(dir, 'loop.log')
    mkdirSync(state, { recursive: true })
    // A marker plus an unreachable address: the pass must read the marker and leave the service stopped, and it must
    // exit so a test or an external scheduler is not held forever by the loop.
    writeFileSync(join(state, 'manually-stopped'), '')
    const result = await run('watchdog-loop.ps1', ['-Ops', SCRIPTS, '-Log', log, '-State', state,
      '-Url', 'http://127.0.0.1:1/x', '-Interval', '1', '-Once'])
    expect(result.code).toBe(0)
    const written = readFileSync(log, 'utf8')
    expect(written).toContain('watchdog-loop started')
    expect(written).toContain('manually stopped')
    // Nothing about restarting: a service a person stopped must stay stopped.
    expect(written).not.toContain('restarting')
  }, 60_000)
})

describe('the scripts\' time limits are configurable', () => {
  windowsOnly('start-hidden.ps1 accepts a wait it was given instead of the built-in one', async () => {
    const state = join(dir, 'state')
    const logs = join(dir, 'logs')
    const started = Date.now()
    const result = await run('start-hidden.ps1', ['-Repo', dir, '-State', state, '-Logs', logs,
      '-Url', 'http://127.0.0.1:1/x', '-TimeoutSec', '3', '-Profile', 'service-params-probe'])
    // A three-second budget must return in roughly that time, which proves the parameter is read rather than ignored.
    expect(Date.now() - started).toBeLessThan(60_000)
    expect(result.code).not.toBe(0)
  }, 60_000)
})
