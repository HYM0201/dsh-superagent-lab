/**
 * The shape of a Ticket's plan: the sub-tasks a model proposed, their dependencies, and the small state machine that moves
 * them from waiting to a settled result.
 *
 * Everything here is pure. The domain stores these records inside the Ticket (see `Ticket.plans`), and the engine drives
 * the transitions; nothing in this module reads a clock, touches a file or awaits anything, so every rule below is
 * directly testable — which is the point: a scheduler whose correctness depends on timing cannot be tested at all.
 */

/** What a sub-task is doing: not started, running, or settled three ways. */
export type SubtaskState = 'waiting' | 'running' | 'done' | 'failed' | 'skipped'

/** One piece of work a plan split the Ticket into, with the reports its own worker returned. */
export interface Subtask {
  /** Host-assigned and stable, derived from the plan and the position, never from what the model called it. */
  id: string
  /** 1-based, so a person reading a summary can say which item failed. */
  index: number
  title: string
  taskKind: 'code' | 'writer' | 'research' | 'ops'
  /** Ids of the sub-tasks that must all be `done` before this one may start. */
  dependsOn: string[]
  /** Paths the worker said it would write; a plan does not fail when they are absent, its summary says so. */
  artifacts: string[]
  /** One line on what would make this sub-task finished, carried into the worker's assignment text. */
  acceptance?: string
  state: SubtaskState
  /** The assignment that is, or was, running it. */
  assignment?: string
  /** Why it failed or was skipped; absent while it is waiting, running or done. */
  reason?: string
  /** What its worker's last report said, kept so the parent's summary can quote it. */
  result?: { state: string; summary: string; at: string }
  startedAt?: string
  endedAt?: string
}

/** How a whole plan ended: still being planned, still running, or settled four ways. */
export type PlanState = 'planning' | 'running' | 'done' | 'partial' | 'failed' | 'stopped'

/** One planning round: the limits it ran under, its sub-tasks, and the reply the parent sent for it. */
export interface PlanRun {
  id: string
  state: PlanState
  /**
   * The settings this round ran under, frozen at the moment it started.
   *
   * Read from here rather than from the live settings: a person who shortens the timeout or lowers the sub-task limit
   * should not have that rewrite a round that is already under way, and a summary should be explainable by the limits it
   * actually ran with.
   */
  limits: { maxSubtasks: number; subtaskTimeoutMs: number; totalTimeoutMs: number }
  subtasks: Subtask[]
  createdAt: string
  updatedAt: string
  /** Why planning failed, when it did. */
  error?: string
  /** The outbox id of the reply this round produced, so a repeated settle reuses it instead of sending twice. */
  replyId?: string
  /** The one-paragraph result the parent reported, once every sub-task settled. */
  summary?: string
}

/** Whether a sub-task state is settled: nothing more will happen to it. */
export const subtaskSettled = (state: SubtaskState): boolean => state === 'done' || state === 'failed' || state === 'skipped'

/**
 * The sub-tasks that may start now: still waiting, with every dependency done.
 *
 * A dependency that is `failed` or `skipped` never becomes `done`, so the dependent stays out of this list until
 * `blockDependents` marks it skipped — which is why that function must run on every failure rather than at the end.
 */
export function ready(plan: PlanRun): Subtask[] {
  const done = new Set(plan.subtasks.filter(task => task.state === 'done').map(task => task.id))
  return plan.subtasks.filter(task => task.state === 'waiting' && task.dependsOn.every(id => done.has(id)))
}

/** Whether every sub-task has settled. */
export const settledPlan = (plan: PlanRun): boolean => plan.subtasks.every(task => subtaskSettled(task.state))

/**
 * Marks the sub-tasks that can no longer run because `from` did not finish, and returns the ones it marked.
 *
 * The reason names the sub-task that blocked it rather than the root cause, because that is what a person needs to decide
 * whether to retry: "blocked by item 2" points at the work that failed, while "blocked" alone does not.
 */
