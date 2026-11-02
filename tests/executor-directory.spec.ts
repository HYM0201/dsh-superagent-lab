/**
 * The ticket directory root has to name one fixed place on every platform.
 *
 * It used to accept only a leading `/`, which made the setting unusable on this host: an editor on Windows saves a
 * drive-rooted path such as `H:\dsh-workspace\_superagent-tickets` and the save was refused with a message that said
 * an absolute path was required. The rule now matches the one `deployment.ts` applies to `stateDir`.
 */
import { describe, expect, it } from 'vitest'
import { SettingsSchema } from '../src/policy.ts'

const accepts = (directory: string): boolean => SettingsSchema.safeParse({ executor: { directory } }).success

describe('the ticket directory root', () => {
  it('keeps the empty default, which means <stateDir>/work', () => {
    expect(accepts('')).toBe(true)
  })
  it('takes the absolute form its own platform writes', () => {
    if (process.platform === 'win32') {
      expect(accepts('H:\\dsh-workspace\\_superagent-tickets')).toBe(true)
      expect(accepts('H:/dsh-workspace/_superagent-tickets')).toBe(true)
      expect(accepts('\\\\server\\share\\tickets')).toBe(true)
    } else {
      expect(accepts('/var/tmp/tickets')).toBe(true)
    }
  })
  it('refuses a path that does not name one fixed location', () => {
    expect(accepts('relative/tickets')).toBe(false)
    expect(accepts('  ')).toBe(true) // trimmed to the empty default
    if (process.platform === 'win32') {
      // `\state` names a location on whichever drive happens to be current.
      expect(accepts('\\state')).toBe(false)
      expect(accepts('C:state')).toBe(false)
    }
  })
})