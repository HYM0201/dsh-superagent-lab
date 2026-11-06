/**
 * One screen for one Ticket: why it exists, what judged it, what it ran, and what it said.
 *
 * Every fact behind a Ticket is already stored, but it is spread over four tables and each has its own reader: the
 * message that asked, the record of what its Source did with that message, the Decision with the Policy version it was
 * judged under, and the Assignments with their reports and what each measured. Answering "why did this happen" meant
 * reading those four in that order by hand, and an answer assembled by hand can be assembled differently next time.
 *
 * What this leaves out is as deliberate as what it carries: a layer nothing produced is absent rather than empty, and an
 * Assignment whose cost nobody measured carries no number instead of a zero.
 */
import type { Reason } from '../../core/reasons.ts'
import { preview } from './text.ts'
import { decisionView, snapshot, triggerView, type Snapshot } from './records.ts'

/** How much of a report or a message a person reads before the opening stands for the whole of it. */
const SUMMARY_LENGTH = 400

/** A message the Ticket sent, as its receipt records it. */
interface MessageView {
  id: string
  kind: 'acknowledgement' | 'reply' | 'notice'
  status: 'pending' | 'sent' | 'dropped'
  /** Which writing of this message this is; a Channel that can edit replaces what it wrote for the earlier one. */
  version: number
  /** What the Channel got back, which is what a later version edits instead of appending. */
  ref?: string
  preview: string
  dropped?: { at: string; reason: string }
}

/** One Assignment: when it ran, what it measured, and how it ended. */
interface AssignmentView {
  id: string
  state: string
  createdAt: string
  startedAt?: string
  endedAt?: string
  endedReason?: string
  /** `route` when the configured route chose this model, `main` when every candidate was unreachable. */
  model?: { provider: string; model: string; source: 'route' | 'main' }
  /** What this Assignment's own launches measured; absent means nobody measured it, never zero. */
  tokens?: { uncachedInput: number; output: number; cacheRead: number; cacheWrite: number }
  report?: { state: string; summary: string }
}

/** The layers of one Ticket's history, each present only when something produced it. */
export interface TicketExplainView {
  ticket: { id: string; title: string; outcome: string; createdAt: string; endedAt?: string; endedBy?: string }
  /** The message that asked, as its Source recorded it. */
  trigger?: ReturnType<typeof triggerView>
  /** What the Ticket's Source did with that message before the domain saw it. */
  disposition?: {
    /** Why the Source dropped it before the domain saw it, when it did. */
    filtered?: Reason
    evaluated?: string
    decided?: string
    fannedOut?: string[]
    approved?: string[]
    separated?: string[]
    requeued?: true
    handbacks?: { ticketId: string; reason: string; at: string }[]
    acked?: string[]
    at: string
  }
  /** What judged the request, with the Policy version it was judged under. */
  decision?: ReturnType<typeof decisionView>
  /** What the Ticket ran, oldest first. */
  assignments: AssignmentView[]
  /** What the Ticket wrote back, oldest first. */
  messages: MessageView[]
  /** Whether any Assignment measured what it spent; a Ticket with none says so instead of showing zeros. */
  measured: boolean
}

/**
 * The Decision that judged the Trigger a Ticket came from: the one the Ticket records, else the latest that names it.
 *
 * A Ticket records the Decision that created it, and that is normally the one to read. The fallback covers a Ticket whose
 * Decision was replaced when the Policy changed, where the current judgement is the later one. It asks for the Decisions
 * that named this Trigger, not for the newest ones in the store: the newest fifty say nothing about a particular Ticket,
 * and a store with more than that would answer the fallback with nothing at all.
 */
export const judging = (view: Snapshot, triggerId: string, decisionId: string) =>
  view.store.decisions.get(decisionId) ?? view.store.read.decisionsOfTrigger(triggerId).at(0)

/** Builds the one-screen explanation of `id`, or `undefined` when no Ticket has that id. */
export function ticketExplain(host: Parameters<typeof snapshot>[0], id: string): TicketExplainView | undefined {
  const view = snapshot(host)
  const { store } = view
  const ticket = store.tickets.get(id)
  if (!ticket) return undefined
  const origin = ticket.origin.triggerId
  const trigger = store.triggers.get(origin)
  const disposition = store.triggers.disposition(origin)
  const decision = judging(view, origin, ticket.decisionId)
  const receipts = store.read.explainParts(id)
  return {
    ticket: { id: ticket.id, title: ticket.title, outcome: ticket.ended?.outcome ?? 'open', createdAt: ticket.createdAt,
      ...ticket.ended?.at ? { endedAt: ticket.ended.at } : {}, ...ticket.ended?.by ? { endedBy: ticket.ended.by } : {} },
    ...trigger ? { trigger: triggerView(view, trigger) } : {},
    ...disposition ? { disposition: {
      ...disposition.filtered ? { filtered: disposition.filtered } : {},
      ...disposition.evalId ? { evaluated: disposition.evalId } : {},
      ...disposition.decisionId ? { decided: disposition.decisionId } : {},
      ...disposition.fanout?.length ? { fannedOut: disposition.fanout } : {},
      ...disposition.approved?.length ? { approved: disposition.approved } : {},
      ...disposition.separated?.length ? { separated: disposition.separated } : {},
      ...disposition.requeued ? { requeued: true as const } : {},
      ...disposition.handbacks?.length ? { handbacks: disposition.handbacks } : {},
      ...disposition.acked?.length ? { acked: disposition.acked } : {},
      at: disposition.at } } : {},
    ...decision ? { decision: decisionView(view, decision) } : {},
    assignments: ticket.assignments.map(assignment => ({
      id: assignment.id, state: assignment.state, createdAt: assignment.createdAt,
      ...assignment.startedAt ? { startedAt: assignment.startedAt } : {},
      ...assignment.endedAt ? { endedAt: assignment.endedAt } : {},
      ...assignment.endedReason ? { endedReason: assignment.endedReason } : {},
      ...assignment.model ? { model: assignment.model } : {},
      ...assignment.tokens ? { tokens: assignment.tokens } : {},
      ...assignment.report ? { report: { state: assignment.report.state,
        summary: preview(assignment.report.summary, SUMMARY_LENGTH) } } : {} })),
    messages: receipts.map(receipt => ({ id: receipt.id, kind: receipt.kind, status: receipt.status,
      version: receipt.version ?? 1, ...receipt.ref ? { ref: receipt.ref } : {},
      preview: preview(receipt.text), ...receipt.dropped ? { dropped: receipt.dropped } : {} })),
    measured: ticket.assignments.some(assignment => assignment.tokens),
  }
}
