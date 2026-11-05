/**
 * What a model may say about a plan, and the checks that decide whether what it said can be run.
 *
 * The split matters: the schema checks the *shape* of the answer, and `planFrom` checks the *graph* — duplicates, unknown
 * dependencies, cycles and the configured ceiling. Only the second kind can be explained to the model in a retry prompt,
 * and only the second kind is worth retrying: a malformed JSON object and a plan that loops are different failures.
 */
import { z } from 'zod'
import type { Subtask } from './plan.ts'

/**
 * One sub-task as the model writes it.
 *
 * Deliberately narrow. It carries what the work is, never who may do it: no mandate, no approval, no session, no
 * assignment, no report path. A plan that could name those would be a second authorization path, and the whole point of
 * putting planning behind the Ticket is that it inherits the Ticket's permission instead of inventing its own.
 */
export const PlanDraftSchema = z
  .object({
    subtasks: z
      .array(
        z
          .object({
            /** The model's own handle for the item, used only to express `depends_on` inside this answer. */
            id: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/, 'A short local id, letters, digits, dash or underscore'),
            title: z.string().trim().min(1).max(160),
            task_kind: z.enum(['code', 'writer', 'research', 'ops']),
            depends_on: z.array(z.string()).max(16).default([]),
            artifacts: z.array(z.string().trim().min(1).max(300)).max(8).default([]),
            acceptance: z.string().trim().max(500).optional(),
          })
          .strict(),
      )
      .max(24),
  })
  .strict()

export type PlanDraft = z.infer<typeof PlanDraftSchema>

/**
 * Reads the JSON object out of a model answer, tolerating a code fence or a sentence around it.
 *
 * Same contract as the assessment parser: the text between the first `{` and the last `}` is what is parsed, so a model
 * that wraps its JSON still produces a usable plan, and one that answers in prose fails with a message a retry can quote.
 */
export function parsePlanDraft(text: string): PlanDraft {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('the answer held no JSON object')
  let value: unknown
  try {
    value = JSON.parse(text.slice(start, end + 1))
  } catch (error) {
    throw new Error(`the answer was not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return PlanDraftSchema.parse(value)
}

/**
 * Turns a draft into runnable sub-tasks, assigning host ids and checking the graph.
 *
 * The ids the model used (`a`, `b`, …) live only inside the draft. What is stored is `t1`, `t2`, … by position, so a
 * later retry, a resent answer or a resumed plan cannot collide with the ids already handed to workers, and the order a
 * person sees is the order the model wrote.
 *
 * Rejected, each with its own message because the message is what the retry prompt quotes back: an empty plan, more items
 * than the setting allows, a repeated local id, a dependency on something that is not in the plan, an item depending on
 * itself, and any cycle — checked over the whole graph, including parts nothing depends on.
 */
export function planFrom(draft: PlanDraft, limits: { maxSubtasks: number }): Subtask[] {
  const items = draft.subtasks
  if (!items.length) throw new Error('the plan is empty')
  if (items.length > limits.maxSubtasks) {
    throw new Error(`the plan has ${items.length} sub-tasks, more than the ${limits.maxSubtasks} allowed`)
  }
  const byLocal = new Map<string, number>()
  items.forEach((item, index) => {
    if (byLocal.has(item.id)) throw new Error(`two sub-tasks share the local id "${item.id}"`)
    byLocal.set(item.id, index)
  })
  for (const item of items) {
    for (const dependency of item.depends_on) {
      if (dependency === item.id) throw new Error(`sub-task "${item.id}" depends on itself`)
      if (!byLocal.has(dependency)) throw new Error(`sub-task "${item.id}" depends on "${dependency}", which is not in the plan`)
    }
  }
  checkAcyclic(items, byLocal)
  const hostId = (local: string): string => `t${(byLocal.get(local) ?? 0) + 1}`
  return items.map((item, index) => ({
    id: hostId(item.id),
    index: index + 1,
    title: item.title,
    taskKind: item.task_kind,
    dependsOn: item.depends_on.map(hostId),
    artifacts: item.artifacts,
    ...(item.acceptance ? { acceptance: item.acceptance } : {}),
    state: 'waiting' as const,
  }))
}

/**
 * Kahn's algorithm over the draft, used only as a check: a plan with a cycle leaves items unvisited.
 *
 * The message names the items that could never start, because telling a model "there is a cycle" is not enough for it to
 * fix the answer, while naming them is. The model's own order is what gets stored — a topological order would silently
 * rearrange the items a person reads.
 */
function checkAcyclic(items: PlanDraft['subtasks'], byLocal: Map<string, number>): void {
  const remaining = new Map(items.map((item, index) => [`t${index + 1}`, item.depends_on.length]))
  const dependents = new Map<string, string[]>()
  for (const [local, index] of byLocal) {
    for (const dependency of items[index]!.depends_on) {
      const key = `t${(byLocal.get(dependency) ?? 0) + 1}`
      dependents.set(key, [...(dependents.get(key) ?? []), `t${index + 1}`])
    }
  }
  const ready = [...remaining].filter(([, count]) => count === 0).map(([id]) => id)
  const order = new Map<string, number>()
  while (ready.length) {
    const id = ready.shift()!
    order.set(id, order.size)
    for (const next of dependents.get(id) ?? []) {
      const count = (remaining.get(next) ?? 1) - 1
      remaining.set(next, count)
      if (count === 0) ready.push(next)
    }
  }
  if (order.size !== items.length) {
    const stuck = items
      .map((item, index) => ({ id: item.id, host: `t${index + 1}` }))
      .filter(item => !order.has(item.host))
      .map(item => item.id)
    throw new Error(`the plan loops: ${stuck.join(', ')} can never start because they depend on each other`)
  }
}