export function blockDependents(plan: PlanRun, from: string, reason: string): Subtask[] {
  const blocked: Subtask[] = []
  let changed = true
  while (changed) {
    changed = false
    const unavailable = new Set(
      plan.subtasks.filter(task => task.state === 'failed' || task.state === 'skipped').map(task => task.id),
    )
    for (const task of plan.subtasks) {
      if (task.state !== 'waiting') continue
      const blocker = task.dependsOn.find(id => unavailable.has(id))
      if (!blocker) continue
      task.state = 'skipped'
      task.reason = `${reason}: ${blocker}`
      blocked.push(task)
      changed = true
    }
  }
  return blocked
}

/** Starts a waiting sub-task, recording the assignment that runs it. */
export function startSubtask(plan: PlanRun, id: string, assignment: string, at: string): Subtask | undefined {
  const task = plan.subtasks.find(item => item.id === id)
  if (!task || task.state !== 'waiting') return undefined
  task.state = 'running'
  task.assignment = assignment
  task.startedAt = at
  plan.updatedAt = at
  return task
}

/** Settles a running sub-task as done, keeping what its report said. */
export function finishSubtask(
  plan: PlanRun,
  id: string,
  result: { state: string; summary: string; at: string },
  at: string,
): Subtask | undefined {
  const task = plan.subtasks.find(item => item.id === id)
  if (!task || task.state !== 'running') return undefined
  task.state = 'done'
  task.result = result
  task.endedAt = at
  plan.updatedAt = at
  return task
}

/** Settles a running sub-task as failed, then skips everything behind it. */
export function failSubtask(plan: PlanRun, id: string, reason: string, at: string): { failed?: Subtask; blocked: Subtask[] } {
  const task = plan.subtasks.find(item => item.id === id)
  if (!task || (task.state !== 'running' && task.state !== 'waiting')) return { blocked: [] }
  task.state = 'failed'
  task.reason = reason
  task.endedAt = at
  plan.updatedAt = at
  return { failed: task, blocked: blockDependents(plan, id, 'blocked by a failed item') }
}

/**
 * Settles the plan once every sub-task has, and says how it went.
 *
 * `done` needs every item done; `partial` some done; `failed` none. `stopped` is set by a person's stop and is never
 * derived here, so a plan a person ended cannot be re-labelled by a late report.
 */
export function settlePlan(plan: PlanRun, at: string): PlanState {
  if (plan.state === 'stopped') return plan.state
  if (!settledPlan(plan)) {
    plan.state = plan.subtasks.some(task => task.state === 'running') ? 'running' : plan.state
    return plan.state
  }
  const done = plan.subtasks.filter(task => task.state === 'done').length
  plan.state = done === plan.subtasks.length ? 'done' : done === 0 ? 'failed' : 'partial'
  plan.updatedAt = at
  return plan.state
}

/** The moment this round must have finished by, counting from when it was queued. */
/** A timestamp in milliseconds. One that cannot be read is read as "long ago": a broken record expires, it does not live forever. */
const stamp = (value: string | undefined): number => {
  const ms = value === undefined ? Number.NaN : Date.parse(value)
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
}
export const planDeadline = (plan: PlanRun): number => stamp(plan.createdAt) + plan.limits.totalTimeoutMs

/** The moment a running sub-task must have finished by, counting from when it started. */
export function subtaskDeadline(plan: PlanRun, task: Subtask): number | undefined {
  if (!task.startedAt) return undefined
  return Math.min(stamp(task.startedAt) + plan.limits.subtaskTimeoutMs, planDeadline(plan))
}

/** Whether the round as a whole has run out of time. */
export const planExpired = (plan: PlanRun, now: string): boolean => stamp(now) > planDeadline(plan)

/** Whether a running sub-task has run out of time. */
export function subtaskExpired(plan: PlanRun, task: Subtask, now: string): boolean {
  const deadline = subtaskDeadline(plan, task)
  return deadline !== undefined && stamp(now) > deadline
}