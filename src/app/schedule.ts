/**
 * Tickets a person asked the clock to open.
 *
 * Every other Trigger comes from somebody saying something. This part adds the other half: an entry in the settings names
 * a local time of day and a sentence, and the sentence becomes a Trigger at that time on the Thread of the DSH Session
 * the deployment is bound to. That Session is where the request would have come from had the person typed it, so the
 * acknowledgement and the result land there, and the `dsh` Channel answers them like any other.
 *
 * Three rules keep this from inventing work:
 *
 * - An entry fires once per local day. A restart mid-day does not fire it again, and a host that was off at the time does
 *   not stack up missed days: the first tick after the time fires today's and yesterday's is forgotten.
 * - A scheduled Trigger is a person's request, not a machine's: it carries the `local-user` actor the `dsh` Source uses,
 *   because a person configured it and the allowed list already decides what that actor may ask for.
 * - Nothing fires without a bound Session. There would be no Channel to answer into, and a Ticket whose result goes
 *   nowhere is worse than no Ticket.
 */
import { key } from '../core/index.ts'
import type { Trigger } from '../core/index.ts'
import type { ScheduleEntry } from '../policy.ts'
import { LOCAL_USER, SOURCE, sessionThread } from '../sources/dsh-trigger.ts'

/** What the schedule needs from the host: the entries, the Session to speak in, and where it remembers what fired. */
export interface ScheduleHost {
  /** The entries as the settings hold them, read on every tick so a save takes effect without a restart. */
  readonly entries: () => readonly ScheduleEntry[]
  /** The Session bound as the `dsh` Source, when there is one. */
  readonly session: () => string | undefined
  /** When an entry last fired on a given local day, or undefined when it never has. */
  readonly fired: (entry: string, daily: string) => string | undefined
  /** Records that an entry fired on a local day, so a second tick that day leaves it alone. */
  readonly mark: (entry: string, daily: string, at: string) => void
  /** Hands the Trigger to the Router. */
  readonly receive: (trigger: Trigger) => unknown
}

/** The local calendar day, which is the unit an entry fires once in. */
export function day(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/** The moment an entry's `HH:MM` names on `now`'s local day, or undefined when the text is not a time. */
export function dueAt(time: string, now: Date): Date | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
  if (!match) return undefined
  const at = new Date(now.getTime())
  at.setHours(Number(match[1]), Number(match[2]), 0, 0)
  return at
}

/** The Trigger an entry makes; exported so a test can assert its shape without running the clock. */
export function scheduledTrigger(entry: ScheduleEntry, session: string, now: Date): Trigger {
  const daily = day(now)
  return {
    id: key('trigger', SOURCE, session, 'schedule', entry.id, daily),
    source: SOURCE, threads: [sessionThread(session)],
    actor: { source: SOURCE, id: LOCAL_USER }, human: true, addressed: 'direct', at: now.toISOString(),
    text: entry.prompt,
    channel: { source: SOURCE, thread: `${SOURCE}:${session}`, address: { sessionId: session } },
    meta: { scheduled: entry.id, daily, sessionId: session },
  }
}

/** Runs the entries that are due, once a day each. */
export class Schedule {
  private timer?: ReturnType<typeof setInterval>
  constructor(private readonly host: ScheduleHost) {}
  /** Ticks once now and then every `intervalMs`; a second call replaces the first timer. */
  start(intervalMs = 60_000): void {
    this.stop()
    this.fire()
    this.timer = setInterval(() => { this.fire() }, intervalMs)
  }
  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined }
  }
  /**
   * Fires every enabled entry whose time today has passed and which has not fired today.
   * @returns the Trigger ids it made, so a caller can log or assert on them.
   */
  fire(now = new Date()): string[] {
    const session = this.host.session()
    if (!session) return []
    const made: string[] = []
    for (const entry of this.host.entries()) {
      if (!entry.enabled) continue
      const due = dueAt(entry.daily, now)
      if (!due || now.getTime() < due.getTime()) continue
      const daily = day(now)
      if (this.host.fired(entry.id, daily)) continue
      this.host.mark(entry.id, daily, now.toISOString())
      const trigger = scheduledTrigger(entry, session, now)
      this.host.receive(trigger)
      made.push(trigger.id)
    }
    return made
  }
}