/**
 * Durable logging for a deployment that has no console to read.
 *
 * `ctx.logger` writes to the host process's output, and the desktop host is an Electron application whose stdout goes
 * nowhere a person can open. Measured on this host: raising a real failure from the plugin — an eval model naming a
 * provider with no adapter — wrote no file anywhere, so the only evidence left was what the panel happened to show.
 *
 * This writes the same warnings to `<stateDir>/superagent.log`, beside the database, so a person chasing a failure has
 * one place to look and `clean-logs.ps1` can bound it. Warnings and failures are what it keeps: a per-tick info line
 * would bury the one line that matters and would grow the file faster than any rotation rule wants to run.
 *
 * The file is opened lazily and reopened if it disappears, because a person clearing logs while the plugin runs should
 * not silently stop it recording. Writes are appended in one call and never throw into the caller: a full disk must not
 * turn a logged failure into a second, worse one.
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface Logger {
  info: (message: string, ...args: unknown[]) => void
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

/** The host logger this wraps, which is `ctx.logger`. */
export interface HostLogger {
  info: (message: string, ...args: unknown[]) => void
  warn: (message: string, ...args: unknown[]) => void
  error: (message: string, ...args: unknown[]) => void
}

/** printf-style formatting, so a message keeps the `%s` shape the plugin already writes in. */
function format(message: string, args: unknown[]): string {
  let index = 0
  const text = message.replace(/%[sdifoOj]/g, token => {
    if (index >= args.length) return token
    const value = args[index++]
    if (token === '%d' || token === '%i') return String(Number(value))
    if (token === '%j') { try { return JSON.stringify(value) } catch { return String(value) } }
    if (token === '%o' || token === '%O') { try { return JSON.stringify(value) } catch { return String(value) } }
    return String(value)
  })
  // Arguments past the placeholders are appended, which is what node's own formatter does.
  const rest = args.slice(index)
  return rest.length ? `${text} ${rest.map(value => String(value)).join(' ')}` : text
}

/** A file the plugin appends its warnings to, alongside the host logger rather than instead of it. */
export class FileLog implements Logger {
  private ready: Promise<void> | undefined
  /** Serializes appends, so two failures in one tick cannot interleave into one unreadable line. */
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly path: string, private readonly host?: HostLogger) {}

  /**
   * Records one line at info level.
   *
   * The entry point's startup line goes through here, and it is the marker that tells a person which run a later failure
   * belongs to. Leaving it out of the file made the file never appear at all on this host: nothing else had run yet.
   * Per-tick info is still what this must not carry, so the caller decides — the plugin calls `info` once per start.
   */
  info(message: string, ...args: unknown[]): void {
    this.host?.info(message, ...args)
    this.write('info', message, args)
  }

  warn(message: string, ...args: unknown[]): void {
    this.host?.warn(message, ...args)
    this.write('warn', message, args)
  }

  error(message: string, ...args: unknown[]): void {
    this.host?.error(message, ...args)
    this.write('error', message, args)
  }

  /**
   * Records one line, replacing the file's directory once if it is missing.
   *
   * The write is queued rather than awaited: a caller logging a failure is usually inside a catch, and making that path
   * wait on a disk is how a small problem becomes a slow one. The queue keeps the order and the lines whole.
   */
  private write(level: 'info' | 'warn' | 'error', message: string, args: unknown[]): void {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${format(message, args)}\n`
    this.queue = this.queue.then(async () => {
      try {
        this.ready ??= mkdir(dirname(this.path), { recursive: true }).then(() => undefined)
        await this.ready
        await appendFile(this.path, line, 'utf8')
      } catch {
        // A log that cannot be written must not become the failure a person sees. The host logger already had the text.
        this.ready = undefined
      }
    })
  }

  /** Resolves once every line queued so far is on disk, so a clean shutdown leaves nothing behind. */
  async flush(): Promise<void> {
    await this.queue
  }
}

/** Builds the file log a deployment at `stateDir` writes to. */
export const fileLog = (stateDir: string, host?: HostLogger): FileLog => new FileLog(join(stateDir, 'superagent.log'), host)
