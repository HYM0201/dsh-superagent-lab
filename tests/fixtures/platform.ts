/**
 * An absolute path in the form the host platform writes, for fixtures that must pass the platform-aware rule.
 *
 * `src/policy.ts` accepts only the fixed-place form each platform writes — a drive or UNC root on Windows, a leading `/`
 * elsewhere — so a fixture naming `H:\\…` fails on POSIX and one naming `/srv` fails on Windows. Both failures are for a
 * reason unrelated to what the spec is about, which is the kind of red that teaches nothing.
 *
 * The segments are joined the same way on both platforms, so a caller can compose one path out of names rather than
 * spelling out separators: `place('workspace', 'tickets')` is `H:\\workspace\\tickets` or `/workspace/tickets`.
 */
import { join, sep } from 'node:path'

/** The root fixtures use: a drive on Windows, the filesystem root elsewhere. */
export const PLACE_ROOT = process.platform === 'win32' ? 'H:\\' : '/'

/** An absolute path under {@link PLACE_ROOT}, built from `segments` with the host's separators. */
export const place = (...segments: string[]): string => join(PLACE_ROOT, ...segments)

/** Whether `value` is written the way this platform writes an absolute path, which is what the settings rule checks. */
export const looksAbsolute = (value: string): boolean =>
  process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') : value.startsWith('/')

export { sep }
