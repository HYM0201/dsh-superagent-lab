import { describe, expect, it } from 'vitest'
import { Schedule, day, dueAt, isoDay, occurrence, scheduledTrigger, type ScheduleHost } from '../src/app/schedule.ts'
import type { ScheduleEntry } from '../src/policy.ts'
import type { Trigger } from '../src/core/index.ts'
import { LOCAL_USER, SOURCE, sessionThread } from '../src/sources/dsh-trigger.ts'

const SESSION = 'session-dc4aa9b3'
const entry = (over: Partial<ScheduleEntry> = {}): ScheduleEntry => ({ id: 'weekly', enabled: true, daily: '09:00', prompt: '写本周周报', ...over })

/** A host that remembers firings in a Map, which is what the store does in the running host. */
const host = (entries: readonly ScheduleEntry[], bound: { session?: string | null } = {}) => {
  const session = bound.session === undefined ? SESSION : bound.session ?? undefined
  const marks = new Map<string, string>()
  const made: Trigger[] = []
  const value: ScheduleHost = {
    entries: () => entries,
    session: () => session,
    fired: (id, mark) => marks.get(`${id}:${mark}`),
    mark: (id, mark, at) => { marks.set(`${id}:${mark}`, at) },
    receive: trigger => { made.push(trigger) },
  }
  return { schedule: new Schedule(value), made, marks }
}

/** A local time on one fixed day, so the assertions do not depend on when the suite runs. 2026-11-04 is a Wednesday. */
const at = (hour: number, minute = 0) => new Date(2026, 10, 4, hour, minute, 0, 0)

describe('scheduled entries', () => {
  it('fires an entry once when its time arrives, and not again the same day', () => {
    const h = host([entry()])
    expect(h.schedule.fire(at(8, 59))).toEqual([])
    expect(h.schedule.fire(at(9, 0))).toHaveLength(1)
    expect(h.schedule.fire(at(9, 1))).toEqual([])
    expect(h.schedule.fire(at(23, 59))).toEqual([])
    expect(h.made).toHaveLength(1)
  })

  it('fires again the next day', () => {
    const h = host([entry()])
    expect(h.schedule.fire(at(9, 0))).toHaveLength(1)
    expect(h.schedule.fire(new Date(2026, 10, 5, 9, 0, 0, 0))).toHaveLength(1)
    expect(h.made).toHaveLength(2)
  })

  it('leaves a disabled entry alone even when its time has passed', () => {
    const h = host([entry({ enabled: false })])
    expect(h.schedule.fire(at(12, 0))).toEqual([])
    expect(h.made).toEqual([])
  })

  it('fires nothing when no Session is bound, because no Channel could answer', () => {
    const h = host([entry()], { session: null })
    expect(h.schedule.fire(at(12, 0))).toEqual([])
    expect(h.made).toEqual([])
  })

  it('makes a person Trigger on the bound Session, so the reply lands where the request would have', () => {
    const h = host([entry()])
    h.schedule.fire(at(9, 0))
    const [trigger] = h.made
    expect(trigger).toMatchObject({
      source: SOURCE, human: true, addressed: 'direct', text: '写本周周报',
      threads: [sessionThread(SESSION)],
      actor: { source: SOURCE, id: LOCAL_USER },
      channel: { source: SOURCE, thread: `${SOURCE}:${SESSION}`, address: { sessionId: SESSION } },
      meta: { scheduled: 'weekly', mark: day(at(9, 0)), sessionId: SESSION },
    })
    expect(trigger!.id).toMatch(/^[0-9a-f]{32}$/)
  })

  it('reads a time of day and ignores anything else', () => {
    expect(dueAt('09:30', at(1))?.getHours()).toBe(9)
    expect(dueAt('09:30', at(1))?.getMinutes()).toBe(30)
    expect(dueAt('24:00', at(1))).toBeUndefined()
    expect(dueAt('soon', at(1))).toBeUndefined()
  })

  it('names the same Trigger for the same entry and occurrence, so a reread cannot duplicate it', () => {
    const first = scheduledTrigger(entry(), SESSION, at(9, 0), day(at(9, 0)))
    const second = scheduledTrigger(entry(), SESSION, at(9, 0), day(at(9, 0)))
    const tomorrow = scheduledTrigger(entry(), SESSION, new Date(2026, 10, 5, 9, 0, 0, 0), '2026-11-05')
    expect(first.id).toBe(second.id)
    expect(tomorrow.id).not.toBe(first.id)
  })

  it('numbers the weekdays the way a calendar does, so Sunday is 7 and not 0', () => {
    expect(isoDay(new Date(2026, 10, 4))).toBe(3)
    expect(isoDay(new Date(2026, 10, 8))).toBe(7)
  })

  it('fires a weekly entry only on its own weekdays, and only once that day', () => {
    const h = host([entry({ daily: undefined, weekly: { days: [3], at: '09:00' } })])
    expect(h.schedule.fire(at(8, 0))).toEqual([])
    expect(h.schedule.fire(at(9, 0))).toHaveLength(1)
    expect(h.schedule.fire(at(15, 0))).toEqual([])
    expect(h.schedule.fire(new Date(2026, 10, 5, 9, 0, 0, 0))).toEqual([])
    expect(h.schedule.fire(new Date(2026, 10, 11, 9, 0, 0, 0))).toHaveLength(1)
    expect(h.made).toHaveLength(2)
  })

  it('fires an interval entry once per bucket, and again in the next bucket', () => {
    const h = host([entry({ daily: undefined, every: 30 })])
    const start = at(10, 0)
    expect(h.schedule.fire(start)).toHaveLength(1)
    expect(h.schedule.fire(new Date(start.getTime() + 5 * 60_000))).toEqual([])
    expect(h.schedule.fire(new Date(start.getTime() + 30 * 60_000))).toHaveLength(1)
    expect(h.made).toHaveLength(2)
  })

  it('treats an entry without one of the three shapes as never due, rather than guessing', () => {
    expect(occurrence({ id: 'x', enabled: true, prompt: 'p' } as ScheduleEntry, at(12))).toBeUndefined()
  })
})