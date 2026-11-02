/**
 * How a configured `executor.prepare` command becomes a process that runs it.
 *
 * The command stays one string, which the panel and the settings block already hold, and the interpreter is a separate
 * choice: `auto` takes the platform's shell, `sh` and `pwsh` force one for a command written in that language.
 * Translating between them is not attempted, because `$VAR` and `$env:VAR` mean different things and a silent
 * substitution would run a different command than the operator wrote.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isWindows, splitPath, spawnArgv } from './process.ts'

/** The shell a prepare command runs under; `auto` follows the platform. */
export const PrepareShellSchema = ['auto', 'sh', 'pwsh'] as const
export type PrepareShell = typeof PrepareShellSchema[number]

/** POSIX shell used for the default on POSIX, and when a command is written for it. */
const POSIX_SHELL = 'sh'
/** PowerShell program names, preferred first: `pwsh` is PowerShell 7, and Windows PowerShell 5.1 is always installed. */
const POWERSHELL = ['pwsh', 'powershell'] as const

/**
 * The argv that runs `command` under `shell`.
 *
 * PowerShell runs the text with `-Command`, which propagates an exit status from a cmdlet that throws and from a
 * native program that fails, so a failed prepare command still fails the ticket. POSIX keeps the original `sh -c`.
 *
 * When `shell` names PowerShell and this host has none, the returned argv names the preferred program anyway: the
 * spawn then fails with a message that says so, which is a per-Ticket failure rather than a thrown error that would
 * escape the Executor's launch path.
 * @param command - the configured command text.
 * @param shell - `auto`, `sh` or `pwsh`.
 * @param env - environment that supplies `PATH`, so the PowerShell lookup is the deployment's.
 */
export function prepareArgv(command: string, shell: PrepareShell = 'auto', env: Record<string, string | undefined> = process.env): string[] {
  const chosen = shell === 'auto' ? (isWindows ? 'pwsh' : POSIX_SHELL) : shell
  if (chosen === 'pwsh') {
    // `-NonInteractive` keeps a credential prompt from holding a worker slot; the prepare timeout covers the rest.
    return spawnArgv(powershellOnPath(env), ['-NoProfile', '-NonInteractive', '-Command', command], env)
  }
  return [POSIX_SHELL, '-c', command]
}

/**
 * The PowerShell program this host has, as `PATH` resolves it.
 *
 * With neither build on `PATH` it answers with the preferred name rather than throwing, so a deployment that cannot run
 * PowerShell learns it from the failed command's own diagnostics. `powershellMissing` reports that condition separately
 * for a caller that checks before it saves a command.
 */
export function powershellOnPath(env: Record<string, string | undefined> = process.env): string {
  const path = env['PATH'] ?? env['Path'] ?? ''
  for (const name of POWERSHELL) {
    // A bare name is resolved again when the child starts; this only decides which one to ask for.
    const found = splitPath(path).some(entry => {
      const directory = entry.replace(/[\\/]+$/, '')
      return !!directory && (isWindows
        ? ['.exe', ''].some(extension => existsSync(join(directory, `${name}${extension}`)))
        : existsSync(join(directory, name)))
    })
    if (found) return name
  }
  return POWERSHELL[0]!
}

/** True when a `pwsh` prepare command cannot run here, because this host has neither PowerShell build. */
export function powershellMissing(env: Record<string, string | undefined> = process.env): boolean {
  const path = env['PATH'] ?? env['Path'] ?? ''
  return !POWERSHELL.some(name => splitPath(path).some(entry => {
    const directory = entry.replace(/[\\/]+$/, '')
    return !!directory && (isWindows
      ? ['.exe', ''].some(extension => existsSync(join(directory, `${name}${extension}`)))
      : existsSync(join(directory, name)))
  }))
}
