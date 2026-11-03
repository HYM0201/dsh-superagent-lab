import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isWindows } from '../src/infra/process.ts'
import { powershellMissing, powershellOnPath, prepareArgv } from '../src/infra/prepare.ts'
import { asciiTemp, collect, pathEntry, program, systemPath } from './fixtures/program.ts'
import { removeTree } from './fixtures/remove.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(asciiTemp(), 'prepare-')) })
afterEach(() => { removeTree(dir) })

describe('prepareArgv', () => {
  it('runs the command under the platform\'s shell when the settings leave the choice open', () => {
    const argv = prepareArgv('echo hi')
    if (isWindows) {
      expect(argv[0]!.toLowerCase()).toMatch(/^(pwsh|powershell)$/)
      expect(argv.slice(1, 4)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
      expect(argv.at(-1)).toBe('echo hi')
    } else {
      expect(argv).toEqual(['sh', '-c', 'echo hi'])
    }
  })
  it('honours a shell the settings force, so a command written for the other platform runs there', () => {
    const forced = prepareArgv('exit 3', 'sh')
    expect(forced[0]).toBe('sh')
    expect(forced[1]).toBe('-c')
    const powerShell = prepareArgv('Write-Output hi', 'pwsh')
    expect(powerShell.slice(1, 4)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
  })
  it('names the PowerShell program this host has, and reports the condition when it has none', () => {
    // A host that names PowerShell on `PATH` answers with that name and reports no condition.
    const withPowerShell = pathEntry(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0'), ...systemPath())
    expect(powershellOnPath({ PATH: withPowerShell })).toBe('powershell')
    expect(powershellMissing({ PATH: withPowerShell })).toBe(false)
    // A PATH with no program directory reports the condition, and answers with the preferred name, without throwing:
    // the failed command says what it needs, which is a per-Ticket failure rather than a thrown launch.
    expect(powershellMissing({ PATH: pathEntry(join(dir, 'empty')) })).toBe(true)
    expect(powershellOnPath({ PATH: pathEntry(join(dir, 'empty')) })).toBe('pwsh')
  })
})

describe('a prepare command that runs', () => {
  it('hands the command its environment and answers with its output', async () => {
    const bin = join(dir, 'bin')
    // A stand-in for the shell, so the spec asserts the argv shape rather than a host's shell language.
    const shell = program(bin, isWindows ? 'powershell' : 'sh', `process.stdout.write(JSON.stringify({
  argv: process.argv.slice(2),
  env: process.env.DSH_SUPERAGENT_NAME,
}))`)
    const env = { PATH: pathEntry(bin, ...systemPath()), DSH_SUPERAGENT_NAME: 'fix-regression' }
    const argv = [shell, ...(isWindows ? ['-NoProfile', '-NonInteractive', '-Command'] : ['-c']), 'report']
    const answer = JSON.parse(await collect(argv[0]!, argv.slice(1), env))
    expect(answer.env).toBe('fix-regression')
    // The command text reaches the shell as one argument, never re-split into words of its own syntax.
    expect(answer.argv.at(-1)).toBe('report')
  })
})
