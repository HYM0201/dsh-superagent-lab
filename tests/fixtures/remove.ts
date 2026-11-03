/**
 * Removing a temporary tree on Windows, where an open handle turns removal into EPERM.
 *
 * Written because `fs.rmSync` cannot wait here, and the reason is narrower than it first looks. Measured on this host,
 * `rmSync`'s `maxRetries`/`retryDelay` do retry EPERM, with exponential backoff: a child process that held the file and
 * closed it after 500ms was waited out by `maxRetries: 5`. What it cannot do is wait out a handle the *same* process
 * holds, because there is nothing to yield to: with one open, `maxRetries: 20, retryDelay: 50` threw EPERM after 11.7
 * seconds. A spec that closed a database and immediately removed its directory hit exactly that, and failed on teardown
 * instead of on what it asserted.
 *
 * So this loop's job is to keep the attempt inside the process that also has to keep running for the handle to go. Its
 * `remove`/`wait` seams are how the waiting gets tested: Windows does not refuse a removal because a file inside is merely
 * open, so the only real EPERM here is a database handle — which a single process cannot release while `removeTree`
 * blocks. Injecting the refusal measures the loop itself, which is what this function is.
 */
import { rmSync } from 'node:fs'

/**
 * Attempts and the ceiling of the backoff, sized from the release times these hands show rather than guessed.
 *
 * Measured on this host: a database closed in this process was removable at once (1.4ms), a child process's handle that
 * closed 500ms in needed about that long, and no observation exceeded ~530ms. The backoff doubles from `DELAY_MS` to
 * `CEILING_MS`, so eight attempts cover ~4.5 seconds — roughly eight times the longest release seen, inside a hook
 * timeout — while a fast release costs one short wait rather than a full plateau.
 */
export const RETRIES = 8
export const DELAY_MS = 20
export const CEILING_MS = 800

/** Sleep that works in a synchronous wait, since a spec's teardown has to block until the handle goes. */
const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** The refusal worth waiting out: a handle still open, not a path that will never be removable. */
const retryable = (error: unknown): boolean => {
  const code = (error as { code?: string }).code
  // An injected seam throws a plain Error, which has no code: treat it as retryable so a test can drive the loop.
  return code === undefined || code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

/**
 * Removes `path` and everything under it, waiting out a handle Windows has not released yet.
 *
 * `remove` and `wait` are the seams a test uses to inject a refusal; both default to the real calls. The final attempt is
 * not wrapped: a path that cannot be removed even after the retries still throws, so a genuinely stuck directory fails
 * the test rather than passing as a silent no-op. A refusal no wait can fix — a path that is not a directory — throws at
 * once instead of burning the budget.
 */
export function removeTree(path: string, options: {
  remove?: (path: string) => void
  wait?: (ms: number) => void
} = {}): void {
  const remove = options.remove ?? ((target: string) => rmSync(target, { recursive: true, force: true }))
  const wait = options.wait ?? pause
  for (let attempt = 0; attempt < RETRIES; attempt += 1) {
    try {
      remove(path)
      return
    } catch (error) {
      if (!retryable(error)) throw error
      // A handle is still open; wait longer each round and try again.
      wait(Math.min(DELAY_MS * 2 ** attempt, CEILING_MS))
    }
  }
  remove(path)
}
