/**
 * Batch-file bodies for the worker CLI shims on Windows.
 *
 * `CreateProcess` runs only PE images, and `PATH` lookup there is driven by `PATHEXT`, so a POSIX-style extensionless
 * `#!/bin/sh` file never runs. A shim is therefore a `.cmd` on Windows and stays `#!/bin/sh` on POSIX, and this module
 * owns only the Windows text so `environment.ts` keeps one set of rules for both platforms.
 *
 * Two facts shape every body here:
 * - `cmd /c` cannot carry a literal `%` as an argument: `^%` arrives as `^%` and `%%` collapses to `%` before the
 *   remainder is considered a variable name. A worker that passes `%` through a shim loses it. Nothing in this
 *   application sends message text through a shim, so the limit stays documented rather than worked around.
 * - The shim directory is the first `PATH` entry, so a wrapper that calls the program by name would find the shim
 *   again. Every body removes its own directory first, which is what keeps a `gh-agent.cmd` wrapper terminating.
 */
import { endsWithSeparator } from './process.ts'

/** The marker text a generated file carries, in the comment syntax of the platform. */
export const MARKER_TEXT = 'Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`). */
export const LEGACY_NAMES = ['dsh-tag', 'dsh-go', 'dsh-freelancer'] as const
/** The same names as they appear in a message that explains why a command is refused. */
export const legacy = (name: string): string => `dsh-${name.slice(4)}`

/** `cmd.exe` markers, one per name this project has written files under. */
export const batchMarkers = (): string[] => [MARKER_TEXT, ...LEGACY_NAMES.map(name => `Written by ${name} on every start; edits are lost.`)]

/**
 * Quotes a path for a batch file's `set` and command position: doubled quotes cannot appear in a Windows path, but a
 * path with `&`, `^`, `(` or `%` would otherwise be parsed by `cmd`, so the value is used quoted and `%` is doubled.
 */
export function quoteBatch(value: string): string {
  return `"${value.replace(/%/g, '%%').replace(/"/g, '""')}"`
}

/**
 * The prefix a Ticket's worker Session ID carries, mirroring `workerSessionId` in `executor/dsh.ts`.
 *
 * A shim uses it to tell the shell of a worker from any other shell in the same host: both inherit one process
 * environment, so the session ID is the only thing that separates them.
 */
export const WORKER_SESSION_PREFIX = 'worker-'

/**
 * Lines that set `workerEnv` only when the calling shell belongs to a worker Session.
 *
 * The host's own environment no longer carries the isolated git configuration, because the operator's tools share it
 * and a `useConfigOnly` gitconfig makes their commits fail. A worker's shell reaches it through this guard instead.
 */
function workerGuard(workerEnv: Record<string, string>): string[] {
  const entries = Object.entries(workerEnv)
  if (entries.length === 0) return []
  const length = WORKER_SESSION_PREFIX.length
  return [
    `if /I "!DSH_SESSION_ID:~0,${length}!"=="${WORKER_SESSION_PREFIX}" (`,
    ...entries.map(([name, value]) => `  set "${name}=${value.replace(/%/g, '%%')}"`),
    ')',
  ]
}

/** The lines that drop the shim's own directory from `PATH`, so a body resolves the real program instead of itself. */
const stripShimDirectory = [
  // `%~dp0` ends in a separator; trimming it makes it comparable with a `PATH` entry.
  'set "DSH_SHIM_SELF=%~dp0"',
  'if defined DSH_SHIM_SELF if "!DSH_SHIM_SELF:~-1!"=="\\" set "DSH_SHIM_SELF=!DSH_SHIM_SELF:~0,-1!"',
  // `%PATH:;=" "%` turns each entry into a quoted word, so `%%~P` strips the quotes and a space in a path survives.
  'set "DSH_SHIM_REST="',
  'for %%P in ("%PATH:;=" "%") do (',
  '  if /I not "%%~P"=="!DSH_SHIM_SELF!" if not "%%~P"=="" set "DSH_SHIM_REST=!DSH_SHIM_REST!;%%~P"',
  ')',
  'if defined DSH_SHIM_REST set "PATH=!DSH_SHIM_REST:~1!"',
  'set "DSH_SHIM_REST="',
]

/**
 * Builds the body that removes the shim directory from `PATH` and runs `program` with the caller's arguments.
 * @param program - absolute path of the real CLI, as the deployment configured it.
 * @param shimDir - directory holding this shim, removed from `PATH` so a wrapper reaches the real program.
 * @param workerEnv - variables set only when the calling shell belongs to a worker Session.
 */
export function forwardingBody(program: string, shimDir: string, workerEnv: Record<string, string> = {}): string {
  // The two paths in this body are written into the batch file, and `cmd.exe` reads a batch file in the console code
  // page rather than as UTF-8. A path outside ASCII would therefore arrive as `?`, so the shim's own directory comes
  // from `%~dp0`, which `cmd` resolves itself, and the program comes from the argument the generated name carries.
  // `shimDir` stays in the signature because the caller passes it and because `%~dp0` must match the same spelling.
  void shimDir
  return [
    '@echo off',
    'setlocal EnableExtensions EnableDelayedExpansion',
    ...stripShimDirectory,
    // The guard may name a file beside the shim itself, so the directory stays defined until after it runs.
    ...workerGuard(workerEnv),
    'set "DSH_SHIM_SELF="',
    // Delayed expansion makes `!` syntax, and the forwarded arguments are raw text from the caller. Turning it off
    // before the `%*` line keeps a caller's `!` intact; the strip above is the only step that needs it.
    'setlocal DisableDelayedExpansion',
    `${program} %*`,
    'exit /b %ERRORLEVEL%',
  ].join('\r\n')
}

/**
 * Builds the body that refuses one command by name.
 * @param name - the blocked command name the worker typed.
 * @param login - the agent account, so the message says which CLI may be used instead.
 */
export function refusalBody(name: string, login: string): string {
  return refusalFor(`${name} is blocked in this installation; use gh, which acts as ${login}.`)
}

/**
 * True when a batch file could not carry `value` through `cmd.exe`, which reads a batch file in the console code page
 * rather than as UTF-8. A path outside ASCII would arrive as `?`, so a deployment whose shim or wrapper path needs
 * one gets a refusal rather than a shim that silently runs nothing.
 */
export function outsideBatchCodePage(...values: readonly string[]): string | undefined {
  return values.find(value => /[^\x20-\x7E]/.test(value))
}

/** Builds the body that prints one refusal message on stderr and exits 1, for any reason a shim must refuse. */
export function refusalFor(message: string): string {
  // A message on stderr, never on stdout: `CliError` reads stderr and a caller may parse stdout.
  return ['@echo off', `>&2 echo ${escapeEcho(message)}`, 'exit /b 1'].join('\r\n')
}

/** Escapes the characters `echo` would otherwise treat as syntax in an unquoted message. */
function escapeEcho(message: string): string {
  return message.replace(/[&|<>^()%]/g, char => `^${char}`)
}

/** Removes a trailing separator so two spellings of one directory compare equal in a batch test. */
function stripSeparator(dir: string): string {
  return endsWithSeparator(dir) && dir.length > 3 ? dir.replace(/[\\/]+$/, '') : dir
}

/** The batch-file name a bare command becomes on Windows. */
export const batchName = (name: string): string => `${name}.cmd`
