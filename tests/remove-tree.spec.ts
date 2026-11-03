/**
 * Removing a temporary tree on Windows, where an open handle turns removal into EPERM.
 *
 * Two of these are about the loop and drive it through its seams, because Windows does not refuse a removal because a
 * file inside is merely open: the only real EPERM is a file handle, and the one a single process cannot wait out is its
 * own. The third does the opposite and uses a *child* process, which shows the case the helper exists for — a handle
 * released by somebody else a moment later — with nothing injected at all.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CEILING_MS, DELAY_MS, RETRIES, removeTree } from './fixtures/remove.ts'

describe('removeTree', () => {
  it('removes a tree holding nested directories and files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'remove-tree-'))
    mkdirSync(join(dir, 'nested', 'deeper'), { recursive: true })
    writeFileSync(join(dir, 'nested', 'deeper', 'file.txt'), 'x')
    removeTree(dir)
    expect(existsSync(dir)).toBe(false)
  })
  it('ignores a path that is already gone, so a spec whose setup failed can still tear down', () => {
    const dir = mkdtempSync(join(tmpdir(), 'remove-tree-'))
    removeTree(dir)
    expect(() => removeTree(dir)).not.toThrow()
  })
  it('waits longer after each refusal, so a slow release costs a few short waits instead of one long plateau', () => {
    const waits: number[] = []
    let refusals = 3
    expect(() => removeTree('/nonexistent-path', {
      remove: () => { if (refusals > 0) { refusals -= 1; throw new Error('EPERM') } },
      wait: ms => { waits.push(ms) },
    })).not.toThrow()
    // Doubling from the first delay: a fixed delay would make the four waits identical, and a longer release than the
    // budget would then fail without the doubling ever reaching the ceiling.
    expect(waits).toEqual([DELAY_MS, DELAY_MS * 2, DELAY_MS * 4])
  })
  it('stops doubling at the ceiling instead of growing past the teardown budget', () => {
    const waits: number[] = []
    expect(() => removeTree('/nonexistent-path', {
      remove: () => { throw new Error('EPERM') },
      wait: ms => { waits.push(ms) },
    })).toThrow('EPERM')
    expect(waits.at(-1)).toBe(CEILING_MS)
    expect(waits.every(ms => ms <= CEILING_MS)).toBe(true)
  })
  it('gives up rather than looping forever, and throws the last real error', () => {
    // A directory that is genuinely stuck must fail the test rather than hang it or pass silently.
    let calls = 0
    expect(() => removeTree('/nonexistent-path', {
      remove: () => { calls += 1; throw new Error('EPERM stuck') },
      wait: () => {},
    })).toThrow('EPERM stuck')
    // RETRIES attempts inside the loop plus the final unwrapped one, which is what carries the error out.
    expect(calls).toBe(RETRIES + 1)
  })
  it('throws at once for a refusal no wait can fix, rather than spending the whole budget on it', () => {
    // A path that is not a directory, or one on a read-only volume, will refuse forever: waiting it out hides the reason.
    let calls = 0
    const notADirectory = Object.assign(new Error('ENOTDIR: not a directory'), { code: 'ENOTDIR' })
    expect(() => removeTree('/nonexistent-path', {
      remove: () => { calls += 1; throw notADirectory },
      wait: () => {},
    })).toThrow('ENOTDIR')
    expect(calls).toBe(1)
  })
  it('waits out a handle another process releases a moment later, with nothing injected', async () => {
    // The case the helper exists for. A child process holds a database open and closes it after 500ms; the parent's
    // removal meets a real EPERM first. Nothing is injected here, so this is the helper's reason to exist rather than a
    // measurement of its loop.
    //
    // A *file* will not do: measured on this host, a child holding a file open with `fs.openSync` did not stop the parent
    // from removing the directory at all, so a test written that way would pass without ever meeting EPERM. A database
    // handle does stop it.
    const dir = mkdtempSync(join(tmpdir(), 'remove-tree-held-'))
    const file = join(dir, 'held.sqlite')
    const holder = spawn(process.execPath, ['-e',
      'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1]);'
      + 'db.exec("create table t(a)");setTimeout(()=>{db.close()},500)', file], { stdio: 'inherit' })
    await new Promise(resolve => holder.once('spawn', resolve))
    await new Promise(resolve => setTimeout(resolve, 150))
    try {
      removeTree(dir)
      expect(existsSync(dir)).toBe(false)
    } finally {
      holder.kill()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  })
})
