/** Shared base class and configuration for Engine domain parts. */
import { UserError } from './errors.ts'
import { followupOwners, reached, threadKey } from './model.ts'
import type { Thread, ThreadRef, Ticket, Trigger } from './model.ts'
import type { Assessor, AssessmentOutcome, DomainEvent, DomainEvents, Executor, Outbox, PlanSwitch, Policy, Repositories, SourceScope } from './ports.ts'

export interface EngineOptions {
  repo: Repositories
  policy: () => Policy
  /** Decides whether a Source listens to a trigger; one it does not listen to is stored with a `filtered` disposition. */
  scope: SourceScope
  assessor: Assessor
  executor: Executor
  outbox: Outbox
  prepareTicket?: (ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>) => Ticket
  /** Whether a path is on disk, for checking work that says it wrote a file. Absent, nothing is checked. */
  exists?: (path: string) => boolean
  /**
   * What a worker left in its Ticket directory as structure rather than prose, read when the ticket ends. Absent, or a
   * directory holding no such file, the ticket falls back to reading the names a request spelled out.
   */
  artifacts?: (ticket: Ticket) => WorkerArtifacts | undefined
  /** Whether this Ticket is split into sub-tasks, and who asks for the plan. Absent, every Ticket keeps one worker. */
  plan?: PlanSwitch
  /**
   * How long a Ticket's worker may go without a report before the host ends it and takes its slot back, in milliseconds.
   *
   * A split Ticket has a deadline per item; a Ticket running as one piece of work has none, and silence from it is
   * indistinguishable from slow work until a clock says otherwise. Read for each sweep rather than once, so an operator
   * who changes the timeout does not wait for a restart. Absent, or zero, nothing is ended for silence: the watchdog still
   * calls such a Ticket `suspect`, which is advice for a person rather than an outcome.
   */
  silentWorkerMs?: () => number
  now?: () => string
  emit?: (event: DomainEvent) => void
}

/**
 * What a worker says it did, in a shape the host can check: the file it left its Ticket directory as `report.json`.
 *
 * A worker's prose report cannot be checked at all, so the host can only take it on faith; these fields are the part of a
 * report a machine can hold to. Every field is optional: a worker that did nothing to a file writes none.
 */
export interface WorkerArtifacts {
  /** Paths the work wrote or changed, absolute or relative to the Ticket's directory. */
  changedFiles?: string[]
  /** Commands the work ran, by name, for a reader who wants to know what touched the machine. */
  commands?: string[]
  /** Commands the work ran to check itself, so "it passes" can be read rather than believed. */
  tests?: string[]
  /** What the work deliberately did not do, which a person reads as scope rather than as a failure. */
  skipped?: string[]
}

/**
 * Base class for Intake, Evals, Tickets, Assignments, and Replies providing shared access to repositories, policy, clock, and event emission.
 * Each subclass mutates its own domain aggregates and delegates cross-aggregate changes to sibling parts within the transaction opened by Engine.
 */
export abstract class EnginePart {
  protected readonly repo: Repositories
  constructor(protected readonly options: EngineOptions) { this.repo = options.repo }
  protected now(): string { return this.options.now?.() ?? new Date().toISOString() }
  protected policy(): Policy { return this.options.policy() }
  /** The tickets whose worker decides a person's follow-up: see `followupOwners`. */
  protected owners(trigger: Trigger): string[] {
    const owners = followupOwners(trigger, this.repo)
    return owners
  }
  /** Refuse a main-Session routing of a follow-up a ticket's worker still decides. */
  protected leftToWorkers(trigger: Trigger): void {
    const owners = this.owners(trigger)
    if (owners.length) throw new UserError('workerDecides', { tickets: owners.join(', ') })
  }
  /**
   * Record that a ticket's worker hands back a Trigger that reached the ticket, with why, and queue it for Eval when the
   * ticket decided it and no other ticket still does. One the ticket did not decide, such as a bot's, one a person sent to
   * Eval or one on a Thread it follows for context, went to Eval without it.
   * @returns whether it was queued.
   */
  protected handBack(ticketId: string, trigger: Trigger, reason: string): boolean {
    const decided = this.owners(trigger).includes(ticketId)
    const disposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const handbacks = [...disposition.handbacks ?? [], { ticketId, reason, at: this.now() }]
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, handbacks })
    return decided && !this.owners(trigger).length && this.queueForEval(trigger)
  }
  /** Record that a ticket's worker took a person's message up as within the ticket, by acknowledging or answering it. */
  protected takeUp(ticketId: string, triggerId: string): void {
    const disposition = this.repo.triggers.disposition(triggerId)
    if (disposition && !disposition.acked?.includes(ticketId)) {
      this.repo.triggers.saveDisposition(triggerId, { ...disposition, acked: [...disposition.acked ?? [], ticketId] })
    }
  }
  /** Queue a Trigger on its primary Thread for the next Eval, unless it waits there already or an Eval holds it. */
  protected queueForEval(trigger: Trigger): boolean {
    const primary = this.thread(trigger.threads[0]!)
    if (primary.pending.includes(trigger.id) || primary.evaluating?.triggerIds.includes(trigger.id)) return false
    primary.pending.push(trigger.id)
    this.repo.threads.save(primary)
    return true
  }
  protected emit<K extends keyof DomainEvents>(type: K, data: DomainEvents[K]): void {
    this.options.emit?.({ type, at: this.now(), data } as DomainEvent)
  }
  protected require(ticketId: string): Ticket { const ticket = this.repo.tickets.get(ticketId); if (!ticket) throw new UserError('unknownTicket'); return ticket }
  /** Returns the stored Thread or an unsaved empty Thread aggregate. */
  protected thread(ref: ThreadRef): Thread {
    const k = threadKey(ref)
    return this.repo.threads.get(k) ?? { key: k, ref: { source: ref.source, id: ref.id }, createdAt: this.now(), subscriptions: [], correlated: [], pending: [], meta: {} }
  }
  protected ticketsOnThread(thread: Thread): Ticket[] {
    return thread.subscriptions.flatMap(id => { const ticket = this.repo.tickets.get(id); return ticket ? [ticket] : [] })
  }
  protected source(ticket: Ticket): Trigger | undefined { return this.repo.triggers.get(ticket.origin.triggerId) }
  protected reaches(ticket: Ticket, trigger: Trigger, context = true): boolean {
    return reached(ticket, trigger, k => this.repo.threads.get(k), context)
  }
}
