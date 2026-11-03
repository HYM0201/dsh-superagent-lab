/** Trigger ingestion, thread correlation, subscription fan-out, and evaluation queuing. */
import { key } from './ids.ts'
import { isoTime, liveTicket, threadKey } from './model.ts'
import type { Ticket, Trigger } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Tickets } from './tickets.ts'

export type ReceiveResult = 'stored' | 'duplicate' | 'filtered'

/**
 * Ingests incoming triggers from Sources, deduplicating and filtering them against SourceScope before recording thread correlations.
 * Fans listened triggers out to subscribed tickets via Tickets and queues for Eval, on its primary thread, every trigger no
 * ticket's worker decides (see `followupOwners`).
 * Engine delegates trigger reception to this part.
 */
export class Intake extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }

  receive(received: Trigger): ReceiveResult {
    // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
    const trigger = { ...received, at: isoTime(received.at) }
    if (!trigger.threads.length) throw new Error('A trigger must belong to at least one thread')
    if (this.repo.triggers.get(trigger.id)) return 'duplicate'
    const at = this.now()
    const filter = this.options.scope.scope(trigger)
    if (!filter.listened) {
      this.repo.triggers.save(trigger); this.repo.triggers.saveDisposition(trigger.id, { filtered: { code: filter.reason }, fanout: [], at })
      return 'filtered'
    }
    this.repo.triggers.save(trigger)
    const keys = trigger.threads.map(threadKey)
    // Track reached tickets and whether they were reached only via context threads (a ticket's own thread makes `context` false).
    const reached = new Map<string, { ticket: Ticket; context: boolean }>()
    for (const ref of trigger.threads) {
      const thread = this.thread(ref)
      if (!thread.lastAt || trigger.at > thread.lastAt) thread.lastAt = trigger.at
      thread.correlated = [...new Set([...thread.correlated, ...keys.filter(other => other !== thread.key)])]
      for (const ticketId of thread.subscriptions) {
        const ticket = this.repo.tickets.get(ticketId)
        const followed = !!thread.context?.includes(ticketId)
        // An ended ticket resumes only when the person asks it to. Every human message used to resume it, so a message
        // about something else landed on the work that had just finished: measured on this host, "create ok2.txt" was
        // handed to a Ticket that ended the day before, no new Ticket was created, and what got written came from that
        // old mandate. The wording must start the message, because a request that only mentions carrying on, such as
        // "keep researching this topic", is new work and belongs to a new Ticket.
        const resumes = trigger.human && ticket?.ended?.by !== 'human' && !followed && RESUMES.test(trigger.text ?? '')
        if (!ticket || (!liveTicket(ticket) && !resumes)) continue
        reached.set(ticketId, { ticket, context: followed && (reached.get(ticketId)?.context ?? true) })
      }
      this.repo.threads.save(thread)
    }
    for (const [ticketId, { ticket, context: followed }] of reached) {
      this.tickets.addInput(ticket, { id: key('input', ticketId, 'trigger', trigger.id), kind: 'trigger', triggerId: trigger.id, at,
        ...trigger.human ? { human: true } : {}, ...followed ? { context: true } : {} })
    }
    const fanout = [...reached.keys()], context = fanout.filter(id => reached.get(id)!.context)
    const disposition = { fanout, ...context.length ? { context } : {}, at }
    this.repo.triggers.saveDisposition(trigger.id, disposition)
    // A person's message that no ticket decides, such as one that reached only tickets a person stopped or that follow the
    // Thread for context, and every bot's, goes to Eval.
    if (!this.owners(trigger).length) {
      this.holdOff(trigger)
      this.queueForEval(trigger)
    }
    for (const ticketId of fanout) this.tickets.wake(ticketId)
    this.emit('trigger.received', { triggerId: trigger.id, threads: trigger.threads.map(threadKey) })
    return 'stored'
  }
  /**
   * Tell a bound Session, the moment its message goes to Eval, that superagent is deciding it.
   *
   * The Session's own agent starts the same words on its own clock: measured on this host, it ran its first command 20.1
   * seconds after the message while Eval took 28.0 to decide, so even the acknowledgement an accept carries, which the
   * ticket queues as early as it can, arrived 23.3 seconds after that agent had already done the work. Nothing earlier
   * than Eval can know the outcome, so this says only what is already true at that instant: a decision is pending.
   *
   * A message Eval ignores gets a line it did not need, which costs one sentence; a message it accepts no longer gets its
   * work done twice, once by the worker and once by an agent that never heard a worker existed.
   */
  private holdOff(trigger: Trigger): void {
    if (!trigger.human) return
    const channel = trigger.channel
    if (!channel) return
    this.options.outbox.send({ id: key('hold-off', trigger.id), channel, kind: 'notice', text: HOLD_OFF })
  }
}

/**
 * What `holdOff` writes into the Session; the marker is the same one `dsh-channel` puts before every injected line, so an
 * agent reading this sees a note from superagent rather than a person asking for something.
 */
export const HOLD_OFF = '[dsh-superagent] This message is being assessed for a Ticket. Do not act on it yet: the work belongs to '
  + "the Ticket's worker, whose acknowledgement and result arrive here on their own."

/**
 * The opening a person writes to carry on with the Ticket that just finished, matched at the start only.
 *
 * It is the whole difference between "continue" and a new request that happens to mention carrying on, so the match is
 * anchored and short: "keep researching this topic" is new work and must not land on the Ticket that ended before it.
 */
const RESUMES = /^(继续|接着|继续做|接着做|继续改|接着改|continue|carry on)(?:$|[\s,，.。:：])/i
