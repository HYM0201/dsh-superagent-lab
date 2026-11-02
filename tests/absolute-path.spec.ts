/**
 * One rule for "a path that names a fixed place", asserted on both platforms from any machine.
 *
 * The rule used to be read from `process.platform` at load time, so a suite running here exercised only the Windows
 * branch and the cases it rejects — `\state` above all, the one this rule exists for — were guarded by whichever host
 * happened to run the tests. Taking the platform as an argument makes every case checkable everywhere.
 */
import { describe, expect, it } from 'vitest'
import { fixedPlacePattern, isFixedPlace, namesFixedPlace } from '../src/infra/absolute-path.ts'

describe('the rule that a path names one fixed place', () => {
  it('takes the drive and UNC forms on Windows, and nothing that resolves against the current drive', () => {
    for (const value of ['H:\\dsh-workspace\\_superagent-tickets', 'H:/dsh-workspace/_superagent-tickets',
      '\\\\server\\share', '\\\\server\\share\\tickets', 'C:\\', 'E:\\dsh\\state']) {
      expect(namesFixedPlace('win32', value), value).toBe(true)
    }
    // `\state` and `C:state` both resolve against wherever the process happens to be, which is exactly what this rule
    // exists to refuse; `path.isAbsolute` accepts `\state` on Windows, which is why the literal is not used.
    for (const value of ['\\state', 'C:state', 'H:', 'relative', 'relative\\path', '1:\\x', '']) {
      expect(namesFixedPlace('win32', value), value).toBe(false)
    }
  })
  it('takes a leading slash elsewhere, and refuses a Windows-shaped path', () => {
    for (const value of ['/srv/work', '/srv', '/']) expect(namesFixedPlace('linux', value)).toBe(true)
    for (const value of ['H:\\dsh', 'C:\\x', 'relative', 'relative/path', '']) {
      expect(namesFixedPlace('linux', value), value).toBe(false)
    }
  })
  it('gives the regex a schema can take and the predicate the same answer', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const pattern = fixedPlacePattern(platform)
      for (const value of ['H:\\x', '/srv', 'relative', '']) {
        expect(pattern.test(value), `${platform} ${value}`).toBe(namesFixedPlace(platform, value))
      }
    }
  })
  it('answers for this host through the platform-bound form', () => {
    // The empty string is the "use the default" option and is allowed by the schema before this rule is consulted, so
    // this asserts only that the bound form answers the same way the parameterised one does.
    expect(isFixedPlace('relative')).toBe(process.platform === 'win32' ? false : false)
    expect(isFixedPlace('/srv/work')).toBe(process.platform !== 'win32')
    expect(isFixedPlace('H:\\dsh')).toBe(process.platform === 'win32')
  })
})
