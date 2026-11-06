/** Trigger ingestion, thread correlation, subscription fan-out, and evaluation queuing. */
import { key } from './ids.ts'
import { APPROVES } from './tickets.ts'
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
    const replaced = this.corrected(trigger, reached, at)
    const separated = this.separated(trigger, reached)
    for (const [ticketId, { ticket, context: followed }] of reached) {
      this.tickets.addInput(ticket, { id: key('input', ticketId, 'trigger', trigger.id), kind: 'trigger', triggerId: trigger.id, at,
        ...trigger.human ? { human: true } : {}, ...followed ? { context: true } : {} })
    }
    const approved = trigger.human && APPROVES.test(trigger.text ?? '')
      ? [...reached.keys()].filter(ticketId => this.tickets.approve(ticketId, at)) : []
    const fanout = [...reached.keys()], context = fanout.filter(id => reached.get(id)!.context)
    const disposition = { fanout, ...context.length ? { context } : {}, ...replaced.length ? { replaced } : {},
      ...separated.length ? { separated } : {}, ...approved.length ? { approved } : {}, at }
    this.repo.triggers.saveDisposition(trigger.id, disposition)
    if (trigger.human) this.holdOff(trigger, fanout.length)
    // A person's message that no ticket decides, such as one that reached only tickets a person stopped or that follow the
    // Thread for context, and every bot's, goes to Eval.
    if (replaced.length || separated.length || !this.owners(trigger).length) this.queueForEval(trigger)
    for (const ticketId of fanout) this.tickets.wake(ticketId)
    this.emit('trigger.received', { triggerId: trigger.id, threads: trigger.threads.map(threadKey) })
    return 'stored'
  }
  /**
   * Tell a bound Session, the moment its message reaches superagent, that this work is not its own.
   *
   * The Session's own agent starts the same words on its own clock: measured on this host, it ran its first command 20.1
   * seconds after the message, while Eval took 28.0 to decide and the acknowledgement an accept carries arrived at 43.5,
   * 23.3 seconds after that agent had already done the work. Nothing can be earlier than the host reading the message, so
   * this says only what is already true at that instant: either a decision is pending, or a worker already has it.
   *
   * A message Eval ignores gets a line it did not need, which costs one sentence; a message it accepts, or one a Ticket
   * resumes on, no longer gets its work done twice, once by the worker and once by an agent that never heard one existed.
   * @param taken - how many Tickets already have the message; zero means it waits on a decision.
   */
  /**
   * Stop the running Tickets a person's correction replaces, so the corrected request reaches Eval as new work.
   *
   * Only a live Ticket is replaced, and only from a person: a bot's message that opens with the same word is a report
   * about the work, not an instruction to abandon it. The replaced Tickets leave `reached`, so no Input lands on them and
   * the disposition names them under `replaced`.
   */
  /**
   * Whether a person's message replaces running work rather than adding to it: the wording has to read as a correction
   * and the policy has to take this person's message as an explicit request. A guest's remark in a Thread can end only
   * what the panel ends for it, never a ticket it did not start.
   */
  private replaces(trigger: Trigger): boolean {
    if (!trigger.human || !REPLACES.test(trigger.text ?? '')) return false
    const thread = this.repo.threads.get(threadKey(trigger.threads[0]!))
    if (!thread) return false
    const gate = this.options.policy().gate(trigger, thread, [])
    return gate.admissible && gate.strength === 'explicit'
  }

  private corrected(trigger: Trigger, reached: Map<string, { ticket: Ticket; context: boolean }>, at: string): string[] {
    if (!this.replaces(trigger)) return []
    const stopped: string[] = []
    for (const [ticketId, { ticket }] of reached) {
      if (!liveTicket(ticket)) continue
      this.tickets.end(ticketId, 'human', 'stopped', at, CORRECTED)
      reached.delete(ticketId)
      stopped.push(ticketId)
    }
    return stopped
  }
  /**
   * Take a person's separate request off its Thread's running Tickets, so it waits for a decision of its own.
   *
   * The Tickets are left running: this message is not about them, and the work they were given still stands. It leaves
   * `reached`, so no Input lands on them, and the disposition names them under `separated` — the record of the message a
   * running Ticket was deliberately not told about.
   */
  private separated(trigger: Trigger, reached: Map<string, { ticket: Ticket; context: boolean }>): string[] {
    if (!trigger.human || !SEPARATES.test(trigger.text ?? '')) return []
    const names = [...reached.keys()]
    for (const ticketId of names) reached.delete(ticketId)
    return names
  }
  private holdOff(trigger: Trigger, taken: number): void {
    if (!trigger.human) return
    const channel = trigger.channel
    if (!channel) return
    // A bound Session hears from its own agent in the same second, so this line bought nothing there and cost a whole extra
    // turn: measured on this host, one request produced three "已转交" answers, one for the message and one for each line
    // injected into the running turn. Other channels have no agent of their own and still need to be told.
    if (channel.source === 'dsh') return
    this.options.outbox.send({ id: key('hold-off', trigger.id), channel, kind: 'notice', version: 1,
      text: taken ? TAKEN_ON : HOLD_OFF })
  }
}

