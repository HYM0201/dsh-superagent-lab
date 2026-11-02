/**
 * Where a Ticket works: a directory named after it, or the shared root when the deployment asks for one.
 *
 * The default is the per-Ticket directory because that is the isolation the prototype was built around. A deployment that
 * keeps the default also grows one DSH workspace per Ticket, and a workspace is what the sidebar lists — which is why the
 * setting exists and why the trade it makes is asserted here rather than left to a comment.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { SettingsSchema } from '../src/policy.ts'
import { executionRoot, ticketDirectory } from '../src/app/execution-environment.ts'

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
    const shared = settings({ directory: 'H:\\dsh-workspace\\_superagent-tickets', shareDirectory: true })
    const root = executionRoot(shared, stateDir)
    expect(root).toBe('H:\\dsh-workspace\\_superagent-tickets')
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
