/**
 * Preparing one directory, whichever launch arrives first.
 *
 * Under the default setting each Ticket names its own directory, so two launches prepare side by side and touch different
 * places. Under `executor.shareDirectory` every Ticket names the same directory, and two `git worktree add` runs against one
 * path mean one succeeds and the other fails a Ticket that would have succeeded had it waited. `Preparations` is the thing
 * that decides this, and the executor calls it, so these cases test the real object rather than a copy of it.
 */
import { describe, expect, it } from 'vitest'
import { Preparations } from '../src/executor/prepare-once.ts'

describe('preparing a directory once', () => {
  it('runs the work once for two callers naming one directory, and lets the second join', async () => {
    const preparations = new Preparations()
    let ran = 0
    const work = async (): Promise<void> => { ran += 1; await new Promise(resolve => setTimeout(resolve, 20)) }
    // Started together, as two launches are: the second must not run a second command.
    const [first, second] = await Promise.all([preparations.once('/shared', work), preparations.once('/shared', work)])
    expect(ran).toBe(1)
    // The first did the work and the second joined it, which is what the return value distinguishes.
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(preparations.inFlight()).toBe(0)
  })
  it('still runs the work for each of two different directories', async () => {
    // The default setting's shape: one directory per Ticket, so nothing is shared and nothing waits.
    const preparations = new Preparations()
    let ran = 0
    const work = async (): Promise<void> => { ran += 1 }
    await Promise.all([preparations.once('/one', work), preparations.once('/two', work)])
    expect(ran).toBe(2)
    expect(preparations.inFlight()).toBe(0)
  })
  it('does not cache a failure, so a retry after a stuck prepare runs again', async () => {
    // A Ticket whose prepare failed is retried by a person; that retry must try again rather than join a rejected promise.
    const preparations = new Preparations()
    await expect(preparations.once('/shared', async () => { throw new Error('prepare failed') })).rejects.toThrow('prepare failed')
    expect(preparations.inFlight()).toBe(0)
    let ran = 0
    expect(await preparations.once('/shared', async () => { ran += 1 })).toBe(true)
    expect(ran).toBe(1)
  })
  it('gives a caller that joins a failing prepare the same failure, not a silent success', async () => {
    // Under `shareDirectory` one Ticket's failed prepare is the other's too, because they share the directory that failed.
    // Stated as a test because it is the cost the setting's description names, and a silent success would hide it.
    const preparations = new Preparations()
    const failing = preparations.once('/shared', async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
      throw new Error('shared failure')
    })
    const joining = preparations.once('/shared', async () => {})
    await expect(failing).rejects.toThrow('shared failure')
    await expect(joining).rejects.toThrow('shared failure')
    expect(preparations.inFlight()).toBe(0)
  })
})
