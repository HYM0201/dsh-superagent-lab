import { execFile, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, agentVariables, credentialHelper, runAsWorker, verifyDirectory, withoutDirectory, workerBin, workerGitConfig, writeEnvironment }
  from '../src/infra/environment.ts'
import { CliError } from '../src/infra/commands.ts'
import { isWindows, samePath, spawnArgv } from '../src/infra/process.ts'
import { testDeployment, testGithub } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'
import { asciiTemp, collect, launcherName, pathEntry, printer, program, run, systemPath } from './fixtures/program.ts'
import { removeTree } from './fixtures/remove.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
/** The name a written shim carries on this platform; a POSIX shim is the bare command name. */
const shimFile = (name: string): string => launcherName(name)
/** Worker shell environment after DSH strips credential-shaped variables. */
const workerEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !SENSITIVE_ENV_PATTERN.test(entry[0])))
beforeEach(() => {
  // `cmd.exe` reads a batch file in the console code page, so a `.cmd` in a non-ASCII directory cannot carry its own
  // path. The deployment's state directory is documented as ASCII for that reason; these tests use one too.
  dir = mkdtempSync(join(asciiTemp(), 'environment-'))
  mkdirSync(join(dir, 'real'))
})
afterEach(() => { removeTree(dir) })

describe('worker shims', () => {
  it('forward to the real CLI and remove the shim directory from PATH, keeping the caller\'s other entries', async () => {
    const real = program(join(dir, 'real'), 'gh', `process.stdout.write(JSON.stringify({
  login: 'agent-bot',
  path: process.env.PATH,
  shimOnPath: (process.env.PATH ?? '').split(${JSON.stringify(isWindows ? ';' : ':')})
    .some(entry => entry.toLowerCase() === ${JSON.stringify(workerBin(dir))}.toLowerCase()),
}))`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: testGithub({ cli: real }), feishu: undefined }), [])
    const bin = workerBin(dir)
    const venv = join(dir, 'venv')
    // The shim is first on PATH and the real CLI follows it; the system directories stay so `cmd.exe` itself resolves.
    const path = pathEntry(bin, venv, join(dir, 'real'), ...systemPath())
    const { stdout } = await run(join(bin, shimFile('gh')), ['api', 'user'], { env: { PATH: path, PATHEXT: process.env.PATHEXT } })
    const printed = JSON.parse(stdout)
    expect(printed).toMatchObject({ login: 'agent-bot', shimOnPath: false })
    // The shim removed itself and left every other entry in order, the system directories included.
    expect(printed.path.split(isWindows ? ';' : ':').slice(0, 2)).toEqual([venv, join(dir, 'real')])
  })
  it('keep a wrapper that calls the CLI by name from reaching the shim again', async () => {
    const real = program(join(dir, 'real'), 'gh', `process.stdout.write(JSON.stringify({ login: 'agent-bot', path: process.env.PATH }))`)
    // A deployment's wrapper is a script of its own platform that sets its account and then invokes the real CLI by
    // name: POSIX `GH_CONFIG_DIR=... exec gh "$@"`, Windows `set GH_CONFIG_DIR=... & call gh %*`. Calling by name is
    // exactly the recursion the shim has to break, so this asserts the wrapper reaches the real CLI, not the shim.
    const wrapper = isWindows ? join(dir, 'gh-agent.cmd') : join(dir, 'gh-agent')
    writeFileSync(wrapper, isWindows
      ? `@echo off\r\nset "GH_CONFIG_DIR=${join(dir, 'agent-config')}"\r\ncall gh %*\r\nexit /b %ERRORLEVEL%\r\n`
      : `#!/bin/sh\nGH_CONFIG_DIR='${join(dir, 'agent-config')}'\nexport GH_CONFIG_DIR\nexec gh "$@"\n`)
    if (!isWindows) chmodSync(wrapper, 0o755)
    await writeEnvironment(testDeployment({ stateDir: dir, github: testGithub({ cli: wrapper }), feishu: undefined }), [])
    const bin = workerBin(dir)
    const path = pathEntry(bin, join(dir, 'real'), ...systemPath())
    const printed = JSON.parse(await collect(join(bin, shimFile('gh')), ['api', 'user'], { PATH: path, PATHEXT: process.env.PATHEXT }))
    expect(printed.login).toBe('agent-bot')
    // The wrapper found the real CLI because the shim had already taken itself off PATH.
    expect(printed.path.split(isWindows ? ';' : ':').some((entry: string) => samePath(entry, bin))).toBe(false)
  }, 60_000)
  it('make `lark-cli` fail without a Feishu bot and each blocked command fail with the agent\'s login', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['personal-gh'])
    const bin = workerBin(dir)
    // A batch file ends its `echo` with CRLF, so a message is compared without the trailing line break.
    const stderrOf = async (program: string, args: string[]): Promise<string> =>
      ((await run(program, args).catch((error: unknown) => error) as { stderr?: string }).stderr ?? '').trim()
    expect(await stderrOf(join(bin, shimFile('lark-cli')), ['im', '+chat-list']))
      .toBe('lark-cli is unavailable: this installation has no Feishu bot.')
    expect(await stderrOf(join(bin, shimFile('personal-gh')), []))
      .toBe('personal-gh is blocked in this installation; use gh, which acts as agent-bot.')
  })
  it('keep `gh`, `lark-cli` and `git` itself, when the blocked commands name the commands workers need', async () => {
    const gh = program(join(dir), 'gh-agent', `process.stdout.write(process.argv.slice(2).join(' '))`)
    const lark = program(join(dir), 'lark-bot', `process.stdout.write(process.argv.slice(2).join(' '))`)
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, github: testGithub({ cli: gh }), feishu: { ...base.feishu!, cli: lark } }), ['gh', 'git', 'lark-cli'])
    const bin = workerBin(dir)
    expect([(await run(join(bin, shimFile('gh')), ['api', 'user'])).stdout, (await run(join(bin, shimFile('lark-cli')), ['im'])).stdout])
      .toEqual(['api user', 'im'])
    // `git` carries the isolated configuration for a worker's shell, so it is shimmed whatever the blocked list says.
    expect(readdirSync(bin).sort()).toEqual([shimFile('gh'), shimFile('git'), shimFile('lark-cli')].sort())
    expect(readFileSync(join(bin, shimFile('git')), 'utf8')).not.toContain('is blocked')
  })
  it("gives the isolated git configuration to a worker's shell and to no other shell in the host", async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), [])
    const bin = workerBin(dir)
    // A host running a Ticket holds that worker's environment itself, so the operator baseline is spelled out here:
    // its own PATH without that directory, and a gitconfig of its own with no origin in it.
    const operator = join(dir, 'operator-gitconfig'); writeFileSync(operator, '')
    const host = (process.env.PATH ?? '').split(delimiter).filter(entry => !entry.includes('superagent')).join(delimiter)
    const path = pathEntry(bin, ...systemPath(), host)
    // An empty home directory, so no operator gitconfig can name an origin and confuse the comparison.
    const home = join(dir, 'home'); mkdirSync(home)
    const env = { PATH: path, PATHEXT: process.env.PATHEXT, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: operator, GIT_CONFIG_NOSYSTEM: '1' }
    // The deployment's gitconfig carries a mark no other file has, so the comparison does not depend on how git
    // spells a path in `--show-origin` output.
    writeFileSync(workerGitConfig(dir), `${readFileSync(workerGitConfig(dir), 'utf8')}[probe]\n\tseen = yes\n`)
    const origins = async (sessionId: string): Promise<string> =>
      collect(join(bin, shimFile('git')), ['config', '--list', '--show-origin'], { ...env, DSH_SESSION_ID: sessionId })
    // A worker's shell reads the deployment's gitconfig, which demands an explicit identity.
    expect(await origins('worker-t1')).toContain('probe.seen=yes')
    // The operator's own Session reads their own configuration: the host's environment holds none of this, and the
    // shim applies it only where the Session says it is a worker's.
    expect(await origins('session-t1')).not.toContain('probe.seen=yes')
  })
  it('treat a blocked name that differs only in case as the command workers need', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['GH', 'git'])
    // `GH` is the reserved `gh` on Windows, where command names compare case-insensitively; POSIX keeps them distinct.
    const bin = workerBin(dir)
    if (isWindows) expect(readdirSync(bin).sort()).toEqual(['gh.cmd', 'git.cmd', 'lark-cli.cmd'])
    else expect(readdirSync(bin).sort()).toEqual(['GH', 'gh', 'git', 'lark-cli'])
  })
  it('replace only what dsh-superagent wrote and refuse anything else in its places', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'])
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    const bin = workerBin(dir)
    expect(readdirSync(bin).sort()).toEqual([launcherName('gh'), launcherName('git'), launcherName('lark-cli')].sort())
    // A file that merely contains the marker on a later line, and a foreign gitconfig, are both rejected.
    const notes = join(bin, 'notes')
    writeFileSync(notes, `notes\nmore\n${readFileSync(join(bin, launcherName('gh')), 'utf8').split(/\r?\n/)[1]}\n`)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${notes} was not written by dsh-superagent`)
    rmSync(notes)
    // A symbolic link to a shim is not a regular file, so it is refused too; a junction stands in where NTFS needs one.
    const link = join(bin, 'link')
    if (isWindows) symlinkSync(bin, link, 'junction')
    else symlinkSync(join(bin, launcherName('gh')), link)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow('link was not written by dsh-superagent')
    removeTree(link)
    writeFileSync(workerGitConfig(dir), '[user]\n\tname = someone\n')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${workerGitConfig(dir)} was not written by dsh-superagent`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toBe('[user]\n\tname = someone\n')
  })
  it('replaces the files it wrote under the project\'s earlier names', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli', 'older-cli'])
    const legacy = (file: string, name: string) => writeFileSync(file, readFileSync(file, 'utf8').replace('Written by dsh-superagent', `Written by ${name}`))
    legacy(join(workerBin(dir), shimFile('old-cli')), 'dsh-tag')
    legacy(join(workerBin(dir), shimFile('older-cli')), 'dsh-freelancer')
    legacy(workerGitConfig(dir), 'dsh-go')
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual([launcherName('gh'), launcherName('git'), launcherName('lark-cli')].sort())
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('Written by dsh-superagent')
  })
})

