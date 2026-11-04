/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'
import { isWindows, joinPath, mergeEnv, resolveProgram, spawnArgv } from './process.ts'
import { batchName, forwardingBody, refusalFor, WORKER_SESSION_PREFIX } from './windows-shim.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => `!${shellQuote(cli)} auth git-credential`

/** POSIX counterpart of the Windows worker guard: exports `workerEnv` only for a shell whose Session is a worker's. */
const workerCase = (workerEnv: Record<string, string>): string => [
  `case "\${DSH_SESSION_ID:-}" in`,
  `  ${WORKER_SESSION_PREFIX}*)`,
  ...Object.entries(workerEnv).map(([name, value]) => `    export ${name}=${shellQuote(value)}`),
  '    ;;',
  'esac',
].join('\n')

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return real(a) === real(b)
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; prompts specify commit identity and operator env vars would override what a worker sets.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/**
 * True when a regular file starts with the dsh-superagent marker in one of the positions this project writes it:
 * POSIX puts a shebang first and the marker on the second line, Windows puts the marker in a batch comment on the
 * first. A symbolic link, directory, or other non-regular file never counts as written by dsh-superagent.
 */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const head = (await readFile(file, 'utf8')).split(/\r?\n/, 2)
  return [MARKER, ...LEGACY_MARKERS].some(marker => head.includes(marker) || head.includes(BATCH_MARKER_PREFIXED(marker)))
}
/** The marker as a batch comment, which is how a Windows shim carries the same text. */
const BATCH_MARKER_PREFIXED = (marker: string): string => `@rem ${marker.slice(2)}`
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  // Windows ignores a POSIX mode; writing it anyway keeps the call sites identical on both platforms.
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}

/**
 * The host's PATH without any `worker-bin` directory. A second deployment's shims can sit earlier on the host's PATH,
 * and a shim that forwards to another shim would hand every shell that deployment's configuration, so the program to
 * forward to is resolved here without them.
 */
const withoutWorkerBins = (path: string): string => {
  const separator = isWindows ? ';' : ':'
  return path.split(separator).filter(entry => !/(^|[\\/])worker-bin([\\/]|$)/i.test(entry)).join(separator)
}

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before running the real program, so a wrapper that resolves `gh` or
 * `lark-cli` by name reaches the real binary instead of the shim that called it.
 *
 * POSIX writes an extensionless `#!/bin/sh` file with mode 0o755. Windows writes `<name>.cmd`, because `CreateProcess`
 * runs only PE images and `PATH` lookup there is driven by `PATHEXT`; see `windows-shim.ts` for the bodies.
 */
