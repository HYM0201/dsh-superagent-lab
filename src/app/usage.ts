/**
 * What the Tickets recorded about the work they caused: which provider and model ran it, how long it took, how many
 * tokens it spent, and how it ended.
 *
 * Tokens come from what each Assignment recorded for its own launches, read off DSH's usage projection as the difference
 * the launch made (see `tokens.ts`). Only the worker Sessions are behind these numbers: the main Session's assessments and
 * the direct fallback judgement are model calls outside the worker and are deliberately not counted. No price is estimated
 * anywhere here, because a cost nobody measured is not a cost of zero.
 */
import type { Store } from './store.ts'
import { total, type Tokens } from './tokens.ts'

/** The four buckets plus their sum, which is the number a person reads first. */
export type TokensView = Tokens & { total: number }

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
  /** What the Assignments on this line measured; all zero when the host recorded none. */
  tokens: TokensView
}

export interface UsageView {
  /** Whether any Assignment recorded tokens, and what these numbers leave out. */
  recorded: { tokens: boolean; note: string }
  totals: { tickets: number; assignments: number; timeMs: number; completed: number; failed: number }
  /** What every Assignment that measured tokens spent together; all zero when none did. */
  tokens: TokensView
  /** Most wall time first. */
  providers: UsageLine[]
  /** Most wall time first. */
  kinds: { kind: string; tickets: number; timeMs: number; tokens: TokensView }[]
  /** The most recent Tickets that took time, newest first. */
  recent: { id: string; title: string; kind: string; provider: string; model: string; timeMs: number; outcome: string
    tokens: TokensView }[]
}

const RECENT = 10
const FAILED = new Set(['blocked', 'failed', 'dropped'])
/** What these numbers cover, said once so every surface that shows them says the same thing. */
const NOTE = 'Worker Sessions only; the main Session\'s assessments and the direct fallback judgement are not counted, and no cost is estimated.'

const empty = (): TokensView => ({ uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 })

/** Adds one Assignment's measurement into a running total, bucket by bucket. */
const add = (into: TokensView, tokens: Tokens): void => {
  into.uncachedInput += tokens.uncachedInput
  into.output += tokens.output
  into.cacheRead += tokens.cacheRead
  into.cacheWrite += tokens.cacheWrite
  into.total += total(tokens)
}

const span = (from: string | undefined, to: string | undefined, now: number): number => {
  if (!from) return 0
  const start = Date.parse(from)
  const end = to ? Date.parse(to) : now
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : 0
}

const lineKey = (provider: string, model: string, source: string): string => `${provider}\u0000${model}\u0000${source}`

/**
 * Sum what the Tickets recorded, grouped by the provider and model that did the work.
 *
 * An Assignment that recorded no tokens is left out of the token columns rather than counted as zero: it measured
 * nothing, and averaging it in would report a cost per assignment that nobody measured.
 */
export function usageView(store: Pick<Store, 'tickets'>, now = Date.now()): UsageView {
  const lines = new Map<string, UsageLine>()
  const kinds = new Map<string, { kind: string; tickets: number; timeMs: number; tokens: TokensView }>()
  const recent: UsageView['recent'] = []
  const measured = empty()
  let any = false
  const totals = { tickets: 0, assignments: 0, timeMs: 0, completed: 0, failed: 0 }
  for (const ticket of store.tickets.list()) {
    const kind = ticket.taskKind ?? 'ops'
    const ticketTime = span(ticket.createdAt, ticket.ended?.at, now)
    const kindLine = kinds.get(kind) ?? { kind, tickets: 0, timeMs: 0, tokens: empty() }
    kindLine.tickets += 1
    kindLine.timeMs += ticketTime
    kinds.set(kind, kindLine)
    totals.tickets += 1
    let provider = ''
    let model = ''
    const ticketTokens = empty()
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
        source: named?.source ?? 'unknown', assignments: 0, tickets: 0, timeMs: 0, completed: 0, failed: 0, tokens: empty() }
      line.assignments += 1
      line.timeMs += worked
      if (state === 'ready') line.completed += 1
      if (state && FAILED.has(state)) line.failed += 1
      if (!counted.has(key)) { counted.add(key); line.tickets += 1 }
      const spent = assignment.tokens
      if (spent) {
        any = true
        add(line.tokens, spent)
        add(measured, spent)
        add(ticketTokens, spent)
        add(kindLine.tokens, spent)
      }
      lines.set(key, line)
      if (named) { provider = named.provider; model = named.model }
    }
    if (ticketTime > 0 && recent.length < RECENT) {
      recent.push({ id: ticket.id, title: ticket.title, kind, provider, model, timeMs: ticketTime,
        outcome: ticket.ended?.outcome ?? 'open', tokens: ticketTokens })
    }
  }
  return {
    recorded: { tokens: any, note: any ? NOTE
      : `${NOTE} No Assignment here recorded any yet, so the token columns are all zero rather than measured.` },
    totals,
    tokens: measured,
    providers: [...lines.values()].sort((a, b) => b.timeMs - a.timeMs || b.assignments - a.assignments),
    kinds: [...kinds.values()].sort((a, b) => b.timeMs - a.timeMs),
    recent,
  }
}