describe('agent git configuration', () => {
  it('ignores the operator\'s global and system git configuration, also after DSH drops credential-shaped variables', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    // Operator configuration that rewrites HTTPS to SSH, enables commit signing, and sets a credential helper.
    const operator = join(home, '.gitconfig')
    writeFileSync(operator, '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    const deployment = testDeployment({ stateDir: dir, github: testGithub({ cli: '/opt/agent tools/gh' }) })
    await writeEnvironment(deployment, [])
    // Operator identity variables and git's fallback from the OS username must not apply to worker commits.
    const env = workerEnv({ PATH: process.env.PATH, HOME: home, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12', GIT_AUTHOR_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.com', ...agentVariables(dir) })
    // `HOME` is not where Windows reads a global gitconfig, so the isolated file is what the worker's git sees either way.
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await exec('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir, env })
    expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://github.com/acme/widgets.git')
    // `-z` is what `verifyEnvironment` reads, and it quotes nothing; a plain `--show-origin` would C-escape a non-ASCII
    // path under `core.quotePath`, which is a display difference rather than a different configuration.
    expect(await git('config', '-z', '--show-origin', '--get-all', 'credential.https://github.com.helper')).toBe(
      `file:${workerGitConfig(dir)}\0${credentialHelper('/opt/agent tools/gh')}\0`)
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    await expect(git('config', 'commit.gpgsign')).rejects.toThrow()
    await expect(git('config', 'core.abbrev')).rejects.toThrow()
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME')
    expect(env).not.toHaveProperty('GIT_COMMITTER_EMAIL')
    await expect(git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'without identity')).rejects.toMatchObject({ stderr: expect.stringContaining('no email was given') })
    await git('-C', 'repo', '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '--allow-empty', '-q', '-m', 'with identity')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <alice@example.com> / Alice <alice@example.com>')
  })
})