/**
 * What `holdOff` writes into the Session; the marker is the same one `dsh-channel` puts before every injected line, so an
 * agent reading this sees a note from superagent rather than a person asking for something.
 */
export const HOLD_OFF = '[dsh-superagent] This message is being assessed for a Ticket. Do not act on it yet: the work belongs to '
  + "the Ticket's worker, whose acknowledgement and result arrive here on their own."

/** What a bound Session reads when a Ticket already resumed on its message, so the work is not waiting on a decision. */
export const TAKEN_ON = '[dsh-superagent] A Ticket is already working on this message. Do not act on it: its worker owns '
  + "the work, and its acknowledgement and result arrive here on their own."

/**
 * The opening a person writes to carry on with the Ticket that just finished, matched at the start only.
 *
 * It is the whole difference between "continue" and a new request that happens to mention carrying on, so the match is
 * anchored and short: "keep researching this topic" is new work and must not land on the Ticket that ended before it.
 */
/**
 * The opening a person writes to replace the work rather than add to it, matched at the start only.
 *
 * A running Ticket takes every message on its Threads as an Input, so a correction queued behind the order it corrects:
 * measured on this host, one message asked for a weekly note and the next asked for something else, both reached the same
 * Assignment, and its one reply answered the second while the first was never done. A start this short is what tells the
 * two apart without asking a model: "改为写 B" replaces, "顺便也写 B" adds.
 */
const REPLACES = /^(不要|别做|改成|改为|重做|换一个|撤销|instead\b|scrap\b|redo\b)/i

/**
 * The opening a person writes when the message is a second piece of work, not a note on the first, matched at the start.
 *
 * Without it a Thread has only two outcomes for a second request: queue behind the running Ticket, or — with a correction's
 * wording — end it. Neither is right when the person means "this too, separately", and the marker cannot be inferred from
 * the request's contents: guessing from paths or words silently opens a Ticket nobody asked for. So the person says it, and
 * the words are fixed: a label, a colon, then whatever follows it. The colon is what makes it a label rather than a
 * connective — "另外，导出按钮的文案也要改" is one more instruction on the same job, and a test that sent it as a follow-up
 * caught an earlier version reading it as a separate Ticket.
 */
const SEPARATES = /^(?:另外|另一个|新任务|另开一单|separately|separate task|new task)\s*[:：]/i

/** Why a Ticket ended when a person's correction replaced it, recorded on that Ticket. */
export const CORRECTED = "replaced by a person's correction"

const RESUMES = /^(继续|接着|继续做|接着做|继续改|接着改|continue|carry on)(?:$|[\s,，.。:：])/i
