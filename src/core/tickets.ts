/** Tickets: their lifecycle from an accept to their end, their Subscriptions and their Inputs. */
import { isAbsolute, join } from 'node:path'
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, latestReport, liveTicket, readUntil, runningAssignment, settled, threadKey, waitsForPerson } from './model.ts'
import type { Assignment, ChannelRef, Evaluation, Follow, Mandate, PolicyEffect, ThreadRef, Ticket, TicketEndBy, TicketInput, TicketOutcome,
  TicketRefusal, Trigger, TriggerDisposition } from './model.ts'
import type { AssessmentOutcome } from './ports.ts'
import { blockDependents, failSubtask, finishSubtask, planExpired, ready, settlePlan, settledPlan, startSubtask, subtaskExpired, type PlanRun, type Subtask } from './plan.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { canRetry } from './stage.ts'

/**
 * Wording that asks for something a person would rather approve first: deleting a tree, discarding uncommitted work,
 * formatting a volume, dropping a database. It is matched against what the request says, never against a worker's plan.
 */
const DESTRUCTIVE = /\brm\s+-[a-z]*[rf]|\bdel\s+\/[a-z]*[sq]|\bremove-item\b[^\n]*-(recurse|force)|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*[fd]|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|\bformat\s+[a-zA-Z]:/i

/** The wording a person answers with to start work the host held for approval. */
export const APPROVES = /^(批准|同意|批准执行|确认执行|approve|approved|go ahead|proceed)/i

/** The wording in 	ext that held a Ticket for approval, or undefined when nothing there looks destructive. */
export function destructive(text: string): string | undefined {
  return DESTRUCTIVE.exec(text)?.[0].trim()
}

const sameChannel = (a: ChannelRef, b: ChannelRef): boolean => JSON.stringify(a) === JSON.stringify(b)
/** A timestamp in milliseconds; one that cannot be read is read as "long ago", so a broken record still expires. */
const moment = (value: string | undefined): number => {
  const ms = value === undefined ? Number.NaN : Date.parse(value)
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
}
/** Whether an Input is a message no person wrote, such as CI's, a bot's, or the main Session's note. */
export const automatic = (input: TicketInput | undefined): boolean => input?.kind === 'note' || (input?.kind === 'trigger' && !input.human)
/**
 * Whether a ticket's worker read a Trigger Input before `until`, its latest report or turn end: its Session took the message
 * into a step before then. One delivered before reads were recorded counts as read once it reached the worker by then.
 */
const readBefore = (input: Extract<TicketInput, { kind: 'trigger' }>, until: string): boolean => input.readAt === undefined
  ? (input.deliveredAt && input.deliveredAt > input.at ? input.deliveredAt : input.at) <= until : !!input.readAt && input.readAt < until
const STATUS_REQUEST = 'Report the current ticket status with orchestrator_report. This is a status-only request: do not resume implementation or perform external actions.'
/**
 * Words that ask work to put a file somewhere. A ticket that only answers a question produces none, and is not checked:
 * measured on this host, a ticket ended `completed` whose reply said one of its two items had not been reported, and the
 * file it named was never written — nothing in the record said so, because a report is the worker's own account.
 */
