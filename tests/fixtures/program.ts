/**
 * Cross-platform test programs.
 *
 * A spec that needs an executable used to write a `#!/bin/sh` file, which Windows cannot run: `CreateProcess` starts
 * only PE images. This fixture writes the body once as a Node script and adds the launcher each platform resolves:
 * `#!/bin/sh` on POSIX, `<name>.cmd` on Windows. Tests then assert the same behaviour on both.
 */
import { accessSync, chmodSync, constants, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { isWindows, resolveProgram, spawnArgv } from '../../src/infra/process.ts'

const exec = promisify(execFile)

/** The file name a bare command becomes on this platform. */
export const launcherName = (name: string): string => isWindows ? `${name}.cmd` : name

/**
 * Writes a Node program and the launcher that runs it, returning the launcher's path.
 * @param directory - directory to write into; created when missing.
 * @param name - the command name the launcher answers to.
 * @param source - Node source of the program; `process.argv` holds the caller's arguments.
 */
export function program(directory: string, name: string, source: string): string {
  mkdirSync(directory, { recursive: true })
  const script = join(directory, `${name}.cjs`)
  writeFileSync(script, `${source}\n`)
  const launcher = join(directory, launcherName(name))
  writeFileSync(launcher, isWindows
    // `%~dp0` is the batch file's own directory; the script is named in full because `gh` and `gh.cjs` differ.
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec ${quoteShell(process.execPath)} ${quoteShell(script)} "$@"\n`)
  if (!isWindows) chmodSync(launcher, 0o755)
  return launcher
}

/**
 * Writes a program that prints `value` and exits with `code`, for tests that only need an answer.
 * @param exitCode - status the program exits with.
 */
export function printer(directory: string, name: string, value: string, exitCode = 0): string {
  return program(directory, name, `process.stdout.write(${JSON.stringify(value)}); process.exit(${exitCode})`)
}

/** Quotes a path for a POSIX shell. */
function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Runs a command the way this application does: the name is resolved on `PATH` with `PATHEXT`, and the program is
 * started through the platform's argv adaptation, so a `.cmd` launcher works on Windows and a `.sh`-style file on POSIX.
 * @param program - command name or absolute path, as a deployment would configure it.
 * @param args - arguments passed as data.
 * @param options - `cwd`, `env`, `timeout`, and whether a non-zero exit rejects.
 */
export async function run(program: string, args: readonly string[] = [], options: {
  cwd?: string
  env?: Record<string, string | undefined>
  timeout?: number
} = {}): Promise<{ stdout: string; stderr: string }> {
  const env = { ...process.env, ...options.env } as Record<string, string>
  // Resolve against the caller's PATH so a test can place a launcher ahead of everything else.
  const resolved = resolveProgram(program, { path: env['PATH'] ?? process.env['PATH'] ?? '', env })
  const argv = spawnArgv(resolved, args, env)
  return exec(argv[0]!, argv.slice(1), {
    cwd: options.cwd ?? dirname(resolved),
    env,
    timeout: options.timeout ?? 10_000,
    // The adaptation already produced one command line for `cmd /s /c`; Node must not quote it again.
    windowsVerbatimArguments: isWindows,
  })
}

/** Reads `PATH` as the platform separates it, for assertions on what a child still sees. */
export const pathEntry = (...entries: string[]): string =>
  entries.join(isWindows ? ';' : ':')

/**
 * Runs a program and resolves with its stdout, reading the pipes directly instead of using `execFile`.
 *
 * `execFile` terminates a child on a timeout and reports an empty result, which hides why a wrapper chain stopped; a
 * `spawn` whose streams are collected reports the real exit code and any diagnostics.
 * @param program - command name or absolute path, as a deployment would configure it.
 */
export function collect(program: string, args: readonly string[] = [], env: Record<string, string | undefined> = {}): Promise<string> {
  const merged = { ...process.env, ...env } as Record<string, string>
  // `cmd.exe` resolves `PATH` names through `PATHEXT`; a child that lost it could not find a `.cmd` wrapper by name.
  if (isWindows && !merged['PATHEXT']) merged['PATHEXT'] = '.COM;.EXE;.BAT;.CMD'
  const resolved = isAbsolute(program) ? program : resolveProgram(program, { path: merged['PATH'] ?? '', env: merged })
  const argv = spawnArgv(resolved, args, merged)
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { env: merged, windowsVerbatimArguments: isWindows, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: unknown) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk: unknown) => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('close', (code: number | null) => {
      if (code === 0) resolve(stdout)
      else reject(Object.assign(new Error(`exited with ${code}: ${stderr.trim()}`), { code, stdout, stderr }))
    })
  })
}

/**
 * A temporary directory whose path is ASCII.
 *
 * `cmd.exe` reads a batch file in the console code page rather than as UTF-8, so a `.cmd` written into a directory
 * with other characters contains `?` where its own path should be. The deployment documents an ASCII state directory
 * for the same reason, and a test that needs a `.cmd` uses this.
 */
export function asciiTemp(): string {
  if (!isWindows) return tmpdir()
  // `C:\Users\<name>\AppData\Local\Temp` is not ASCII when the account name is not.
  const base = process.env['TEMP'] ?? process.env['TMP'] ?? tmpdir()
  if (/^[\x20-\x7E]+$/.test(base)) return base
  const fallback = 'C:\\Windows\\Temp'
  try {
    accessSync(fallback, constants.W_OK)
    return fallback
  } catch {
    // A last resort at the drive root, which is ASCII whenever the drive letter is.
    return 'C:\\dsh-test-temp'
  }
}

/** A directory that exists but holds no program, standing in for `/usr/bin`. */
export function emptyDirectory(directory: string): string {
  mkdirSync(directory, { recursive: true })
  return directory
}

/**
 * The system directories a test keeps behind its own entries.
 *
 * A POSIX shell lives at `/bin/sh`, so replacing `PATH` outright is harmless there. On Windows `cmd.exe` has to resolve
 * its own helper programs through `PATH`, so a test that replaced it wholesale would fail before reaching the shim.
 */
export function systemPath(): string[] {
  if (!isWindows) return ['/usr/bin', '/bin']
  const root = process.env['SystemRoot'] ?? 'C:\\Windows'
  return [join(root, 'system32'), root]
}

