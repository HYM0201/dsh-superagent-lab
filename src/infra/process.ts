/**
 * Central process adaptation: how a configured program and its arguments become the argv a provider spawns.
 *
 * POSIX passes the program and its arguments through unchanged. Windows cannot: `CreateProcess` runs only PE images,
 * so a `.cmd`/`.bat` wrapper (such as a deployment's `gh-agent.cmd`) has to be handed to `ComSpec` and a `.ps1` to
 * PowerShell. This module owns that translation, the command lookup that finds a bare name on `PATH` with `PATHEXT`,
 * and the argument quoting `cmd.exe` needs.
 *
 * Quoting is a **call convention**, never a security boundary: it keeps a message body with spaces, quotes or `&`
 * from being reparsed as extra arguments, but a caller that names another executable by absolute path is still free
 * to run it. That matches how the worker shims work, where `blockedCommands` blocks a name, not a path.
 *
 * **Percent signs are a hard limit of `cmd.exe`.** Every escape tried on a command line either survives literally
 * (`^%`) or removes only one percent before expanding the rest (`%%`), so a batch file cannot receive a literal `%`
 * in an argument. Paths through a shell therefore document that limit; the parts of this application that hand a
 * message body to a CLI do not route it through one.
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, sep, win32 } from 'node:path'

/** Platforms where a program is a PE image and `.cmd`/`.bat`/`.ps1` need an interpreter. */
export const isWindows = process.platform === 'win32'

/** PowerShell used to run a `.ps1` a deployment configured explicitly. */
const POWERSHELL = 'pwsh'

/**
 * Path environment variable names Windows treats as one key; a child may carry both `PATH` and `Path`, and writing
 * only one leaves the other in front of it.
 */
export const PATH_NAMES = isWindows ? ['PATH', 'Path', 'path'] : ['PATH']

/** True when `name` has a directory separator, so it is a path rather than a bare command name. */
export function isPathLike(name: string): boolean {
  return name.includes('/') || name.includes('\\')
}

/** Splits a `PATH` value with the platform's separator. */
export function splitPath(value: string): string[] {
  return value.split(isWindows ? win32.delimiter : delimiter)
}

/** Joins `PATH` entries with the platform's separator. */
export function joinPath(entries: readonly string[]): string {
  return entries.filter(Boolean).join(isWindows ? win32.delimiter : delimiter)
}

/** Reads `PATH` from an environment regardless of the key's case, so `Path` and `PATH` resolve the same. */
export function pathOf(env: Record<string, string | undefined>): string {
  for (const name of PATH_NAMES) {
    const value = env[name]
    if (value) return value
  }
  return ''
}

/**
 * Merges environment overrides into a copy of `base` the way Windows does: an existing key is replaced regardless of
 * its case, so a child never carries both `PATH` and `Path` with different values.
 */
export function mergeEnv(base: Record<string, string | undefined>, overrides: Record<string, string | undefined>): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...base }
  if (!isWindows) return Object.assign(merged, overrides)
  for (const [name, value] of Object.entries(overrides)) {
    for (const existing of Object.keys(merged)) {
      if (existing !== name && existing.toLowerCase() === name.toLowerCase()) delete merged[existing]
    }
    merged[name] = value
  }
  return merged
}

/** The extensions a bare name may carry on Windows, from `PATHEXT` or the usual set; `''` covers an extensionless file. */
function extensions(env: Record<string, string | undefined>): string[] {
  if (!isWindows) return ['']
  const declared = env['PATHEXT'] ?? env['Pathext'] ?? ''
  const list = declared ? declared.split(';').filter(Boolean).map(extension => extension.toLowerCase()) : ['.com', '.exe', '.bat', '.cmd']
  // A deployment may configure a bare name for an extensionless shim, as POSIX does.
  return [...new Set(['', ...list])]
}

/** True when a file exists and a caller may execute it; on Windows an executable bit is not a permission that exists. */
function executableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    if (isWindows) return true
    accessSync(file, constants.X_OK)
    return true
  } catch { return false }
}

/**
 * Resolves a configured program to an executable file the way the shell would: an absolute path is verified, a bare
 * name is searched on `PATH` with `PATHEXT` (Windows, case-insensitive), and a relative path with separators is
 * rejected because its resolution base is undefined.
 * @param program - command name or absolute path as the deployment configured it.
 * @param options.path - `PATH` value to search; defaults to the process's own.
 * @param options.exclude - a directory to skip, which keeps a wrapper from resolving the shim that calls it.
 * @param options.env - environment carrying `PATHEXT` when it differs from the process's.
 * @throws Error naming the program and why it is not runnable.
 */
