/**
 * The command-line layer's escapes, checked by executing them rather than by reading the code.
 *
 * An argument can carry characters `cmd.exe` treats as syntax, so the only trustworthy check is to run a program that
 * prints its argv back and compare it with what was sent. Every case here is a string a real deployment could hold:
 * a Windows path with backslashes, a git ref, a commit message, a CJK name.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { hasLineBreak, quoteForCmd } from '../src/infra/process.ts'
import { asciiTemp, collect, program, systemPath, pathEntry } from './fixtures/program.ts'

/** Programs this host can run, so the round trip is real rather than a string comparison. */
const shell = process.platform === 'win32' ? 'powershell' : 'sh'

/**
 * Runs one argument through the real spawn path and reports what the child received.
 * Every round trip costs a process, so the cases share one fixture program.
 */
describe.skipIf(process.platform !== 'win32')('what a batch file actually receives', () => {
  it('round-trips every argument shape through cmd, and reports the ones it cannot carry', async () => {
    const directory = join(asciiTemp(), `argv-${process.pid}`)
    const echo = program(directory, 'argv-echo', `process.stdout.write(JSON.stringify(process.argv.slice(2)))`)
    const env = { PATH: pathEntry(directory, ...systemPath()) }
    const cases = [
      'plain', '', 'with space', 'two  spaces', 'C:\\Users\\me\\file.txt', 'C:\\Users\\me\\file.txt\\',
      'a&b', 'a|b', 'a<b', 'a>b', 'a^b', '(paren)', 'quo"te', "it's", 'back\\slash\\',
      '中文路径', 'tab\there', 'newline\nhere', 'dollar$', 'star*', 'question?', 'hash#',
      'percent%', 'excl!', 'at@', 'equals=', 'semi;', 'comma,', 'bracket[]', 'brace{}', 'tilde~',
      'C:\\Program Files\\app', '-flag', '--opt=val', 'emoji😀',
    ]
    const mismatches: { sent: string; received: string }[] = []
    for (const argument of cases) {
      let received: string
      try { received = await collect(echo, [argument], env) } catch (error) { received = `THROWN: ${String(error)}` }
      let parsed: unknown
      try { parsed = JSON.parse(received) } catch { parsed = undefined }
      const got = Array.isArray(parsed) && parsed.length === 1 ? String(parsed[0]) : received
      if (got !== argument) mismatches.push({ sent: argument, received: got })
    }
    // The failure exists to print what does not survive; an argument that cannot round trip is a limitation to document
    // rather than a bug to hide. Measured on this host: `%` and `!` survive, and a line break does not.
    expect(mismatches.map(item => item.sent)).toEqual(['newline\nhere'])
  }, 60_000)
})

describe('quoteForCmd', () => {
  it('leaves a plainly safe argument alone, and quotes everything else', () => {
    expect(quoteForCmd('plain')).toBe('plain')
    expect(quoteForCmd('C:/a/b.txt')).toBe('C:/a/b.txt')
    // A Windows path holds backslashes, which the safe set does not include, so it is quoted.
    expect(quoteForCmd('C:\\a\\b.txt')).toBe('"C:\\a\\b.txt"')
    expect(quoteForCmd('')).toBe('""')
    expect(quoteForCmd('with space')).toBe('"with space"')
  })
  it('doubles an embedded quote and a trailing backslash run', () => {
    expect(quoteForCmd('quo"te')).toBe('"quo""te"')
    expect(quoteForCmd('back\\')).toBe('"back\\\\"')
    expect(quoteForCmd('back\\\\')).toBe('"back\\\\\\\\"')
  })
  it('carries a percent and a bang, which this path does not expand, and names the one it cannot carry', () => {
    // Measured on this host: an argument holding `%` or `!` arrives unchanged through `cmd /d /s /v:off /c` and a batch
    // file whose delayed expansion is off. A line break is the one shape that cannot be carried, because cmd ends the
    // command there and the rest becomes a separate command.
    expect(quoteForCmd('percent%')).toBe('"percent%"')
    expect(quoteForCmd('excl!')).toBe('"excl!"')
    expect(hasLineBreak('percent%')).toBe(false)
    expect(hasLineBreak('a\nb')).toBe(true)
    expect(hasLineBreak('a\rb')).toBe(true)
  })
})
