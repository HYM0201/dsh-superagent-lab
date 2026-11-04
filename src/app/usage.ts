/**
 * What the Tickets recorded about the work they caused: which provider and model ran it, how long it took, and how it
 * ended. The store keeps no per-call token counts, so this view says so instead of estimating them.
 */
import type { Store } from './store.ts'

export interface UsageLine {
  provider: string
  model: string
  /** `route` when the configured route for the ticket's kind chose it, `main` when the fallback did. */
  source: 'route' | 'main' | 'unknown'
  assignments: number
  tickets: number
  timeMs: number
  completed: number
  failed: number
}

export interface UsageView {
  /** Tokens are not recorded anywhere in the store; this says so rather than implying a number. */
  recorded: { tokens: false; note: string }
  totals: { tickets: number; assignments: number; timeMs: number; completed: number; failed: number }
  /** Most wall time first. */
  providers: UsageLine[]
  /** Most wall time first. */
  kinds: { kind: string; tickets: number; timeMs: number }[]
  /** The most recent Tickets that took time, newest first. */
  recent: { id: string; title: string; kind: string; provider: string; model: string; timeMs: number; outcome: string }[]
}

const RECENT = 10
const FAILED = new Set(['blocked', 'failed', 'dropped'])

const span = (from: string | undefined, to: string | undefined, now: number): number => {
  if (!from) return 0
  const start = Date.parse(from)
  const end = to ? Date.parse(to) : now
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : 0
}

const lineKey = (provider: string, model: string, source: string): string => `${provider}\u0000${model}\u0000${source}`

/** Sum what the Tickets recorded, grouped by the provider and model that did the work. */
export function usageView(store: Pick<Store, 'tickets'>, now = Date.now()): UsageView {
  const lines = new Map<string, UsageLine>()
  const kinds = new Map<string, { kind: string; tickets: number; timeMs: number }>()
  const recent: UsageView['recent'] = []
  const totals = { tickets: 0, assignments: 0, timeMs: 0, completed: 0, failed: 0 }
  for (const ticket of store.tickets.list()) {
    const kind = ticket.taskKind ?? 'ops'
    const ticketTime = span(ticket.createdAt, ticket.ended?.at, now)
    const kindLine = kinds.get(kind) ?? { kind, tickets: 0, timeMs: 0 }
    kindLine.tickets += 1
    kindLine.timeMs += ticketTime
    kinds.set(kind, kindLine)
    totals.tickets += 1
    let provider = ''
    let model = ''
    const counted = new Set<string>()
    for (const assignment of ticket.assignments) {
      const worked = span(assignment.startedAt, assignment.endedAt, now)
      const state = assignment.report?.state
      totals.assignments += 1
      totals.timeMs += worked
      if (state === 'ready') totals.completed += 1
      if (state && FAILED.has(state)) totals.failed += 1
      const named = assignment.model
      const key = lineKey(named?.provider ?? '', named?.model ?? '', named?.source ?? 'unknown')
      const line = lines.get(key) ?? { provider: named?.provider ?? '', model: named?.model ?? '',
        source: named?.source ?? 'unknown', assignments: 0, tickets: 0, timeMs: 0, completed: 0, failed: 0 }
      line.assignments += 1
      line.timeMs += worked
      if (state === 'ready') line.completed += 1
      if (state && FAILED.has(state)) line.failed += 1
      if (!counted.has(key)) { counted.add(key); line.tickets += 1 }
      lines.set(key, line)
      if (named) { provider = named.provider; model = named.model }
    }
    if (ticketTime > 0 && recent.length < RECENT) {
      recent.push({ id: ticket.id, title: ticket.title, kind, provider, model, timeMs: ticketTime,
        outcome: ticket.ended?.outcome ?? 'open' })
    }
  }
  return {
    recorded: { tokens: false,
      note: 'The store keeps no per-call token counts. These numbers are assignments and wall time, which is what the Tickets recorded.' },
    totals,
    providers: [...lines.values()].sort((a, b) => b.timeMs - a.timeMs || b.assignments - a.assignments),
    kinds: [...kinds.values()].sort((a, b) => b.timeMs - a.timeMs),
    recent,
  }
}