/**
 * Removing a temporary tree on Windows, where an open handle turns removal into EPERM.
 *
 * The waiting is tested by injecting the refusal: Windows does not refuse a removal because a file inside is merely open,
 * so the only reliable EPERM here is SQLite's own handle, and a single process cannot release that while `removeTree` is
 * blocking. Injecting measures the retry loop itself, which is the part that can be wrong; the two real cases assert what
 * the helper does to a tree, which is the part the specs depend on.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DELAY_MS, RETRIES, removeTree } from './fixtures/remove.ts'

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
  it('retries while the removal is refused, and succeeds once it is not', () => {
    // This is the behaviour the four specs relied on: a refusal is temporary, so it is waited out rather than thrown.
    const waits: number[] = []
    let refusals = 3
    expect(() => removeTree('/nonexistent-path', {
      remove: () => { if (refusals > 0) { refusals -= 1; throw new Error('EPERM') } },
      wait: ms => { waits.push(ms) },
    })).not.toThrow()
    // One wait per refusal, at the documented delay: a loop that waited the wrong amount or swallowed the last error
    // would show up here.
    expect(waits).toEqual([DELAY_MS, DELAY_MS, DELAY_MS])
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
})
