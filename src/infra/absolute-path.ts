/**
 * One rule for "a path that names a fixed place", shared by the deployment's `stateDir` and the executor's ticket directory.
 *
 * A plain `path.isAbsolute` would also accept `\state` on Windows, which resolves against the current drive rather than
 * naming one location, so the drive or UNC form is what this requires. The rule is written as a function of the platform
 * rather than read from `process.platform` at load time so a test can assert both platforms on one machine: a check that
 * only ever runs on the platform it happens to be executed on is untested on the other, and `\state` — the case this rule
 * exists for — was previously guarded only by whichever host the suite ran on.
 *
 * Both shapes are offered because one of the two consumers needs a regex rather than a predicate: `schemastery`'s
 * `.pattern()` takes one, while the settings schema reads a boolean. Keeping the literal in one place is what stops the
 * two from drifting, which is how a host ends up writing a value its own reader refuses.
 */

/** The shape that names one fixed location on `platform`: a drive or UNC root on win32, a leading `/` elsewhere. */
export const fixedPlacePattern = (platform: NodeJS.Platform): RegExp =>
  platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/][\\/])/ : /^\//

/** Whether `value` names one fixed location on `platform`. */
export const namesFixedPlace = (platform: NodeJS.Platform, value: string): boolean =>
  fixedPlacePattern(platform).test(value)

/** The same rule for the platform this build runs on. */
export const isFixedPlace = (value: string): boolean => namesFixedPlace(process.platform, value)

/** The same rule as a regex, for a schema that wants one. */
export const FIXED_PLACE_PATTERN = fixedPlacePattern(process.platform)