export function resolveProgram(program: string, options: { path?: string; exclude?: string; env?: Record<string, string | undefined> } = {}): string {
  const env = options.env ?? process.env
  const path = options.path ?? pathOf(env)
  if (isPathLike(program) && !isAbsolute(program)) throw new Error(`${program} must be a command name or an absolute path`)
  if (isAbsolute(program)) {
    if (executableFile(program)) return program
    throw new Error(`${program} is not an executable file`)
  }
  for (const entry of splitPath(path)) {
    if (!isAbsolute(entry)) continue
    if (options.exclude && samePath(entry, options.exclude)) continue
    for (const extension of extensions(env)) {
      const candidate = join(entry, program + extension)
      if (executableFile(candidate)) return candidate
    }
  }
  throw new Error(`${program} is not an executable file on PATH`)
}

/**
 * Compares two directories on the platform's terms: the same real path, after a symbolic link or junction is
 * followed, with Windows ignoring case and accepting either separator.
 *
 * A `PATH` entry may name the same directory through a link, which a string comparison would treat as another
 * directory and let a stale shim resolve past the exclusion.
 */
export function samePath(a: string, b: string): boolean {
  const normalize = (value: string): string => {
    let real = value
    try { real = realpathSync(value) } catch { /* A path that does not exist yet is compared as written. */ }
    const slashed = isWindows ? real.replaceAll('/', '\\') : real
    const trimmed = slashed.length > 3 || (isWindows && slashed.length === 3) ? slashed.replace(/[\\/]+$/, '') : slashed
    return isWindows ? trimmed.toLowerCase() : trimmed
  }
  return normalize(a) === normalize(b)
}

/** True when `dir` ends in a separator. */
export const endsWithSeparator = (dir: string): boolean => dir.endsWith(sep) || dir.endsWith('/')

/**
 * Quotes one argument for `cmd.exe`.
 *
 * `cmd /s /c` strips the outermost quote pair and then applies its own metacharacter rules, so an argument that is
 * empty or holds anything but plainly safe characters is wrapped in quotes, an embedded quote is doubled, and a
 * trailing backslash run is doubled so it cannot close the quote early.
 *
 * A line break cannot be carried: `cmd` ends the command at it, so the text after the break is read as another
 * command and the target receives only the part before. Measured on this host, with the exact argv this function
 * builds. A caller that passes a message body must therefore reject a line break rather than rely on quoting, and
 * `hasLineBreak` is what it checks.
 *
 * A literal `%` and `!` do round trip through this path when they arrive as arguments rather than as command text:
 * `cmd /d /s /v:off /c` does not expand them here, and a batch file that disables delayed expansion passes them on.
 */
export function quoteForCmd(argument: string): string {
  if (/^[A-Za-z0-9_.:/@+-]+$/.test(argument)) return argument
  return `"${argument.replace(/"/g, '""').replace(/\\+$/, run => run + run)}"`
}

/**
 * True when an argument cannot be carried as a command-line argument at all, because `cmd` would read the rest as a
 * separate command. A caller decides what to do about it; this only names the condition.
 */
export const hasLineBreak = (argument: string): boolean => /\r|\n/.test(argument)

/** True when the program is a batch file, so a caller knows `cmd.exe` would sit between it and the target process. */
export function isBatchFile(program: string): boolean {
  if (!isWindows) return false
  const lower = program.toLowerCase()
  return lower.endsWith('.cmd') || lower.endsWith('.bat')
}

/** True when the program is a PowerShell script a deployment configured explicitly. */
export function isPowerShellFile(program: string): boolean {
  return isWindows && program.toLowerCase().endsWith('.ps1')
}

/**
 * Translates a program and its arguments into the argv a provider spawns.
 *
 * - POSIX: unchanged, `[program, ...args]`.
 * - Windows `.ps1`: `[pwsh, '-NoProfile', '-NonInteractive', '-File', script, ...args]`; PowerShell takes each argument
 *   as data, so no further quoting applies.
 * - Windows `.cmd`/`.bat`: `[ComSpec, '/d', '/s', '/v:off', '/c', <wrapped command line>]`. The whole line is wrapped
 *   in one extra quote pair, which `/s` needs to strip before applying its own rules.
 * - Everything else: unchanged.
 *
 * A provider that spawns through this argv on Windows must set Node's `windowsVerbatimArguments`, because Node would
 * otherwise re-quote the `/c` payload and split the wrapper apart.
 *
 * @param program - the executable to run, already resolved when it was a bare name.
 * @param args - arguments passed through as data, never re-joined into a program's own syntax.
 * @param env - environment supplying `ComSpec`; defaults to the process's.
 */
export function spawnArgv(program: string, args: readonly string[], env: Record<string, string | undefined> = process.env): string[] {
  if (!isWindows) return [program, ...args]
  if (isPowerShellFile(program)) return [POWERSHELL, '-NoProfile', '-NonInteractive', '-File', program, ...args]
  if (!isBatchFile(program)) return [program, ...args]
  const comspec = env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe'
  // `/d` skips AutoRun, `/s` makes the outer quote pair govern the parse, `/v:off` keeps `!` literal, `/c` runs the command.
  const line = [program, ...args].map(quoteForCmd).join(' ')
  return [comspec, '/d', '/s', '/v:off', '/c', `"${line}"`]
}

