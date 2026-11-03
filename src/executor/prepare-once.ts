/**
 * Running one preparation per directory, whichever caller arrives first.
 *
 * A launch prepares its workspace before starting a worker, and two launches that begin together both find the directory
 * missing. Under the default setting each Ticket names its own directory, so the two commands touch different places and
 * that is fine. Under `executor.shareDirectory` every Ticket names the same directory, and two `git worktree add` runs
 * against one path mean one succeeds and the other fails a Ticket that would have succeeded had it waited.
 *
 * Kept apart from the executor so the behaviour is testable directly: what can go wrong is the map — a cached failure, a
 * leaked entry, a joining caller that silently succeeds — not the command that runs.
 */

/** One preparation in flight per directory. */
export class Preparations {
  private readonly running = new Map<string, Promise<void>>()

  /**
   * Runs `work` for `directory`, or waits on one already running there.
   *
   * Returns whether this call did the work, so a caller can tell "I prepared it" from "someone else was preparing it".
   * The entry is removed when the work settles: a failure is not cached, because a Ticket whose prepare failed is retried
   * by a person and that retry has to try again rather than join a promise that already rejected.
   */
  async once(directory: string, work: () => Promise<void>): Promise<boolean> {
    const running = this.running.get(directory)
    if (running) {
      await running
      return false
    }
    const started = work().finally(() => this.running.delete(directory))
    this.running.set(directory, started)
    await started
    return true
  }

  /** Directories with a preparation in flight; a leak would show here. */
  inFlight(): number {
    return this.running.size
  }
}
