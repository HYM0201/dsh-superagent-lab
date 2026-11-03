/** The file log: what it keeps, where, and what it does when writing fails. */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileLog, fileLog } from '../src/infra/log-file.ts'
import { removeTree } from './fixtures/remove.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'log-file-')) })
afterEach(() => { removeTree(dir); vi.restoreAllMocks() })

const lines = (path: string): string[] => readFileSync(path, 'utf8').split('\n').filter(Boolean)

describe('the file a deployment writes its failures to', () => {
  it('writes info, a warning and a failure, with a timestamp and the level on every line', async () => {
    const log = fileLog(dir)
    log.info('ready')
    log.warn('cannot read the catalog: %s', 'boom')
    log.error('restart failed: %s', new Error('gone').message)
    await log.flush()
    // Info reaches the file because the entry point's startup line is what tells a person which run a later failure
    // belongs to; leaving it out made the file never appear, since nothing else had run yet.
    const written = lines(join(dir, 'superagent.log'))
    expect(written).toHaveLength(3)
    const [first, second, third] = written
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(third).toBeDefined()
    expect(first).toContain(' INFO ')
    expect(first).toContain('ready')
    expect(second).toContain(' WARN ')
    expect(second).toContain('cannot read the catalog: boom')
    expect(third).toContain(' ERROR ')
    expect(third).toContain('restart failed: gone')
    // A timestamp leads every line, so two runs in one file are still tellable apart.
    expect(first).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  })
  it('forwards to the host logger as well, so nothing that was logged is lost', async () => {
    const host = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const log = fileLog(dir, host)
    log.info('ready')
    log.warn('w %s', 'one')
    log.error('e %d', 2)
    await log.flush()
    expect(host.info).toHaveBeenCalledWith('ready')
    expect(host.warn).toHaveBeenCalledWith('w %s', 'one')
    expect(host.error).toHaveBeenCalledWith('e %d', 2)
  })
  it('formats the printf arguments a plugin already writes with', async () => {
    const log = fileLog(dir)
    log.warn('a %s b %d c %j d %o tail', 'x', '7', { k: 1 }, { k: 2 })
    await log.flush()
    const text = lines(join(dir, 'superagent.log'))[0]!
    expect(text).toContain('a x b 7 c {"k":1} d {"k":2}')
    // An extra argument with no placeholder is appended rather than dropped.
    log.warn('only %s', 'one', 'two')
    await log.flush()
    expect(lines(join(dir, 'superagent.log'))[1]).toContain('only one two')
  })
  it('keeps lines whole and in order when several are queued at once', async () => {
    const log = fileLog(dir)
    for (let index = 0; index < 20; index++) log.warn('line %d', index)
    await log.flush()
    const written = lines(join(dir, 'superagent.log'))
    expect(written).toHaveLength(20)
    expect(written.map(line => line.match(/line (\d+)/)![1])).toEqual([...Array(20).keys()].map(String))
  })
  it('creates the directory when it is missing, and reopens the file a person deleted while it ran', async () => {
    const path = join(dir, 'nested', 'deep', 'superagent.log')
    const log = new FileLog(path)
    log.warn('first')
    await log.flush()
    expect(existsSync(path)).toBe(true)
    rmSync(path)
    log.warn('second')
    await log.flush()
    // A person clearing logs must not silently stop the deployment recording.
    expect(lines(path)).toHaveLength(1)
    expect(lines(path)[0]).toContain('second')
  })
  it('does not throw when the file cannot be written', async () => {
    // A full or read-only disk must not turn one failure into two: the caller is usually already in a catch.
    const log = new FileLog(join(dir, 'blocked', 'superagent.log'))
    // A file where the directory must be makes mkdir fail.
    const blocker = join(dir, 'blocked')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(blocker, 'not a directory')
    expect(() => log.warn('cannot land')).not.toThrow()
    await log.flush()
  })
})
