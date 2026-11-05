/**
 * Turning a Ticket into a plan: the one model call, the retry it is allowed, and the audit that outlives it.
 *
 * The call is deliberately outside any transaction and outside the Ticket's own flow. It is slow (tens of seconds), it
 * can fail for reasons nobody can fix by waiting, and it must never hold a lock on the store. What comes back is turned
 * into a `PlanRun` by the caller, which is the only place that knows whether the Ticket is still live.
 */
import { planFrom, type PlanDraft } from '../core/plan-schema.ts'
import type { PlanRun } from '../core/plan.ts'
import type { Ticket } from '../core/model.ts'
import { askPlan, type Ask, type PlanInput } from './plan-model.ts'

/** What one planning attempt did, kept on the run so a person can see why a plan looks the way it does. */
export interface PlanAttempt {
  attempts: number
  /** The prompt the successful answer came from, which is the second one when the first was rejected. */
  prompt: string
  draft: PlanDraft
}

/** Everything a planner needs about the Ticket, gathered before any model call so the call itself is pure. */
export interface PlanRequest {
  ticket: Ticket
  /** The request as the person wrote it, plus whatever the Ticket gathered. */
  request: string
  scope: string
  maxSubtasks: number
}

/**
 * Asks a model to split one Ticket, and returns the plan shape the caller will persist.
 *
 * Two failures are separated on purpose. A rejected answer (bad JSON, duplicate id, cycle, too many items) is retried
 * once with the complaint attached, because that is a mistake the model can fix. A failed call (network, abort, no
 * model) is not retried: asking again does not make a provider reachable, and the Ticket's deadline is better spent on
 * the worker that never started.
 */
export class Planner {
  constructor(private readonly ask: Ask) {}

  async plan(request: PlanRequest, signal: AbortSignal): Promise<PlanAttempt> {
    const input: PlanInput = {
      title: request.ticket.title,
      request: request.request,
      scope: request.scope,
      taskKind: request.ticket.taskKind ?? 'ops',
      maxSubtasks: request.maxSubtasks,
    }
    const size = { maxSubtasks: request.maxSubtasks }
    const { draft, prompt, attempts } = await askPlan(this.ask, input, signal, answer => {
      planFrom(answer, size)
    })
    // Validation happens here, not in the caller: what the model wrote is only a draft until the graph is checked.
    return { attempts, prompt, draft }
  }

  /** The plan a successful attempt produces, with the host's own ids and limits. */
  run(attempt: PlanAttempt, id: string, limits: PlanRun['limits'], at: string): PlanRun {
    return {
      id,
      state: 'running',
      limits,
      subtasks: planFrom(attempt.draft, { maxSubtasks: limits.maxSubtasks }),
      createdAt: at,
      updatedAt: at,
    }
  }
}