const CREATES = /建|创建|写|生成|保存|新建|create|write|generate|save/i
/** An absolute path in a request, Windows or POSIX. */
const ABSOLUTE_PATH = /(?:[A-Za-z]:\\|\/)[^\s"'，。；、）)]+/g
/** A file name with an extension: what a request that creates a file names. */
const NAMED_FILE = /[\w.-]+\.(?:md|txt|json|ts|js|tsx|jsx|py|ya?ml|csv|html|css|log|ps1|sh|pdf)\b/g
/**
 * How many times a person's later message may resume one Ticket before the next message starts new work instead.
 * Chosen for a single piece of work that takes several rounds of review; a Ticket past it is a conversation, and a
 * conversation belongs to Eval, where a new request becomes a new Ticket.
 *
 * Counted as handovers, not as Assignments: a host that restarts, or a person pressing retry, launches the same piece
 * of work again and does not make it a different piece of work. Measured on this host, one Ticket had seventeen
 * Assignments of which only seven were a person's messages.
 */
const MAX_HANDOVERS = 10

/**
 * How many times the host may put one Ticket's work back on its feet — a restart after a crash, or a person pressing
 * retry — before the Ticket stops being retried and lets its messages go. This exists so that "a crash does not spend
 * the handover budget" cannot become "a Ticket that crashes forever is retried forever".
 */
const MAX_RECOVERIES = 30

/** How many of a Ticket's Assignments a person's later message asked for: each of them is one handover. */
const handovers = (ticket: Ticket): number => ticket.inputs.filter(input => input.kind === 'resumed').length

/**
 * How many of a Ticket's Assignments the host or a person's retry started rather than a handover: everything except the
 * Assignment the accept created and the ones a handover created.
 */
const recoveries = (ticket: Ticket): number => Math.max(0, ticket.assignments.length - handovers(ticket) - 1)

/**
 * Manages each ticket's lifecycle: creates the ticket for an accept decision with its Mandate, Subscriptions, and first
 * Assignment, binds and attaches Threads, adds Inputs, resumes, retries, restarts, and ends tickets, and drops Subscriptions.
 * Coordinates with Replies for the acknowledgement an accept carries and with Executor to start, deliver to, and stop assignments.
 * Intake, Evals, Assignments, and Engine delegate ticket and subscription mutations here.
 */
export class Tickets extends EnginePart {
  constructor(options: EngineOptions, private readonly replies: Replies) { super(options) }

  /**
   * Create the ticket an accept decided, under `mandate`, with the Channels and Threads of the Eval's Triggers, its first
   * Assignment, and the acknowledgement the accept carries, and queue its launch. Its origin is the admissible Trigger that
   * gave the Eval its strength, or the Eval's last Trigger for an Eval recorded before `primary` existed.
   */
  create(id: string, decisionId: string, mandate: Mandate, evaluation: Pick<Evaluation, 'triggerIds' | 'primary'>,
    outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, at: string): void {
    const { triggerIds } = evaluation
    // Fall back to the last trigger for Evals recorded before `primary` existed.
    const primary = this.repo.triggers.get(evaluation.primary ?? triggerIds.at(-1)!)
    const origin = { triggerId: primary?.id ?? triggerIds[0]!, triggerIds }
    let ticket: Ticket = { id, title: outcome.title, decisionId, mandate, channels: [], assignments: [], inputs: [], undelivered: [],
      createdAt: at, updatedAt: at, origin, ...(outcome.taskKind ? { taskKind: outcome.taskKind } : {}) }
    for (const triggerId of triggerIds) {
      const channel = this.repo.triggers.get(triggerId)?.channel
      if (channel && !ticket.channels.some(item => sameChannel(item, channel))) ticket.channels.push(channel)
    }
    ticket = this.options.prepareTicket?.(ticket, outcome) ?? ticket
    const assignment = this.newAssignment(ticket)
    this.repo.tickets.save(ticket)
    for (const triggerId of triggerIds) for (const ref of this.repo.triggers.get(triggerId)?.threads ?? []) this.subscribe(id, ref)
    if (outcome.acknowledgement && primary) this.replies.acknowledgeAccepted(id, primary, outcome.acknowledgement)
    // Work that reads as destructive waits for a person: a worker that starts anyway has already done the damage, and
    // the request itself is the only thing available before the first command runs.
    const risk = primary?.human ? destructive(this.requestText(ticket)) : undefined
    if (risk && primary) {
      this.hold(ticket, risk, primary.id, at)
      this.emit('ticket.created', { ticketId: id, decisionId, strength: mandate.strength })
      return
    }
    // A host that splits work asks for the plan here and starts nobody: the sub-tasks start as their dependencies allow,
    // and the Ticket's own worker never runs. An unfinished or refused plan is handled by `planReady` / `planFailed`.
    if (this.options.plan?.wanted(ticket)) {
      this.options.plan.request(ticket, id)
      this.emit('ticket.created', { ticketId: id, decisionId, strength: mandate.strength })
      return
    }
    this.launch(this.require(id), assignment)
    this.emit('ticket.created', { ticketId: id, decisionId, strength: mandate.strength })
  }

  /**
   * Starts one assignment, on a Session of its own when it runs a sub-task.
   *
   * The single place that decides this, so every path that starts work — an accept, an approval, a wake, a retry, a
   * resume — inherits it rather than repeating the choice.
   */
  private launch(ticket: Ticket, assignment: Assignment): void {
    if (assignment.subtask && this.options.executor.startSubtask) {
      this.options.executor.startSubtask(ticket, assignment)
      return
    }
    this.options.executor.start(ticket, assignment)
  }

  /**
   * Records the plan a host produced for this Ticket, and starts whatever can start now.
   *
   * Everything is re-read inside: a plan can arrive after the person stopped the Ticket, or after a second plan was
   * already accepted, and neither may start a worker.
   */
  planReady(ticketId: string, plan: PlanRun, at = this.now()): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    if (ticket.plans?.some(item => item.id === plan.id)) return
    ticket.plans = [...ticket.plans ?? [], { ...plan, createdAt: plan.createdAt || at, updatedAt: at }]
    this.repo.tickets.save(ticket)
    this.pumpPlan(ticket, at)
  }

  /**
   * Runs the Ticket as one piece of work when its plan could not be produced.
   *
   * A plan is an optimisation, not a precondition: splitting one request into items is meant to let several workers run
   * at once, and a request that cannot be split is still a request a single worker can do. Ending the Ticket instead loses
   * work nobody refused — measured, one accepted request disappeared this way when the planning call answered with nothing
   * twice, leaving a person with an acknowledgement and no result.
   *
   * The Assignment the accept created is still pending and has never run, so it is launched as it stands. The reason is kept
   * in the Ticket's Inputs, where the worker reads it, so it knows the request was meant to be split and why it was not.
   */
  planFailed(ticketId: string, reason: string, at = this.now()): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) return
    const pending = latestAssignment(ticket)
    // Nothing pending means a plan round was asked for after work had already started, so there is no single worker to
    // fall back to and the reason is all that is left to record.
    if (!pending || pending.state !== 'pending') {
      this.end(ticketId, 'executor', 'dropped', at, reason)
      return
    }
    const note: TicketInput = { id: key('input', ticket.id, 'plan-failed', at), kind: 'text', at,
      text: `The request could not be split into items (${reason}), so it is being done as one piece of work.` }
    ticket.inputs = [...ticket.inputs, note]
    this.repo.tickets.save(ticket)
    this.launch(ticket, pending)
  }

  /**
   * The plan a live Ticket is running, which is the last one that has not been settled or stopped.
   *
   * Read from `state` rather than from `settledPlan`, because a round whose items have all settled still has to end the
   * Ticket: the round is over when `settlePlan` says so, not when the last item reports.
   */
  private runningPlan(ticket: Ticket): PlanRun | undefined {
    return [...ticket.plans ?? []].reverse().find(plan => plan.state === 'running')
  }

  /** Starts every sub-task whose dependencies are done, and settles the Ticket once nothing is left to wait for. */
  private pumpPlan(ticket: Ticket, at: string): void {
    const plan = this.runningPlan(ticket)
    if (!plan) return
    for (const task of ready(plan)) {
      const assignment = this.newAssignment(ticket)
      assignment.subtask = { planId: plan.id, subtaskId: task.id }
      startSubtask(plan, task.id, assignment.id, at)
      this.repo.tickets.save(ticket)
      this.launch(ticket, assignment)
    }
    this.settleIfDone(ticket, plan, at)
  }

  /**
   * Records what a sub-task's worker reported: done, failed, or skipped behind a failure, then starts what that unblocks.
   *
   * `ready` is the only state that counts as success. A `blocked` or `dropped` report is a failure here even though the
   * worker stayed alive, because the plan cannot move past it.
   */
  subtaskReported(ticketId: string, assignment: Assignment, state: string, summary: string, at = this.now()): void {
    const ticket = this.require(ticketId)
    const target = assignment.subtask
    const plan = ticket.plans?.find(item => item.id === target?.planId)
    if (!target || !plan) return
    // The Assignment handed in is the caller's copy, which the caller saved before this call. Writing the ending onto
    // that copy and saving the Ticket again would store a Ticket whose Assignments array still holds the copy taken
    // before the report, so the item stays `running` for ever and a failed one loses its reason. The stored one is the
    // one a reader sees, so the ending goes there.
    const stored = ticket.assignments.find(item => item.id === assignment.id) ?? assignment
    // Only an ending ends the Assignment: a progress report leaves it running, so the same worker can report again.
    const ending = state === 'ready' || state === 'failed' || state === 'blocked' || state === 'dropped'
    if (ending) { stored.state = 'ended'; stored.endedAt = at }
    if (state === 'ready') {
      finishSubtask(plan, target.subtaskId, { state, summary, at }, at)
    } else if (state === 'failed' || state === 'blocked' || state === 'dropped') {
      const reason = summary || `its worker reported ${state}`
      stored.endedReason = reason
      failSubtask(plan, target.subtaskId, reason, at)
      blockDependents(plan, target.subtaskId, reason)
    } else {
      // A waiting report is progress, not an ending: keep the sub-task running and wait for the next one.
      this.repo.tickets.save(ticket)
      return
    }
    plan.updatedAt = at
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.pumpPlan(ticket, at)
  }

  /**
   * Says in one line what each item of a split round did.
   *
   * The closing reply speaks for whichever worker reported last, which for a plan is one item out of several; this is
   * the only place a person can see the whole round without opening every directory.
   */
  private summarizePlan(ticket: Ticket, plan: PlanRun): void {
    const origin = this.repo.triggers.get(ticket.origin.triggerId)
    const trigger = [...this.triggersOf(ticket), ...origin ? [origin] : []].find(candidate => candidate.human && candidate.channel)
    if (!trigger?.channel) return
    const lines = plan.subtasks.map(task => `${task.id} ${task.state}`).join(', ')
    this.options.outbox.send({
      id: key('notice', ticket.id, plan.id, 'plan'),
      channel: trigger.channel,
      kind: 'notice',
      ticketId: ticket.id,
      version: 1,
      text: `[dsh-superagent] This Ticket ran as ${plan.subtasks.length} items: ${lines}. Each item reports in its own directory.`
    })
  }
  /**
   * Fails the items whose worker went silent, and the round that ran past its own deadline.
   *
   * Without this a plan waits forever on an item nobody is working on: the item has an Assignment, the Assignment has a
   * Session, and silence from that Session is indistinguishable from slow work until a clock says otherwise.
   */
  expirePlans(at = this.now()): string[] {
    const expired: string[] = []
    for (const ticket of this.repo.tickets.open()) {
      const plan = this.runningPlan(ticket)
      if (!plan) continue
      // A plan stamped later than the clock means the two disagree, not that a round is over: leave it to the round itself.
      if (Date.parse(plan.createdAt) > Date.parse(at)) continue
      let changed = false
      const released: Assignment[] = []
      for (const task of [...plan.subtasks]) {
        if (task.state !== 'running' || !subtaskExpired(plan, task, at)) continue
        const why = 'its worker did not report in time'
        failSubtask(plan, task.id, why, at)
        blockDependents(plan, task.id, why)
        const assignment = this.runningItem(ticket, task)
        if (assignment) {
          assignment.state = 'ended'
          assignment.endedAt = at
          assignment.endedReason = why
          released.push(assignment)
        }
        changed = true
      }
      if (planExpired(plan, at) && !settledPlan(plan)) {
        for (const task of plan.subtasks) {
          if (task.state !== 'waiting' && task.state !== 'running') continue
          const why = 'the round ran past its deadline'
          failSubtask(plan, task.id, why, at)
          const assignment = this.runningItem(ticket, task)
          if (assignment) {
            assignment.state = 'ended'
            assignment.endedAt = at
            assignment.endedReason = why
            released.push(assignment)
          }
        }
        changed = true
      }
      if (!changed) continue
      plan.updatedAt = at
      this.repo.tickets.save(ticket)
      this.pumpPlan(ticket, at)
      // An item that failed is not an item that stopped. The report settles the round, but the Session behind it is still
      // counted as running and still holds one of the few worker slots, so the next Ticket queues behind work nobody is
      // doing. `end()` releases what it ends; an item the clock ended has to be released the same way.
      const stored = this.require(ticket.id)
      for (const assignment of released) this.options.executor.stop(stored, assignment, assignment.endedReason ?? 'its worker did not report in time')
      expired.push(ticket.id)
    }
    return expired
  }
  /** The Assignment a running sub-task of `plan` occupies, which the clock may have to end on its behalf. */
  private runningItem(ticket: Ticket, task: Subtask): Assignment | undefined {
    return ticket.assignments.find(item => item.subtask?.subtaskId === task.id && item.state === 'running')
  }
  /**
   * Ends the single worker of a Ticket that went silent, and releases it.
   *
   * A split round has its own deadlines per item; a Ticket that was never split has none, so a worker that stops answering
   * leaves it open for ever: the watchdog calls it `suspect` and says so, but a diagnosis is advice for a person and the
   * slot stays taken until someone reads the notice. `silentWorkerMs` is how long silence is allowed to last.
   */
  expireSilentWorkers(at = this.now(), timeoutMs = this.options.silentWorkerMs?.()): string[] {
    if (timeoutMs === undefined || timeoutMs <= 0) return []
    const expired: string[] = []
    for (const ticket of this.repo.tickets.open()) {
      if (this.runningPlan(ticket)) continue
      const assignment = runningAssignment(ticket)
      if (!assignment) continue
      // A worker that asked for a person is not silent, it is waiting; its report is the answer somebody still owes.
      if (waitsForPerson(ticket)) continue
      // A record whose times cannot be read is read as long silent, so it expires rather than living for ever.
      const last = Math.max(moment(assignment.startedAt ?? assignment.createdAt), moment(readUntil(ticket)))
      if (moment(at) - last < timeoutMs) continue
      const why = 'its worker did not report in time'
      assignment.state = 'ended'
      assignment.endedAt = at
      assignment.endedReason = why
      this.repo.tickets.save(ticket)
      this.end(ticket.id, 'executor', 'dropped', at, why)
      this.options.executor.stop(this.require(ticket.id), assignment, why)
      expired.push(ticket.id)
    }
    return expired
  }
  /** Ends the Ticket once every sub-task has settled, with the outcome the plan's summary already states. */
  private settleIfDone(ticket: Ticket, plan: PlanRun, at: string): void {
    if (!settledPlan(plan)) return
    const state = settlePlan(plan, at)
    plan.updatedAt = at
    const total = plan.subtasks.length
    const done = plan.subtasks.filter(task => task.state === 'done').length
    const blocked = plan.subtasks.filter(task => task.state === 'skipped').length
    const failed = plan.subtasks.filter(task => task.state === 'failed').length
    this.repo.tickets.save(ticket)
    if (plan.subtasks.length > 1) this.summarizePlan(ticket, plan)
    if (state === 'done') {
      this.end(ticket.id, 'executor', 'completed', at)
      return
    }
    const pieces = [`${done}/${total} done`]
    if (failed) pieces.push(`${failed} failed`)
    if (blocked) pieces.push(`${blocked} skipped`)
    this.end(ticket.id, 'executor', 'dropped', at, `the plan finished ${pieces.join(', ')}`)
  }
  /**
   * Subscribes an open ticket to `thread` and records it in `ticket.follows` (`own` when opened by the ticket).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bind(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    this.subscribe(ticketId, thread)
    const ticket = this.require(ticketId)
    const followed = threadKey(thread)
    const follow = ticket.follows?.find(item => item.thread === followed)
    // Re-binding a thread reopens it if previously closed; `own` remains true once set.
    if (follow) { follow.own ||= own; delete follow.closed } else ticket.follows = [...ticket.follows ?? [], { thread: followed, own }]
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    return ticket
  }
  /**
   * Record that a Thread open tickets follow closed, and end each one done with its Threads (see `followsDone`), unless its
   * work has not finished (see `unfinished`); such work ends the ticket once it reports ready.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    const closed = threadKey(thread)
    for (const ticket of this.repo.tickets.open()) {
      const follow = ticket.follows?.find(item => item.thread === closed && !item.closed)
      if (!follow) continue
      follow.closed = { at, outcome }
      this.repo.tickets.save(ticket)
      const done = this.followsDone(ticket)
      if (!done || this.unfinished(ticket, at)) continue
      // Work resumed after the close and finished ends now.
      const resumed = Date.parse(latestAssignment(ticket)?.createdAt ?? '') > Date.parse(at)
      this.end(ticket.id, 'executor', done.outcome, resumed ? this.now() : done.at)
    }
  }
  /**
   * How a ticket that follows Threads is done with them: once no Thread it opened (`own`) is still open, or, when it opened none,
   * once every one it follows closed. It ends as the latest close among those Threads did; undefined while it is not done.
   */
  followsDone(ticket: Ticket): Follow['closed'] {
    const follows = ticket.follows ?? []
    const own = follows.filter(item => item.own)
    const counted = own.length ? own : follows
    if (!counted.length || counted.some(item => !item.closed)) return undefined
    return counted.map(item => item.closed!).sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  }
  /**
   * The Trigger to attach to a ticket, once the ticket may take it.
   * @throws UserError when the trigger or ticket is unknown, a ticket's worker still decides the trigger, a person stopped the ticket, or an ended ticket's Mandate no longer revalidates.
   */
  attachable(ticketId: string, triggerId: string): Trigger {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // A follow-up that reached a ticket goes elsewhere only once the workers that decide it hand it back.
    this.leftToWorkers(trigger)
    const current = this.require(ticketId)
    if (current.ended?.by === 'human') throw new UserError('ticketStopped')
    if (!liveTicket(current) && !this.policy().revalidate(current.mandate)) throw new UserError('mandateRevoked')
    return trigger
  }
  /**
   * Subscribe a ticket to an attached Trigger's Threads and add the Trigger as an Input, with its note. The ticket's worker
   * then decides it, as it decides a message that reached the ticket on its own Thread; a worker that does not hold the
   * message as its ticket's takes it as a new Input, which wakes an ended ticket as any attached message does.
   */
  attach(ticketId: string, trigger: Trigger, note?: string): void {
    for (const ref of trigger.threads) this.subscribe(ticketId, ref)
    // A person's sending it to Eval, which routed it here, is over, and so is the ticket's reading it for context only.
    const current: TriggerDisposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at: this.now() }
    const { context, requeued, ...disposition } = current
    const followed = context?.filter(id => id !== ticketId)
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: [...new Set([...disposition.fanout, ticketId])],
      ...followed?.length ? { context: followed } : {} })
    const ticket = this.require(ticketId)
    const id = key('input', ticketId, 'trigger', trigger.id)
    const existing = ticket.inputs.find(input => input.id === id)
    const at = this.now()
    const input = (inputId: string): TicketInput => ({ id: inputId, kind: 'trigger', triggerId: trigger.id, at, ...(note ? { note } : {}),
      ...trigger.human ? { human: true } : {} })
    if (existing?.kind !== 'trigger') this.addInput(ticket, input(id))
    else if (note && ticket.undelivered.includes(id)) { existing.note = note; ticket.updatedAt = at; this.repo.tickets.save(ticket) }
    // A person sent it to Eval, or the ticket let it go before its worker took it up, read it for context only, or ended after
    // its worker had it, so the worker gets it again.
    else if (requeued || !current.fanout.includes(ticketId) || context?.includes(ticketId) || !liveTicket(ticket)) {
      this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'attached', at)))
    }
    // The worker has the message already, so the note comes with it again.
    else if (note) this.addInput(ticket, input(key('input', ticketId, 'trigger', trigger.id, 'note', note)))
  }
  /**
   * Ask a running worker whose latest report is `waiting` for a status report; leaves any other ticket alone.
   * @returns whether the status request input was queued.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket) || runningAssignment(ticket)?.report?.state !== 'waiting') return false
    this.addInput(ticket, { id: `status:${ticketId}:${ticket.updatedAt}`, kind: 'text', text: STATUS_REQUEST, at: this.now() })
    return true
  }
  /**
   * Stops a ticket on behalf of a human, ending any active assignments.
   * @throws UserError when the ticket is unknown.
   */
  stop(ticketId: string, reason?: string): Ticket {
    this.end(ticketId, 'human', 'stopped', this.now(), reason)
    return this.require(ticketId)
  }
  /**
   * Ends the stalled assignment of a retryable open ticket (`failed`, `blocked`, or failed input delivery) and starts a new one.
   * @throws UserError when the ticket is unknown or not retryable.
   */
  retry(ticketId: string): Ticket {
    const ticket = this.require(ticketId)
    const latest = latestAssignment(ticket)
    if (!canRetry(ticket) || !latest) throw new UserError('notRetryable')
    this.endAssignment(ticket, latest, 'retried')
    this.requeueUntaken(ticket, latest)
    const assignment = this.newAssignment(ticket)
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    this.options.executor.stop(ticket, latest, 'retried')
    this.launch(ticket, assignment)
    return ticket
  }
  /**
   * Drops a ticket's Subscription to a Thread its worker found unrelated, and hands back, with `reason`, the person's messages there that the ticket decides.
   * @throws UserError when the ticket is unknown, or `thread` is an origin thread, a bound `follows` thread, or not subscribed.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    const ticket = this.require(ticketId)
    if (this.source(ticket)?.threads.some(ref => threadKey(ref) === thread)) throw new UserError('sourceThread')
    if (ticket.follows?.some(item => item.thread === thread)) throw new UserError('followedThread')
    if (!this.repo.threads.get(thread)?.subscriptions.includes(ticketId)) throw new UserError('notFollowing')
    this.dropSubscriptions(thread, 'executor', ticketId, reason)
    // Its worker found the Thread is not its ticket's: it hands back, with its reason, the person's messages there it decides.
    for (const trigger of this.triggersOf(ticket)) {
      if (trigger.threads.some(ref => threadKey(ref) === thread) && this.owners(trigger).includes(ticketId)) this.handBack(ticketId, trigger, reason)
    }
  }
  /**
   * Tell each open ticket a Policy change bears on how it does, oldest first, so their deliveries queue in the order they
   * were accepted; the others are left alone.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect>): void {
    const at = this.now()
    // Iterate tickets oldest first so deliveries queue in acceptance order.
    for (const ticket of this.repo.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const effect = effects.get(ticket.id)
      // Include `at` in the input key so repeated transitions between the same policy versions still record a new input.
      if (effect) this.addInput(ticket, { id: key('input', ticket.id, 'policy', from, to, at), kind: 'policy-changed', from, to, at, effect })
    }
  }
  /**
   * Drop a Thread's Subscriptions, every ticket's or only `ticketId`'s, and say so; false when none dropped. A ticket that
   * followed the Thread follows it no more, so its close no longer ends the ticket. Each ticket keeps deciding the messages
   * it received from the Thread.
   */
  dropSubscriptions(thread: string, by: 'person' | 'executor', ticketId?: string, reason?: string): boolean {
    const current = this.repo.threads.get(thread)
    const tickets = current?.subscriptions.filter(id => ticketId === undefined || id === ticketId) ?? []
    if (!current || !tickets.length) return false
    current.subscriptions = current.subscriptions.filter(id => !tickets.includes(id))
    this.repo.threads.save(current)
    for (const id of tickets) {
      const ticket = this.repo.tickets.get(id)
      if (!ticket?.follows?.some(item => item.thread === thread)) continue
      const { follows: before, ...rest } = ticket
      const follows = before.filter(item => item.thread !== thread)
      this.repo.tickets.save(follows.length ? { ...rest, follows } : rest)
    }
    for (const id of tickets) this.emit('thread.unsubscribed', { threadKey: current.key, ticketId: id, by, ...(reason ? { reason } : {}) })
    return true
  }
  /**
   * Add an Input once (idempotently) and ask the Executor to deliver it, or to launch again a pending Assignment whose launch
   * failed once no person is waited for: a Policy change alone does not launch it again.
   */
  addInput(ticket: Ticket, input: TicketInput): void {
    if (ticket.inputs.some(existing => existing.id === input.id)) return
    ticket.inputs.push(input); ticket.updatedAt = this.now()
    // Hold back automated inputs while the worker is waiting on a person.
    const held = liveTicket(ticket) && automatic(input) && waitsForPerson(ticket)
    // A Ticket held for approval starts on the approval and on nothing else, whatever arrives on its Thread meanwhile.
    const waiting = !!ticket.approval
    if (!held) ticket.undelivered.push(input.id)
    this.repo.tickets.save(ticket)
    if (!liveTicket(ticket) || held || waiting) return
    const running = runningAssignment(ticket), latest = latestAssignment(ticket)
    if (running) this.options.executor.deliver(ticket, running)
    else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.launch(ticket, latest)
  }
  /** Everything the request said: its title and the words of every Trigger that reached it. */
  private requestText(ticket: Ticket): string {
    const origin = this.repo.triggers.get(ticket.origin.triggerId)
    return [ticket.title, origin?.text ?? '', ...this.triggersOf(ticket).map(trigger => trigger.text ?? '')].join('\n')
  }

  /** Hold a Ticket for a person's approval instead of starting it, and say so where the request came from. */
  private hold(ticket: Ticket, matched: string, triggerId: string, at: string): void {
    const question = `Held for approval: the request says "${matched}", which can destroy work. Say 批准 to start it.`
    ticket.approval = { id: key('approval', ticket.id), question, matched, triggerId, at }
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    const channel = this.repo.triggers.get(triggerId)?.channel
    if (channel) {
      this.options.outbox.send({ id: key('notice', ticket.id, 'approval'), channel, kind: 'notice', ticketId: ticket.id, version: 1,
        text: `[dsh-superagent] ${question}` })
    }
  }

  /** Start a Ticket the host held, once a person approved it; approving twice changes nothing. */
  approve(ticketId: string, at: string): boolean {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket?.approval || !liveTicket(ticket)) return false
    delete ticket.approval
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    const latest = latestAssignment(ticket)
    if (latest?.state === 'pending') this.launch(ticket, latest)
    return true
  }

  /**
   * Resume an ended ticket under its unchanged Mandate when a person's message on one of its Threads waits for it: no Eval
   * and no Decision, since nothing new is authorized. One whose Mandate the current Policy no longer holds stays ended and
   * takes nothing (see `refuse`). While processing is paused the message waits, and the first pass after the pause resumes
   * the ticket under the Policy then. Reads the ticket afresh, so it is idempotent and leaves an already-resumed ticket alone.
   */
  wake(ticketId: string): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket || liveTicket(ticket) || ticket.ended?.by === 'human' || !ticket.undelivered.length) return
    const policy = this.policy()
    if (policy.paused) return
    if (!policy.revalidate(ticket.mandate)) { this.refuse(ticket, 'mandate'); return }
    // Only a human's message resumes an ended ticket; bot/CI triggers wait alongside inputs from before the ticket ended.
    const first = ticket.undelivered.map(id => ticket.inputs.find(input => input.id === id)).find(input => input?.kind === 'trigger' && input.human)
    if (first?.kind !== 'trigger') return
    // A Ticket that a person has resumed more times than any single piece of work needs is no longer one piece of work:
    // each message grows it again instead of starting the work the message actually asked for. Measured on this host, one
    // Ticket was resumed twenty-two times. Past the limit the Ticket lets the messages go, and Eval decides them afresh —
    // which is what a new request wanted in the first place.
    //
    // The limit is spent only on a message that would actually resume the Ticket: checked above, because a bot trigger
    // that waits while no person has spoken is waiting by design, and letting it go past the limit would decide a
    // message the Ticket was told to keep.
    if (handovers(ticket) >= MAX_HANDOVERS) { this.refuse(ticket, 'handovers'); return }
    // A crash or a retry is not new work, so it does not spend the handover budget — but it does not buy infinity either.
    if (recoveries(ticket) >= MAX_RECOVERIES) { this.refuse(ticket, 'recoveries'); return }
    const at = this.now()
    delete ticket.ended; ticket.updatedAt = at
    const assignment = this.newAssignment(ticket)
    // Prepend the resumed marker so it is delivered ahead of the waiting messages.
    const resumed: TicketInput = { id: key('input', ticket.id, 'resumed', first.triggerId), kind: 'resumed', triggerId: first.triggerId, at }
    ticket.inputs.push(resumed); ticket.undelivered.unshift(resumed.id)
    this.repo.tickets.save(ticket)
    this.launch(ticket, assignment)
    this.emit('ticket.resumed', { ticketId, triggerId: first.triggerId })
  }
  /** The Triggers of a ticket's trigger Inputs, or of those of them whose Input ids are `ids`. */
  private triggersOf(ticket: Ticket, ids?: readonly string[]): Trigger[] {
    return ticket.inputs.flatMap(input => input.kind === 'trigger' && (!ids || ids.includes(input.id))
      ? this.repo.triggers.get(input.triggerId) ?? [] : [])
  }
  /**
   * Whether a ticket's worker took a person's message up, by acknowledging or answering it. A message acknowledged before
   * acknowledgements were recorded on it has only the acknowledgement's message in the outbox.
   */
  private takenUp(ticket: Ticket, trigger: Trigger): boolean {
    const acked = this.repo.triggers.disposition(trigger.id)?.acked
    return acked ? acked.includes(ticket.id) : this.options.outbox.status(key('ack', trigger.id)) !== undefined
  }
  /** The person's messages among a ticket's Inputs `ids` that it decides and its worker did not take up. */
  private untaken(ticket: Ticket, ids: readonly string[]): Trigger[] {
    return this.triggersOf(ticket, ids).filter(trigger => this.owners(trigger).includes(ticket.id) && !this.takenUp(ticket, trigger))
  }
  /**
   * A ticket that ended, or cannot resume, lets go of the messages its worker never received, `waiting`, and of the person's
   * messages it decided but may not have taken up, `left`: it no longer counts as having reached them, and each of `left`
   * that no other ticket decides goes to Eval, as a person's message that reached no ticket does, unless a ticket took it
   * up, a Decision settled it, or it is the message a stop ended this ticket on.
   */
  private letGo(ticketId: string, waiting: readonly Trigger[], left: readonly Trigger[]): void {
    for (const trigger of [...waiting, ...left]) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      if (disposition?.fanout.includes(ticketId)) {
        this.repo.triggers.saveDisposition(trigger.id, { ...disposition, fanout: disposition.fanout.filter(id => id !== ticketId) })
      }
    }
    for (const trigger of left) {
      const disposition = this.repo.triggers.disposition(trigger.id)
      const decision = disposition?.decisionId ? this.repo.decisions.get(disposition.decisionId) : undefined
      // The main Session that stopped this ticket on the message decides the rest of it itself, unless a ticket handed it back.
      const stopped = decision?.kind === 'stop' && decision.ticketId === ticketId && !disposition?.handbacks?.length
      const decided = !!decision && (settled(decision) || stopped)
      if (!this.owners(trigger).length && !disposition?.acked?.length && !decided) this.queueForEval(trigger)
    }
  }
  /**
   * An ended ticket that cannot resume takes none of the messages that waited for it (see `letGo`), and says so: the event
   * is the only trace that those messages left, and a person reading the log cannot otherwise tell a message the ticket
   * dropped from one that went to Eval and started new work.
   */
  private refuse(ticket: Ticket, reason: TicketRefusal): void {
    const waiting = this.triggersOf(ticket, ticket.undelivered), left = this.untaken(ticket, ticket.undelivered)
    ticket.undelivered = []
    this.repo.tickets.save(ticket)
    this.letGo(ticket.id, waiting, left)
    this.emit('ticket.refused', { ticketId: ticket.id, reason, waiting: waiting.length, handedBack: left.length })
  }
  /** Replace a ticket's running Assignment with a new one that receives `note` first, and queue it for launch. */
  restart(ticket: Ticket, running: Assignment, reason: string, note: string): void {
    this.endAssignment(ticket, running, reason)
    this.requeueUntaken(ticket, running)
    const assignment = this.newAssignment(ticket)
    const at = this.now()
    const input: TicketInput = { id: key('input', ticket.id, 'restart', assignment.id), kind: 'text', text: note, at }
    ticket.inputs.push(input); ticket.undelivered.push(input.id); ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.launch(ticket, assignment)
  }
  /**
   * Put back, ahead of what waits, the Trigger Inputs delivered to `replaced` that no step of its worker took: a cancel may
   * have dropped them, or a step that claimed them was cut off, and the new Assignment's launch takes a copy still waiting
   * in the Session out, so its delivery is the only one. An earlier end let go of what earlier Assignments left.
   */
  private requeueUntaken(ticket: Ticket, replaced: Assignment): void {
    const untaken = ticket.inputs.filter(input => input.kind === 'trigger' && input.readAt === null && input.deliveredTo === replaced.id
      && !ticket.undelivered.includes(input.id))
    ticket.undelivered.unshift(...untaken.map(input => input.id))
  }
  /**
   * The files the work asked for that are not on disk: what the worker's own `report.json` claims, when it wrote one, and
   * otherwise the absolute path a request names joined with the file name it names, or that name alone when it names no
   * directory. Empty for work that asks for no file, and for work where one of the named files is there, since a request
   * commonly names an input it reads beside the output it writes. `reported` says the worker claimed these files itself.
   */
  private unproduced(ticket: Ticket): { missing: string[]; reported: boolean } {
    const exists = this.options.exists
    if (!exists) return { missing: [], reported: false }
    const claimed = this.claimed(ticket, exists)
    if (claimed) return { missing: claimed, reported: true }
    // The request the accept decided is the ticket's origin, and reaches it as no Input: its own words are the first to read.
    const origin = this.repo.triggers.get(ticket.origin.triggerId)
    const text = [ticket.title, origin?.text ?? '', ...this.triggersOf(ticket).map(trigger => trigger.text ?? '')].join('\n')
    if (!CREATES.test(text)) return { missing: [], reported: false }
    const files = [...new Set(text.match(NAMED_FILE) ?? [])]
    if (!files.length) return { missing: [], reported: false }
    const dirs = [...new Set(text.match(ABSOLUTE_PATH) ?? [])]
    const wanted = dirs.length ? files.flatMap(file => dirs.map(dir => join(dir, file))) : files
    return { missing: wanted.some(path => exists(path)) ? [] : wanted, reported: false }
  }
  /**
   * The paths a worker's `report.json` says it changed and that are not on disk, or undefined when it wrote no such file:
   * a relative path is read against the Ticket's own directory, which is the worker's working directory.
   */
  private claimed(ticket: Ticket, exists: (path: string) => boolean): string[] | undefined {
    const files = this.options.artifacts?.(ticket)?.changedFiles
    if (!files?.length) return undefined
    const directory = ticket.execution?.directory
    const paths = files.map(path => directory && !isAbsolute(path) ? join(directory, path) : path)
    return paths.filter(path => !exists(path))
  }
  /**
   * Tells the conversation how many of a person's messages the worker was given while the Ticket was running.
   *
   * The report is the worker's account, so the host cannot say whether those messages became part of the work. This says
   * only what it knows — that they arrived — and leaves the judgement to the person who wrote them, who can tell from the
   * result whether anything is missing.
   */
  private warnDuring(ticket: Ticket, count: number): void {
    const origin = this.repo.triggers.get(ticket.origin.triggerId)
    const trigger = [...this.triggersOf(ticket), ...origin ? [origin] : []].find(candidate => candidate.human && candidate.channel)
    if (!trigger?.channel) return
    const one = count === 1
    this.options.outbox.send({ id: key('notice', ticket.id, 'during'), channel: trigger.channel, kind: 'notice', ticketId: ticket.id, version: 1,
      text: `[dsh-superagent] ${count} message${one ? '' : 's'} arrived while this Ticket was running. What it reported is above;`
        + ` if something you asked for in ${one ? 'that message' : 'those messages'} is missing, say 继续 to have it taken on.` })
  }
  /** Tells the conversation the work came from that the report claims files the host cannot see. */
  private warnSkipped(ticket: Ticket, skipped: readonly string[]): void {
    const origin = this.repo.triggers.get(ticket.origin.triggerId)
    const trigger = [...this.triggersOf(ticket), ...origin ? [origin] : []].find(candidate => candidate.human && candidate.channel)
    if (!trigger?.channel) return
    this.options.outbox.send({ id: key('notice', ticket.id, 'skipped'), channel: trigger.channel, kind: 'notice', ticketId: ticket.id, version: 1,
      text: `[dsh-superagent] This Ticket ended saying the work was done, but its report.json leaves these undone: ${skipped.join('; ')}. Say 继续 to have them tried.` })
  }
  private warnUnproduced(ticket: Ticket, missing: readonly string[]): void {
    // The request the accept decided is the ticket's origin and reaches it as no Input, so it is the channel to answer in.
    const origin = this.repo.triggers.get(ticket.origin.triggerId)
    const trigger = [...this.triggersOf(ticket), ...origin ? [origin] : []].find(candidate => candidate.human && candidate.channel)
    if (!trigger?.channel) return
    this.options.outbox.send({ id: key('notice', ticket.id, 'unproduced'), channel: trigger.channel, kind: 'notice', ticketId: ticket.id, version: 1,
      text: `[dsh-superagent] This Ticket ended saying the work was done, but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not on disk. Say 继续 to have it tried again.` })
  }
  /**
   * End a ticket with its outcome. `at` records when the ending fact happened, such as a PR merge, and `reason` says
   * why in words, by default the outcome. The ticket lets go (see `letGo`) of the messages its worker never received, and of
   * the person's messages it decides that its worker did not read before its latest report or turn end, the report that
   * ends the ticket included (see `readBefore`), and neither acknowledged, answered nor handed back: one may have come while
   * the worker wrote the report that ends the ticket, or after its turn ended, and either way it can no longer hand it back.
   */
  end(ticketId: string, by: TicketEndBy, outcome: TicketOutcome, at = this.now(), reason?: string): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    const stopping = ticket.assignments.filter(assignment => assignment.state !== 'ended')
    // A worker's report is its own account of the work; the files it says it changed, and the files a request asked for,
    // are the part of it the host can see.
    const product = by === 'executor' && (outcome === 'completed' || outcome === 'merged') ? this.unproduced(ticket) : { missing: [], reported: false }
    // A report that names what it did not do says so itself; the ending repeats it instead of reporting the work done.
    const skipped = by === 'executor' && (outcome === 'completed' || outcome === 'merged')
      ? this.options.artifacts?.(ticket)?.skipped ?? [] : []
    const missing = product.missing
    const unfinished = [
      missing.length ? `${missing.join(', ')} ${missing.length === 1 ? 'was' : 'were'} not written`
        + (product.reported ? ', which its report.json names' : '') : '',
      skipped.length ? `${skipped.join('; ')} ${skipped.length === 1 ? 'was' : 'were'} left undone` : '',
    ].filter(Boolean).join('; ')
    const claimed = unfinished ? `${outcome}, but ${unfinished}` : undefined
    const why = claimed ? { reason: claimed } : reason && reason !== outcome ? { reason } : {}
    const until = readUntil(ticket)
    const waiting = this.triggersOf(ticket, ticket.undelivered)
    // A message handed to the worker while the Ticket ran is not the host's to judge: whether it became part of the work is
    // the worker's own account. One that was never handed over is returned to Eval below, so what counts here is the set the
    // worker saw, and the ending says how large it was instead of claiming anything about the result. A request the schedule
    // raised counts as a person's for authorization, but nobody was waiting to read this ending, so it is not counted here.
    const during = by === 'executor' && (outcome === 'completed' || outcome === 'merged')
      ? this.triggersOf(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger' && input.readAt !== undefined
        ? [input.id] : [])).filter(trigger => trigger.human && !trigger.meta?.scheduled).length : 0
    const left = this.untaken(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger'
      && (!readBefore(input, until) || ticket.undelivered.includes(input.id)) ? [input.id] : []))
    // An end dated earlier, such as a PR's merge, does not move the ticket's last change back.
    ticket.ended = { at, by, outcome, ...why }; ticket.undelivered = []; ticket.updatedAt = this.now()
    delete ticket.attention; delete ticket.delivery; delete ticket.approval
    // The Assignments the end stops end with it; the ticket's end says why. An Assignment that already ended keeps its
    // own time and reason: an item that finished before the round did reports against its own clock, not this ending's.
    for (const assignment of stopping) { assignment.state = 'ended'; assignment.endedAt = at }
    // A running plan stops with the Ticket: its items are nobody's work any more, and leaving them "running" would describe
    // a round that no longer exists. The ending notice is the Ticket's own, so nothing is sent from here.
    for (const plan of ticket.plans ?? []) {
      if (plan.state !== 'running' && plan.state !== 'planning') continue
      plan.state = 'stopped'; plan.updatedAt = at
      for (const task of plan.subtasks) {
        if (task.state !== 'running' && task.state !== 'waiting') continue
        task.state = task.state === 'running' ? 'failed' : 'skipped'
        task.endedAt = at; task.reason = reason ?? 'the ticket ended'
      }
    }
    this.repo.tickets.save(ticket)
    this.letGo(ticketId, waiting, left)
    this.retireSubscriptions(ticket)
    this.emit('ticket.ended', { ticketId, by, outcome, ...why })
    if (missing.length) this.warnUnproduced(ticket, missing)
    if (skipped.length) this.warnSkipped(ticket, skipped)
    if (during) this.warnDuring(ticket, during)
    for (const assignment of stopping) this.options.executor.stop(ticket, assignment, reason ?? outcome)
  }
  /**
   * Stop an ended ticket from taking messages on the Threads it was about, except where it is the one a person's next
   * message should resume.
   *
   * A Subscription used to outlive the ticket that made it, so every Ticket this Thread ever opened stayed a candidate
   * for every later message: measured on this host, one message about a new file woke two Tickets that had ended the day
   * before, each ran a worker on its own old mandate, and none started the work the message actually asked for. A Thread
   * keeps one ended ticket — the one that ended last — so a person can still say "carry on" to the work they just saw
   * finish, which is what a Subscription to an ended ticket is for.
   */
  private retireSubscriptions(ticket: Ticket): void {
    const mine = new Set((ticket.origin?.triggerIds ?? []).flatMap(id => this.repo.triggers.get(id)?.threads ?? []).map(threadKey))
    for (const id of ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])) {
      for (const ref of this.repo.triggers.get(id)?.threads ?? []) mine.add(threadKey(ref))
    }
    for (const key of mine) {
      const thread = this.repo.threads.get(key)
      if (!thread?.subscriptions.includes(ticket.id)) continue
      // Count the end this call just recorded, so the ticket ending now can be the one that stays.
      const ended = thread.subscriptions
        .map(other => this.repo.tickets.get(other))
        .filter((other): other is Ticket => !!other?.ended && other.ended.by !== 'human'
          && !thread.context?.includes(other.id))
        .sort((a, b) => b.ended!.at.localeCompare(a.ended!.at))
      const newest = ended[0]
      // At most one ended ticket keeps this Thread: the reply to work that just finished should reach that work, and no
      // other Ticket may take a message about something else.
      for (const stale of ended) if (newest && stale.id !== newest.id) this.dropSubscriptions(key, 'executor', stale.id, 'ended')
    }
  }
  /**
   * Whether a ticket's work has not finished at a close at `at`: its worker took up a person's message the ticket decides and
   * has not reported other than progress, or ended a turn, since its Session took that message into a step, or work resumed
   * after the close, whose Assignment started after it, has no ready report or Input arrived after that report; a Policy
   * change asks for no work.
   */
  private unfinished(ticket: Ticket, at: string): boolean {
    const until = readUntil(ticket, false)
    const taken = this.triggersOf(ticket, ticket.inputs.flatMap(input => input.kind === 'trigger' && !readBefore(input, until) ? [input.id] : []))
      .some(trigger => this.owners(trigger).includes(ticket.id) && this.takenUp(ticket, trigger))
    const latest = latestAssignment(ticket)
    if (taken || !(Date.parse(latest?.createdAt ?? '') > Date.parse(at))) return taken
    const report = latest?.report
    const later = ticket.inputs.some(input => input.kind !== 'policy-changed' && Date.parse(input.at) > Date.parse(report?.at ?? ''))
    return report?.state !== 'ready' || ticket.undelivered.length > 0 || later
  }
  /** Add a pending Assignment; a failed delivery to the one before it no longer concerns the ticket. */
  private newAssignment(ticket: Ticket): Assignment {
    const assignment: Assignment = { id: key('assignment', ticket.id, String(ticket.assignments.length)), state: 'pending', createdAt: this.now() }
    ticket.assignments.push(assignment)
    delete ticket.delivery
    return assignment
  }
  private endAssignment(ticket: Ticket, assignment: Assignment, reason: string): void {
    assignment.state = 'ended'; assignment.endedAt = this.now(); assignment.endedReason = reason
    this.emit('assignment.ended', { ticketId: ticket.id, assignmentId: assignment.id, reason })
  }
  /**
   * Give an open ticket's Executor a fact as a note Input, such as what another ticket found; it grants nothing (see `TicketInput`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    const at = this.now()
    this.addInput(ticket, { id: key('input', ticketId, 'note', at, text), kind: 'note', text, at })
    return this.require(ticketId)
  }
  /**
   * Subscribe an open ticket to a Thread its Executor found related, for context: see `Thread.context`.
   * @returns false when the ticket follows the Thread already.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, ref: ThreadRef): boolean {
    if (!liveTicket(this.require(ticketId))) throw new UserError('ticketEnded')
    if (this.thread(ref).subscriptions.includes(ticketId)) return false
    this.subscribe(ticketId, ref)
    const thread = this.thread(ref)
    thread.context = [...thread.context ?? [], ticketId]
    this.repo.threads.save(thread)
    return true
  }
  /** Subscribe a ticket to a Thread; later Triggers on it reach the ticket as Inputs, as the ticket's own once it was for context. */
  private subscribe(ticketId: string, ref: ThreadRef): void {
    const thread = this.thread(ref)
    if (!thread.subscriptions.includes(ticketId)) { thread.subscriptions.push(ticketId); this.emit('thread.subscribed', { threadKey: thread.key, ticketId }) }
    if (thread.context?.includes(ticketId)) thread.context = thread.context.filter(id => id !== ticketId)
    this.repo.threads.save(thread)
  }
}