it('fails instead of asking the operator\'s askpass helpers when the agent\'s credential helper has no answer', async () => {
  const log = join(dir, 'asked')
  const askpass = program(join(dir), 'askpass', `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'asked\\n'); process.stdout.write('operator-secret')`)
  const agent = program(join(dir, 'real'), 'gh', 'process.exit(0)')
  const deployment = testDeployment({ stateDir: dir, github: testGithub({ cli: agent }) })
  await writeEnvironment(deployment, [])
  const env = workerEnv({ PATH: process.env.PATH, HOME: dir, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, ...agentVariables(dir) })
  await exec('git', ['init', '-q', 'repo'], { cwd: dir, env })
  await exec('git', ['-C', 'repo', 'config', 'core.askPass', askpass], { cwd: dir, env })
  const fill = exec('git', ['-C', 'repo', 'credential', 'fill'], { cwd: dir, env, timeout: 10_000 })
  fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
  await expect(fill).rejects.toMatchObject({ stderr: expect.stringContaining('terminal prompts disabled') })
  expect(() => readFileSync(log, 'utf8')).toThrow()
})

it('removes every spelling of a directory from PATH and keeps the other entries', () => {
  mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  // A junction is the directory link NTFS offers without a symbolic-link privilege; POSIX takes a plain symlink.
  symlinkSync(join(dir, 'state'), join(dir, 'link'), isWindows ? 'junction' : undefined as unknown as undefined)
  const bin = join(dir, 'state', 'worker-bin')
  const others = [join(dir, 'tools'), 'node_modules/.bin']
  expect(withoutDirectory(pathEntry(`${bin}${isWindows ? '\\' : '/'}`, join(dir, 'link', 'worker-bin'), ...others), bin)).toBe(pathEntry(...others))
})

