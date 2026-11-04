/**
 * Tickets a person asked the clock to open.
 *
 * Every other Trigger comes from somebody saying something. This part adds the other half: an entry in the settings names
 * when it should open one and what to ask for, and at that moment the sentence becomes a Trigger on the Thread of the
 * DSH Session the deployment is bound to. That Session is where the request would have come from had the person typed
 * it, so the acknowledgement and the result land there, and the `dsh` Channel answers them like any other.
 *
 * An entry says when in one of three ways, and the shape decides how often it repeats:
 *
 * - `daily: 'HH:MM'` — once per local day, at that time.
 * - `weekly: { days: [1..7], at: 'HH:MM' }` — once on each of those weekdays, at that time. Monday is 1 and Sunday 7,
 *   the numbering ISO uses and the one a person reading a calendar expects.
 * - `every: minutes` — once per bucket of that many minutes, counted from the epoch so the boundaries do not move when
 *   the host restarts.
 *
 * Three rules keep this from inventing work:
 *
 * - An occurrence fires once and is remembered by its own key, so a restart or a second tick inside the same
 *   occurrence does not fire it again, and a host that was off at the time does not stack up missed occurrences: the
 *   first tick after it fires the current one and the missed ones are forgotten.
 * - A scheduled Trigger is a person's request, not a machine's: it carries the `local-user` actor the `dsh` Source
 *   uses, because a person configured it and the allowed list already decides what that actor may ask for.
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
  /** When an entry last fired in a given occurrence, or undefined when it never has. */
  readonly fired: (entry: string, occurrence: string) => string | undefined
  /** Records that an entry fired in an occurrence, so a second tick there leaves it alone. */
  readonly mark: (entry: string, occurrence: string, at: string) => void
  /** Hands the Trigger to the Router. */
  readonly receive: (trigger: Trigger) => unknown
}

/** The local calendar day, `YYYY-MM-DD`. */
export function day(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/** The weekday as ISO numbers it: Monday is 1 and Sunday is 7, where `Date` would say Sunday is 0. */
export function isoDay(now: Date): number {
  const weekday = now.getDay()
  return weekday === 0 ? 7 : weekday
}

/** The moment an entry's `HH:MM` names on `now`'s local day, or undefined when the text is not a time. */
export function dueAt(time: string, now: Date): Date | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
  if (!match) return undefined
  const at = new Date(now.getTime())
  at.setHours(Number(match[1]), Number(match[2]), 0, 0)
  return at
}

/**
 * The occurrence `now` is in for this entry, or undefined when the entry is not due.
 *
 * The returned key is what the host remembers, so it has to be identical for every tick of the same occurrence and
 * different for the next one.
 */
export function occurrence(entry: ScheduleEntry, now: Date): string | undefined {
  if (entry.daily !== undefined) {
    const due = dueAt(entry.daily, now)
    return due && now.getTime() >= due.getTime() ? day(now) : undefined
  }
  if (entry.weekly !== undefined) {
    if (!entry.weekly.days.includes(isoDay(now))) return undefined
    const due = dueAt(entry.weekly.at, now)
    return due && now.getTime() >= due.getTime() ? day(now) : undefined
  }
  if (entry.every !== undefined) return `every-${Math.floor(now.getTime() / (entry.every * 60_000))}`
  return undefined
}

/**
 * The Trigger an entry makes; exported so a test can assert its shape without running the clock.
 *
 * `mark` names the occurrence, and it is part of the id: the same entry in the same occurrence therefore makes one
 * Trigger, while the next occurrence makes a different one.
 */
export function scheduledTrigger(entry: ScheduleEntry, session: string, now: Date, mark: string): Trigger {
  return {
    id: key('trigger', SOURCE, session, 'schedule', entry.id, mark),
    source: SOURCE, threads: [sessionThread(session)],
    actor: { source: SOURCE, id: LOCAL_USER }, human: true, addressed: 'direct', at: now.toISOString(),
    text: entry.prompt,
    channel: { source: SOURCE, thread: `${SOURCE}:${session}`, address: { sessionId: session } },
    meta: { scheduled: entry.id, mark, sessionId: session },
  }
}

/** Runs the entries that are due, once per occurrence each. */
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
   * Fires every enabled entry whose occurrence has started and which has not fired in it yet.
   * @returns the Trigger ids it made, so a caller can log or assert on them.
   */
  fire(now = new Date()): string[] {
    const session = this.host.session()
    if (!session) return []
    const made: string[] = []
    for (const entry of this.host.entries()) {
      if (!entry.enabled) continue
      const mark = occurrence(entry, now)
      if (mark === undefined) continue
      if (this.host.fired(entry.id, mark)) continue
      this.host.mark(entry.id, mark, now.toISOString())
      const trigger = scheduledTrigger(entry, session, now, mark)
      this.host.receive(trigger)
      made.push(trigger.id)
    }
    return made
  }
}