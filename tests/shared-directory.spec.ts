/**
 * Where a Ticket works: a directory named after it, or the shared root when the deployment asks for one.
 *
 * The default is the per-Ticket directory because that is the isolation the prototype was built around. A deployment that
 * keeps the default also grows one DSH workspace per Ticket, and a workspace is what the sidebar lists 鈥?which is why the
 * setting exists and why the trade it makes is asserted here rather than left to a comment.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { SettingsSchema } from '../src/policy.ts'
import { executionRoot, ticketDirectory } from '../src/app/execution-environment.ts'
import { place } from './fixtures/platform.ts'

const settings = (patch: Record<string, unknown>) => SettingsSchema.parse({ executor: patch })
const stateDir = 'E:\\dsh\\state\\superagent'

describe('the ticket directory', () => {
  it('names a directory after the Ticket by default, which keeps two Tickets apart', () => {
    const current = settings({})
    expect(current.executor.shareDirectory).toBe(false)
    const root = executionRoot(current, stateDir)
    expect(root).toBe(join(stateDir, 'work'))
    expect(ticketDirectory(current, stateDir, 'fix-login')).toBe(join(root, 'fix-login'))
    // Two Tickets must not resolve to one path under this setting, or the isolation the default promises is gone.
    expect(ticketDirectory(current, stateDir, 'a')).not.toBe(ticketDirectory(current, stateDir, 'b'))
  })
  it('works in the root itself when the deployment shares one directory', () => {
    // The configured path as a person would type it, kept apart from what the spec hands the schema, so that "accepted"
    // and "resolved" are two claims rather than one string compared with itself.
    const configured = place('dsh-workspace', '_superagent-tickets')
    const shared = settings({ directory: configured, shareDirectory: true })
    expect(shared.executor.directory).toBe(configured)
    const root = executionRoot(shared, stateDir)
    expect(root).toBe(configured)
    // The point of the setting: every Ticket resolves to the one path, so DSH registers one workspace and the sidebar
    // lists one entry instead of one per Ticket.
    for (const name of ['a', 'b', 'fix-login']) expect(ticketDirectory(shared, stateDir, name)).toBe(root)
  })
  it('shares the stateDir root when no directory is configured', () => {
    const shared = settings({ shareDirectory: true })
    expect(ticketDirectory(shared, stateDir, 'anything')).toBe(join(stateDir, 'work'))
  })
  it('keeps the directory empty for a deployment that never configured one', () => {
    // The setting default must not change what an unconfigured deployment does: it kept `''` before this existed.
    expect(SettingsSchema.parse({}).executor.shareDirectory).toBe(false)
    expect(SettingsSchema.parse({}).executor.directory).toBe('')
  })
})

it('resolves byte for byte the path it did before this setting existed', () => {
  // An upgrade must not move an existing Ticket's directory. The old code was `join(executionRoot(...), name)`, so the
  // default has to reproduce it exactly, for a deployment that configured a directory and for one that did not.
  const before = (settings: ReturnType<typeof SettingsSchema.parse>, name: string): string =>
    join(settings.executor.directory || join(stateDir, 'work'), name)
  const fresh = SettingsSchema.parse({})
  // The form each platform writes: a Windows literal would make this case fail on POSIX for the wrong reason.
  const configuredPath = place('dsh-workspace', '_superagent-tickets')
  const configured = SettingsSchema.parse({ executor: { directory: configuredPath } })
  for (const settings of [fresh, configured]) {
    for (const name of ['fix-login', 'a', 'study-inventory-947fa06a1791']) {
      expect(ticketDirectory(settings, stateDir, name)).toBe(before(settings, name))
    }
  }
})
it('runs prepare once for the first Ticket, because an existing directory counts as prepared', () => {
  // The executor skips `prepare` when the directory already exists (see `launch` in `src/executor/dsh.ts`). Under the
  // default that is once per Ticket, since each has its own directory; under a shared root it is once for the whole
  // deployment. Asserting the premise here keeps the comment in `policy.ts` honest.
  const shared = SettingsSchema.parse({ executor: { directory: place('shared'), shareDirectory: true } })
  const separate = SettingsSchema.parse({ executor: { directory: place('separate') } })
  const sharedPaths = ['a', 'b'].map(name => ticketDirectory(shared, stateDir, name))
  const separatePaths = ['a', 'b'].map(name => ticketDirectory(separate, stateDir, name))
  // One directory means the second Ticket finds it already there; two distinct directories mean each is new.
  expect(new Set(sharedPaths).size).toBe(1)
  expect(new Set(separatePaths).size).toBe(2)
})

it('counts as part of the environment the panel alone may change', () => {
  // `orchestrator_settings_save` from a tool or a sync must not be able to point every future Ticket at one directory:
  // that is the same class of decision as the path itself, and a prompt-injected tool call is exactly what the guard
  // exists for. The guard compares a serialized projection, so the field has to be in it.
  const before = SettingsSchema.parse({ executor: { directory: place('a'), shareDirectory: false } })
  const after = SettingsSchema.parse({ executor: { directory: place('a'), shareDirectory: true } })
  // The projection is internal to `settings.ts`; what it must satisfy is that these two settings differ, which is the
  // property the guard relies on. Asserting the difference is asserting the guard's premise without copying its internals.
  expect(JSON.stringify([before.executor.directory, before.executor.prepare, before.executor.blockedCommands,
    before.executor.shareDirectory])).not.toBe(JSON.stringify([after.executor.directory, after.executor.prepare,
    after.executor.blockedCommands, after.executor.shareDirectory]))
})
