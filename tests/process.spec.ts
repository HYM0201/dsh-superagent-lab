import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isBatchFile, isWindows, joinPath, mergeEnv, pathOf, quoteForCmd, resolveProgram, samePath, splitPath, spawnArgv }
  from '../src/infra/process.ts'
import { asciiTemp, collect, pathEntry, program, systemPath } from './fixtures/program.ts'
import { removeTree } from './fixtures/remove.ts'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(asciiTemp(), 'process-')) })
afterEach(() => { removeTree(dir) })

describe('resolveProgram', () => {
  it('finds a bare name on PATH', () => {
    const bin = join(dir, 'bin')
    const found = program(bin, 'gh', 'process.stdout.write("ok")')
    expect(resolveProgram('gh', { path: pathEntry(bin, ...systemPath()) })).toBe(found)
  })
  it('skips a directory it is told to exclude, so a wrapper does not resolve the shim that calls it', () => {
    const shim = join(dir, 'worker-bin')
    const real = join(dir, 'real')
    program(shim, 'gh', 'process.exit(1)')
    const found = program(real, 'gh', 'process.stdout.write("ok")')
    expect(resolveProgram('gh', { path: pathEntry(shim, real, ...systemPath()), exclude: shim })).toBe(found)
  })
  it('follows a link when comparing two directories, so two spellings of one directory exclude together', () => {
    const real = join(dir, 'real')
    const link = join(dir, 'link')
    mkdirSync(real, { recursive: true })
    // A junction links a directory on Windows without the symbolic-link privilege; POSIX takes a plain symlink.
    symlinkSync(real, link, isWindows ? 'junction' : (undefined as unknown as 'junction'))
    program(real, 'gh', 'process.exit(1)')
    expect(samePath(link, real)).toBe(true)
    // Excluded by the real path, the shim that shares that directory is skipped and nothing else answers.
    expect(() => resolveProgram('gh', { path: pathEntry(link, ...systemPath()), exclude: real }))
      .toThrow('not an executable file on PATH')
  })
  it('refuses a relative path with a separator, because its resolution base is undefined', () => {
    expect(() => resolveProgram('bin/gh', { path: pathEntry(...systemPath()) })).toThrow('must be a command name or an absolute path')
    expect(() => resolveProgram(join(dir, 'missing'), { path: pathEntry(...systemPath()) })).toThrow('is not an executable file')
  })
})

describe('spawnArgv', () => {
  it('passes a program and its arguments through unchanged when no interpreter is needed', () => {
    // A `.cjs` program is a file Node runs itself, so no shell sits between the caller and it on either platform.
    const script = join(dir, 'plain.cjs')
    writeFileSync(script, 'process.stdout.write("ok")')
    expect(spawnArgv(script, ['a', 'b'])).toEqual([script, 'a', 'b'])
    expect(isBatchFile(script)).toBe(false)
  })
  it('runs a batch file through ComSpec and delivers every argument as one word of data', async () => {
    if (!isWindows) return
    const launcher = program(join(dir, 'bin'), 'echo-args', 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    expect(isBatchFile(launcher)).toBe(true)
    const argv = spawnArgv(launcher, ['x'])
    expect(argv[0]!.toLowerCase()).toContain('cmd')
    const words = ['has space', 'a&b', 'say "hi"', 'C:\\x\\', '', 'a|b', 'a^b', 'a<b>c', '(paren)', '!bang!', '汉 字']
    expect(JSON.parse(await collect(launcher, words))).toEqual(words)
  })
  it('reports that a batch file cannot carry a literal percent, so message text stays out of that path', async () => {
    if (!isWindows) return
    const launcher = program(join(dir, 'bin'), 'echo-args', 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    // `^%` arrives as `^%` and `%%` collapses to one `%` before the rest reads as a variable name, so neither works.
    expect(JSON.parse(await collect(launcher, ['10%PATH%']))[0]).not.toBe('10%PATH%')
    // A percent with no second one survives, which a message body rarely has and a path often does.
    expect(JSON.parse(await collect(launcher, ['100% done']))[0]).toBe('100% done')
  })
  it('quotes an argument for cmd exactly when it is not plainly safe', () => {
    expect(quoteForCmd('plain-name_1.2:/@+')).toBe('plain-name_1.2:/@+')
    expect(quoteForCmd('has space')).toBe('"has space"')
    expect(quoteForCmd('')).toBe('""')
    expect(quoteForCmd('say "hi"')).toBe('"say ""hi"""')
    // A trailing backslash run is doubled so it cannot close the quote early.
    expect(quoteForCmd('C:\\x\\')).toBe('"C:\\x\\\\"')
  })
})

describe('PATH and environment', () => {
  it('splits and joins PATH with the platform separator', () => {
    const entries = [join(dir, 'a'), join(dir, 'b')]
    expect(splitPath(joinPath(entries))).toEqual(entries)
  })
  it('reads PATH under whichever key the environment carries', () => {
    const value = joinPath([join(dir, 'a'), ...systemPath()])
    expect(pathOf({ PATH: value })).toBe(value)
    if (isWindows) expect(pathOf({ Path: value })).toBe(value)
  })
  it('keeps one spelling of a Windows key, so a child carries a single PATH', () => {
    if (!isWindows) {
      // POSIX environment names are case-sensitive, so both names are distinct variables and both survive.
      const merged = mergeEnv({ PATH: 'old' }, { Path: 'new' })
      expect([merged.PATH, merged['Path']]).toEqual(['old', 'new'])
      return
    }
    // Windows environment names are case-insensitive, so the override replaces the existing key in place.
    const merged = mergeEnv({ PATH: 'old', OTHER: 'keep' }, { Path: 'new' })
    expect(merged.OTHER).toBe('keep')
    expect(merged['Path']).toBe('new')
    expect(Object.keys(merged).filter(name => name.toLowerCase() === 'path')).toEqual(['Path'])
  })
})

describe('the shim directory a deployment writes', () => {
  it('holds a launcher per command name, named for the platform', () => {
    const bin = join(dir, 'bin')
    program(bin, 'gh', 'process.stdout.write("ok")')
    const listing = readdirSync(bin)
    expect(listing.some(name => name.startsWith('gh'))).toBe(true)
    expect(listing.filter(name => name.startsWith('gh')).length).toBe(isWindows ? 2 : 2)
  })
})
