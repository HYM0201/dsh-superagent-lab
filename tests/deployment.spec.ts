import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, executable, machineOf, resolveDeployment, resolveFeishuBot, type Machine, type Probe } from '../src/deployment.ts'
import { isWindows } from '../src/infra/process.ts'
import { gitEnv } from './fixtures/git.ts'
import { asciiTemp, collect, launcherName, pathEntry, printer, program, systemPath } from './fixtures/program.ts'
import { removeTree } from './fixtures/remove.ts'

/** The file name a written launcher carries on this platform. */
const launcher = launcherName

let dir: string
let path: string
/**
 * A fake CLI that answers each argument list with the text `map` gives it.
 *
 * An argument list the map does not name exits 1, writing `unmatched` on stderr, which is what a signed-in CLI does
 * when the API answers an error; printing it on stdout would look like a successful answer with no payload.
 * @param directory - directory to write into.
 * @param name - the command name the launcher answers to.
 */
const answers = (directory: string, name: string, map: Record<string, string>, unmatched = ''): string =>
  program(directory, name,
    `const args = process.argv.slice(2).join(' ')
const map = ${JSON.stringify(map)}
if (map[args] === undefined) { process.stderr.write(${JSON.stringify(unmatched)}); process.exit(1) }
process.stdout.write(map[args])`)
/** Fake gh CLI signed in as `login` with configurable push access to acme/widgets, also under its former name. */
const gh = (directory: string, name: string, login: string, push = true): string => answers(directory, name, {
  'api user': `{"login":"${login}","id":7}`,
  // GitHub answers a renamed repository's current full_name whichever name the caller used.
  'api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}': `{"name":"acme/widgets","push":${push}}`,
  'api repos/acme/gadgets --jq {name: .full_name, push: .permissions.push}': `{"name":"acme/widgets","push":${push}}`,
})
/** Fake lark-cli that prints canned auth, strict-mode, and bot info responses. */
const lark = (status: object, mode = 'bot', bot: object = { bot: { open_id: 'ou_bot', app_name: 'Widgets Bot' }, code: 0 }): Record<string, string> => ({
  'auth status': JSON.stringify(status),
  'config strict-mode': `strict-mode: ${mode} (source: profile)`,
  'api GET /open-apis/bot/v3/info --as bot --format ndjson': JSON.stringify(bot),
})
const minimal = (overrides: Record<string, unknown> = {}) => ({ stateDir: join(dir, 'state'), ...overrides })
const machine = (overrides: Partial<Machine> = {}): Machine => ({ ...machineOf(Config(minimal())), ...overrides })
/** Runs commands like worker shells do, but locally: the stand-ins first on PATH, then the system's own. */
const probe: Probe = async argv => (await collect(argv[0]!, argv.slice(1), { PATH: path, PATHEXT: process.env.PATHEXT })).trim()
const setupError = (place: string, code: string, values: Record<string, unknown> = {}) => expect.objectContaining({ place, code, values: expect.objectContaining(values) })

