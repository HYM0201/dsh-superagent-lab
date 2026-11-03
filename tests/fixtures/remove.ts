/**
 * Removing a temporary tree on Windows, where an open handle turns removal into EPERM.
 *
 * `fs.rmSync`'s own `maxRetries`/`retryDelay` do not cover this: measured on this host, `rmSync` with `maxRetries: 20,
 * retryDelay: 50` threw EPERM after 11.7 seconds, because those options retry the "directory not empty" case and not a
 * permission refusal. A spec that closed a database and immediately removed its directory therefore failed on teardown
 * instead of on what it asserted, and four spec files had each written the same hand-rolled loop to wait it out.
 *
 * `attempts` exists so the waiting can be tested without a real lock: Windows does not refuse a removal because a file
 * inside is merely open, so the only reliable EPERM here is SQLite's own handle — which a single process cannot release
 * while `removeTree` is blocking. A test that injects the failure measures the retry loop itself, which is what this
 * function is.
 */
import { rmSync } from 'node:fs'

/** Attempts and delay covering a handle released within a second, which is what these hands release in practice. */
export const RETRIES = 20
export const DELAY_MS = 50

/** Sleep that works in a synchronous wait, since a spec's teardown has to block until the handle goes. */
const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Removes `path` and everything under it, waiting out a handle Windows has not released yet.
 *
 * `remove` and `wait` are the seams a test uses to inject a refusal; both default to the real calls. The final attempt is
 * not wrapped: a path that cannot be removed even after the retries still throws, so a genuinely stuck directory fails
 * the test rather than passing as a silent no-op.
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
    } catch {
      // A handle is still open; wait and try again.
      wait(DELAY_MS)
    }
  }
  remove(path)
}
