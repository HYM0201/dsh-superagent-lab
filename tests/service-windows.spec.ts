/**
 * Tests for `scripts/windows/status.ps1`, the PowerShell counterpart of `scripts/dsh-superagent status`.
 *
 * The POSIX script drives its lifecycle through `tmux`, `fcntl` and `SIGINT`; this one reads the management API and the
 * process table, and answers the same four status codes. Its spec runs on Windows only, because it needs PowerShell and
 * the Win32 process APIs, and the POSIX spec covers the other platform.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTree } from './fixtures/remove.ts'

const exec = promisify(execFile)
/** The script under test, beside this spec's directory. */
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'windows', 'status.ps1')
const POWERSHELL = 'powershell'
const WINDOWS_ONLY = process.platform === 'win32'
const windowsOnly = WINDOWS_ONLY ? it : it.skip

let state: string
let marker: string
beforeEach(() => {
  state = mkdtempSync(join(process.env['TEMP'] ?? 'C:\\Windows\\Temp', 'service-windows-'))
  marker = join(state, 'manually-stopped')
})
afterEach(() => { removeTree(state) })

/**
 * Runs the status script the way the operator does, with the state directory and URL this test controls.
 * @param url - the management API address the script asks.
 * @returns the exit status and the parsed report the script printed.
 */
async function status(url = 'http://127.0.0.1:1/orchestrator/api/state'): Promise<{ code: number; report: Record<string, unknown> }> {
  const result = await exec(POWERSHELL, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
    '-State', state, '-Url', url], { timeout: 30_000 }).catch((error: unknown) => error as { code?: number; stdout?: string })
  const text = String((result as { stdout?: string }).stdout ?? '').trim()
  return { code: (result as { code?: number }).code ?? 0, report: text ? JSON.parse(text) as Record<string, unknown> : {} }
}

describe('the Windows service status', () => {
  windowsOnly('reports the state directory, the URL it asks, and whether a person stopped the service', async () => {
    // No process serves the profile and no marker exists, so the answer is the restartable code 1.
    expect(await status()).toMatchObject({ code: 1, report: { url: 'http://127.0.0.1:1/orchestrator/api/state', manually_stopped: false } })
    // A marker written by `stop.ps1` says a person stopped the service on purpose, and the report carries that fact.
    writeFileSync(marker, '')
    const { code, report } = await status()
    expect(report.manually_stopped).toBe(true)
    expect(code).toBe(1)
    rmSync(marker)
  }, 30_000)
  windowsOnly('names the process list, the health map and the setup problem the script read', async () => {
    const { report } = await status()
    // A process may serve this profile on the machine running the tests, so the list is checked for its shape rather
    // than for being empty; the health map and the setup are what an unreachable URL leaves behind.
    expect(Array.isArray(report.pids)).toBe(true)
    // An unreachable service leaves the health and error maps empty, and reports no setup problem.
    expect(report.health).toEqual({})
    expect(report.errors).toEqual({})
    expect(report.setup).toBeNull()
  }, 30_000)
  windowsOnly('answers a service that is not reachable as a restartable code 1', async () => {
    // The URL answers nothing, so the script cannot ask it and reports the process and runtime state it can see.
    mkdirSync(join(state, 'nested'), { recursive: true })
    expect((await status()).code).toBe(1)
  }, 30_000)
})