export async function writeEnvironment(deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'feishu'>, blockedCommands: readonly string[]): Promise<void> {
  const { stateDir, repository, github, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const shim = async (name: string, body: string): Promise<void> => {
    const file = isWindows ? batchName(name) : name
    const temporary = join(dir, `.${file}.${process.pid}.tmp`)
    // A batch file carries the marker as `@rem`, which is a legal comment; POSIX puts it under the shebang.
    await writeFile(temporary, isWindows ? `@rem ${MARKER.slice(2)}\r\n${body}\r\n` : `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, file))
    kept.add(file)
  }
  const withoutShims = [
    `self=${shellQuote(dir)}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do [ "$entry" = "$self" ] || rest="${rest:+$rest:}$entry"; done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const run = (program: string): string => isWindows
    ? forwardingBody(program, dir)
    : `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  /** A shim that only refuses, with the message a worker sees and its exit status. */
  const refuse = (message: string): string => isWindows ? refusalFor(message) : `echo ${shellQuote(message)} >&2\nexit 1`
  // Without a GitHub connection the shim still exists and says so: a worker that runs gh learns the deployment has
  // none, instead of reaching whatever gh the operator's own PATH happens to hold.
  // `git` is not redirected to another program the way gh and lark-cli are; its shim exists only to give the isolated
  // configuration to a worker's shell. A shell that is not a worker's runs the operator's own git with their own
  // configuration, which is why the host's environment no longer names it. The real program is resolved here, before
  // this shim can be reached by name, and a machine without git keeps the earlier behavior of no shim at all.
  const worker = workerShellVariables(stateDir)
  // A batch file is read in the console code page, so a path outside ASCII cannot be written into one: the shim names
  // the file beside its own directory instead, and the bytes come from the environment rather than from the file.
  const inShim = isWindows ? { ...worker, GIT_CONFIG_GLOBAL: '!DSH_SHIM_SELF!\\..\\worker-gitconfig' } : worker
  try {
    const real = resolveProgram('git', { exclude: dir, path: withoutWorkerBins(process.env.PATH ?? process.env.Path ?? '') })
    await shim('git', isWindows ? forwardingBody(real, dir, inShim) : `${withoutShims}\n${workerCase(worker)}\nexec ${shellQuote(real)} "$@"`)
  } catch { /* No git on this machine: setup reports that through its own check, and a shim would only hide it. */ }
  await shim('gh', github ? run(github.cli) : refuse('gh is unavailable: this installation has no GitHub connection.'))
  await shim('lark-cli', feishu ? run(feishu.cli) : refuse('lark-cli is unavailable: this installation has no Feishu bot.'))
  // A Windows comparison of command names is case-insensitive, so `GH` cannot slip a reserved name past the check.
  const reserved = new Set(WORKER_COMMANDS.map(name => isWindows ? name.toLowerCase() : name))
  for (const name of new Set(blockedCommands.filter(name => !reserved.has(isWindows ? name.toLowerCase() : name)))) {
    await shim(name, refuse(`${name} is blocked in this installation; use gh, which acts as ${github?.login ?? 'the agent account'}.`))
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  await own(workerGitConfig(stateDir), [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    // A GitHub credential helper and its URL rewrite exist only with a connection; a deployment over another Source
    // commits nothing to GitHub, and a rewrite would still send its git there.
    ...github ? ['[credential "https://github.com"]', `\thelper = ${gitQuote(credentialHelper(github.cli))}`,
      '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/'] : [],
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
}

/**
 * The part of `agentVariables` a worker's own shell needs, which no shim can carry for it: the isolated git
 * configuration, the disabled prompts, and an empty askpass.
 *
 * The host's environment cannot hold these. Every Session in one host inherits one `process.env`, so a
 * `GIT_CONFIG_GLOBAL` set for workers also reaches the operator, whose commits then fail against a gitconfig that
 * demands an identity. The `git` shim applies these instead, and only to a shell whose `DSH_SESSION_ID` names a
 * worker Session.
 */
export function workerShellVariables(stateDir: string): Record<string, string> {
  return { GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1', GIT_ASKPASS: '', GIT_TERMINAL_PROMPT: '0' }
}

/** The variables that are safe to share with every shell in the host: they clear what a worker must not inherit, and change nothing a person runs. */
export function hostVariables(stateDir: string): Record<string, string | undefined> {
  const shared: Record<string, string | undefined> = { ...agentVariables(stateDir) }
  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT']) delete shared[name]
  return shared
}

/**
 * Applies the shared variables and prepends worker shims to `process.env.PATH`, returning a restore callback.
 *
 * `PATH` has to be shared: the model shell tools spawn their children from one process environment and offer no
 * per-session channel for it (their managed `DSH_*` registry accepts no other name). The isolated git configuration is
 * applied by the `git` shim instead, which is what keeps the operator's own git intact.
 */
export function applyShimPath(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const shimmed = joinPath([workerBin(stateDir), path])
  // Windows carries `PATH` and `Path` as one key; dropping both leaves a child with exactly the entry we set.
  const values = mergeEnv({ PATH: undefined, ...isWindows ? { Path: undefined } : {} } as Record<string, string | undefined>, { ...variables, PATH: shimmed })
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, env?: Record<string, string>): Promise<string> {
  const handle = subprocess.spawn({ argv, cwd, graceMs: 2000, signal, ...env ? { env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const { exitCode } = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (exitCode === 0) return read(handle.collected.stdout)
  const ended = exitCode === null ? 'was stopped before it finished' : `exited with ${exitCode}`
  throw new CliError(read(handle.collected.stderr).trim() || `${argv.join(' ')} ${ended}`, undefined, exitCode ?? undefined)
}

/**
 * Verifies that worker git invocations resolve the deployment's GitHub credential helper.
 *
 * Without a GitHub connection there is no helper to verify, so this checks only that the isolated file is the one git
 * reads, which still matters: an operator's own credential helper must not apply to a worker's commits.
 */
export async function verifyEnvironment(deployment: Pick<Deployment, 'github' | 'stateDir'>, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const { github, stateDir } = deployment
  // `-z` separates fields with NUL and never quotes paths.
  // The worker environment is passed explicitly: setup no longer puts it in the host's own `process.env`, and this
  // check asks what a worker's git would read, not what the host's git reads.
  const env = { ...workerShellVariables(stateDir), PATH: joinPath([workerBin(stateDir), process.env.PATH ?? '']) }
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', 'credential.https://github.com.helper'], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), env).catch(() => '')).split('\0')
  const expected = github ? [`file:${workerGitConfig(stateDir)}`, credentialHelper(github.cli), ''] : ['']
  if (helpers.join('\0') !== expected.join('\0')) throw new SetupError('gitTooOld')
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const keys = ['git', 'config', '-z', '--show-scope', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  const scoped = output.split('\0')
  const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.join(', ')}, which the agent's git would also read; remove them.`)
}