/** Minimal SubprocessRuntime backed by child_process.spawn with an isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    // The application spawns a resolved program through the platform's argv adaptation, so the stub does the same: a
    // `.cmd` launcher cannot be started by `CreateProcess` directly, and a fixture that tried would only fail here.
    const adapted = spawnArgv(argv[0]!, argv.slice(1))
    const child = spawn(adapted[0]!, adapted.slice(1),
      { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }), windowsVerbatimArguments: isWindows })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', (chunk: unknown) => { output.stdout += String(chunk) })
    child.stderr.on('data', (chunk: unknown) => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', (code: number | null) => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime

describe('ticket directory check', () => {
  const signal = new AbortController().signal
  const env = () => gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env: env() })
  const check = (directory: string) => verifyDirectory(join(dir, directory), subprocess(join(dir, 'global')), signal)
  beforeEach(() => { writeFileSync(join(dir, 'global'), '[credential]\n\thelper = global-helper\n') })
  it('passes a directory whose repository adds no credentials, and one outside any repository', async () => {
    await git('init', '-q', 'repo')
    await expect(check('repo')).resolves.toBeUndefined()
    // When no config key matches at all, git config --get-regexp exits with status 1.
    writeFileSync(join(dir, 'global'), '')
    await expect(check('real')).resolves.toBeUndefined()
  })
  it('names the credential settings of the repository\'s own configuration', async () => {
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
    await expect(check('repo')).rejects.toThrow('sets http.https://github.com/.extraheader')
  })
  it('fails when git cannot read the repository\'s configuration, instead of passing it', async () => {
    await git('init', '-q', 'repo')
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core\n')
    await expect(check('repo')).rejects.toThrow(/bad config/)
  })
  it('reports a failed command\'s exit status', async () => {
    // The runner is a Node program on both platforms, so the exit status is the one written here.
    const failing = program(join(dir, 'bin'), 'failing', `process.stderr.write('nope\\n'); process.exit(3)`)
    const error = await runAsWorker(subprocess(join(dir, 'global')), [failing], dir, signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'nope', exitCode: 3 })
  })
})

describe('the repository the host\'s environment names', () => {
  it('is left alone by the tests\' git and named in no worker\'s environment, as when they run inside `git rebase --exec`', async () => {
    // A scratch repository stands for the one under test, which `git rebase --exec` names in GIT_DIR and GIT_WORK_TREE.
    await exec('git', ['init', '-q', 'scratch'], { cwd: dir, env: gitEnv() })
    const config = () => readFileSync(join(dir, 'scratch', '.git', 'config'), 'utf8')
    const before = config()
    vi.stubEnv('GIT_DIR', join(dir, 'scratch', '.git')); vi.stubEnv('GIT_WORK_TREE', join(dir, 'scratch'))
    // The operator's limit on git's search for a repository names none, and stays.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir)
    try {
      // What the tests do: a repository of their own, checked as a ticket directory.
      await exec('git', ['init', '-q', 'repo'], { cwd: dir, env: gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' }) })
      writeFileSync(join(dir, 'global'), '')
      await expect(verifyDirectory(join(dir, 'repo'), subprocess(join(dir, 'global')), new AbortController().signal)).resolves.toBeUndefined()
      expect(readdirSync(join(dir, 'repo'))).toContain('.git')
      expect(config()).toBe(before)
      // The worker environment, which workers' shells and the host's own commands get, names no repository.
      const env = workerEnv({ ...process.env, ...agentVariables(dir) })
      for (const name of GIT_LOCATION) expect(env, name).not.toHaveProperty(name)
      expect(env.GIT_CEILING_DIRECTORIES).toBe(dir)
    } finally { vi.unstubAllEnvs() }
  })
})