beforeEach(async () => {
  // A `.cmd` cannot carry a non-ASCII path, so this directory is ASCII; the deployment documents the same for stateDir.
  dir = mkdtempSync(join(asciiTemp(), 'deployment-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true }); mkdirSync(join(dir, 'widgets', 'src'), { recursive: true })
  // The shim directory comes first, in two spellings, so setup has to skip it rather than resolve a stale shim.
  path = pathEntry(join(dir, 'state-link', 'worker-bin'), `${join(dir, 'state', 'worker-bin')}${isWindows ? '\\' : '/'}`, join(dir, 'bin'), ...systemPath())
  gh(join(dir, 'bin'), 'gh', 'Agent-Bot')
  answers(join(dir, 'bin'), 'lark-cli', lark({ appId: 'cli_bot', brand: 'lark', identities: { bot: { status: 'ready' } } }))
  // A stale worker shim with the same binary name must be skipped regardless of PATH normalization or links.
  program(join(dir, 'state', 'worker-bin'), 'gh', 'process.exit(1)')
  symlinkSync(join(dir, 'state'), join(dir, 'state-link'), isWindows ? 'junction' : undefined as unknown as undefined)
  await collect('git', ['init', '-q', join(dir, 'widgets')], gitEnv())
})
afterEach(() => { removeTree(dir) })

// Setup spawns CLI subprocesses that can take several seconds when tests run in parallel.
vi.setConfig({ testTimeout: 30_000 })

describe('configuration schema', () => {
  it('requires only the state directory and reads the editable fields through references', () => {
    expect(() => Config({})).toThrow('stateDir')
    const read = machineOf(Config({ stateDir: join(dir, 'state') }))
    // Limits are volatile references that the loader updates in place and callers read when used.
    expect({ ...read, promptMaxChars: read.promptMaxChars.get(), admissionContextMaxPages: read.admissionContextMaxPages.get(),
      admissionContextTimeoutMs: read.admissionContextTimeoutMs.get() })
      .toEqual({ stateDir: join(dir, 'state'), promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 })
    // A path that resolves against the current directory is refused on both platforms.
    for (const relative of ['relative/dir', '~/dir', '.', '..']) expect(() => Config(minimal({ stateDir: relative }))).toThrow()
  })
  it('accepts the absolute paths this platform writes, and refuses one that only names the current drive', () => {
    expect(() => Config(minimal({ stateDir: join(dir, 'state') }))).not.toThrow()
    if (!isWindows) return
    // A drive-rooted path and a UNC path both name one fixed location.
    expect(() => Config(minimal({ stateDir: 'E:\\dsh\\state\\superagent' }))).not.toThrow()
    expect(() => Config(minimal({ stateDir: 'E:/dsh/state/superagent' }))).not.toThrow()
    expect(() => Config(minimal({ stateDir: '\\\\server\\share\\state' }))).not.toThrow()
    // `E:state` and `\state` resolve against the current directory or drive, so they are not absolute here.
    for (const partial of ['E:state', '\\state']) expect(() => Config(minimal({ stateDir: partial }))).toThrow()
  })
  it('names keys the configuration does not define, and where the values of older keys live now', () => {
    const raw = minimal({ repository: 'acme/widgets', repositoryPath: '/srv/widgets', blockedCommands: [], author: { name: 'Alice' }, extra: 1 })
    expect(() => machineOf(Config(raw))).toThrow('keys it does not use: repository (now on the GitHub Source), repositoryPath (now in the prepare command of the Execution settings), blockedCommands (now in the Execution settings), author (now prompt text), extra;')
  })
})

describe('setup', () => {
  it('reads the repository from the GitHub Source and the accounts from their CLIs, skipping the worker shims', async () => {
    const deployment = await resolveDeployment(machine(), { repository: 'acme/widgets', cli: 'gh' }, probe, path)
    expect(deployment).toMatchObject({ repository: 'acme/widgets', github: { cli: join(dir, 'bin', launcher('gh')), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' } })
    expect(deployment.github).toEqual({ cli: join(dir, 'bin', launcher('gh')), login: 'Agent-Bot', noreply: '7+Agent-Bot@users.noreply.github.com' })
    expect(deployment).not.toHaveProperty('feishu')
    // A renamed repository is still resolved by its old name; notifications carry GitHub's current full_name.
    expect((await resolveDeployment(machine(), { repository: 'acme/gadgets', cli: 'gh' }, probe, path)).repository).toBe('acme/widgets')
  })
  it('names what setup needs and where it is set', async () => {
    const needs = (place: string, code: string, values: Record<string, unknown>, github: unknown) =>
      expect(resolveDeployment(machine(), github, probe, path)).rejects.toEqual(setupError(place, code, values))
    const repository = 'acme/widgets'
    await needs('github', 'repositoryUnset', {}, { cli: 'gh' })
    await needs('github', 'agentCliUnset', {}, { repository })
    await needs('github', 'agentCliMissing', { output: expect.stringContaining('is not an executable file') }, { repository, cli: join(dir, 'missing') })
    await needs('github', 'agentCliMissing', { output: expect.stringContaining('must be a command name or an absolute path') }, { repository, cli: 'bin/gh' })
    await needs('github', 'agentCliSignedOut', {}, { repository, cli: program(join(dir, 'bin'), 'gh-broken', 'process.exit(1)') })
    await needs('github', 'repositoryReadOnly', { account: 'Agent-Bot', repository: 'acme/widgets' }, { repository, cli: gh(join(dir, 'bin'), 'gh-reader', 'Agent-Bot', false) })
    // Signed in, but the account cannot read the repository, or the CLI names no account.
    const unreadable = answers(join(dir, 'bin'), 'gh-outsider', { 'api user': '{"login":"Agent-Bot","id":7}' }, 'HTTP 404')
    const output = expect.stringContaining('HTTP 404') as unknown
    await needs('github', 'repositoryUnreadable', { account: 'Agent-Bot', repository: 'acme/widgets', output }, { repository, cli: unreadable })
    await needs('github', 'agentCliNoAccount', {}, { repository, cli: printer(join(dir, 'bin'), 'gh-anonymous', '{}') })
    expect(() => executable('nothing-here', join(dir, 'bin'))).toThrow('nothing-here is not an executable file on PATH')
  })
  it('reads the Feishu bot from a bot-only lark-cli, or finds none when the Feishu Source names no CLI', async () => {
    expect(await resolveFeishuBot(machine(), {}, probe, path)).toBeUndefined()
    expect(await resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path))
      .toEqual({ cli: join(dir, 'bin', launcher('lark-cli')), appId: 'cli_bot', brand: 'lark', botId: 'ou_bot', name: 'Widgets Bot' })
    const refuses = async (code: string, values: Record<string, unknown> = {}) =>
      expect(resolveFeishuBot(machine(), { cli: 'lark-cli' }, probe, path)).rejects.toEqual(setupError('feishu', code, values))
    answers(join(dir, 'bin'), 'lark-cli', lark({ identities: { bot: { status: 'ready' } } }))
    await refuses('feishuNoApp')
    answers(join(dir, 'bin'), 'lark-cli', lark({ appId: 'cli_bot', identities: { bot: { status: 'missing' } } }))
    await refuses('feishuBotNotReady', { app: 'cli_bot', status: 'missing' })
    answers(join(dir, 'bin'), 'lark-cli', lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'off'))
    await refuses('feishuUserIdentity', { mode: 'off' })
    answers(join(dir, 'bin'), 'lark-cli', lark({ appId: 'cli_bot', identities: { bot: { status: 'ready' } } }, 'bot', { code: 0, data: {} }))
    await refuses('feishuNoBot')
    answers(join(dir, 'bin'), 'lark-cli', {})
    await refuses('feishuCliFailed', { output: expect.stringContaining('exited with 1') })
  })
})




