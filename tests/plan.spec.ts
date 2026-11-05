import { describe, expect, it } from 'vitest'
import { PlanConfigSchema } from '../src/policy.ts'
import {
  blockDependents,
  failSubtask,
  finishSubtask,
  planDeadline,
  planExpired,
  ready,
  settlePlan,
  settledPlan,
  startSubtask,
  subtaskDeadline,
  subtaskExpired,
  type PlanRun,
} from '../src/core/plan.ts'
import { parsePlanDraft, planFrom } from '../src/core/plan-schema.ts'

const draft = (subtasks: unknown[]): string => JSON.stringify({ subtasks })

const item = (id: string, depends: string[] = [], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title: `the ${id} part`,
  task_kind: 'writer',
  depends_on: depends,
  ...extra,
})

function plan(subtasks: ReturnType<typeof planFrom>, createdAt = '2026-11-05T00:00:00.000Z'): PlanRun {
  return {
    id: 'p1',
    state: 'running',
    limits: { maxSubtasks: 6, subtaskTimeoutMs: 60_000, totalTimeoutMs: 600_000 },
    subtasks,
    createdAt,
    updatedAt: createdAt,
  }
}

describe('a plan written by a model', () => {
  it('keeps the model order and gives each item a host id, whatever the model called it', () => {
    const tasks = planFrom(parsePlanDraft(draft([item('write-summary'), item('build-index'), item('list-diffs')])), {
      maxSubtasks: 6,
    })
    expect(tasks.map(task => [task.id, task.index, task.title])).toEqual([
      ['t1', 1, 'the write-summary part'],
      ['t2', 2, 'the build-index part'],
      ['t3', 3, 'the list-diffs part'],
    ])
    expect(tasks.every(task => task.state === 'waiting')).toBe(true)
  })

  it('translates the model ids inside depends_on into the host ids it assigned', () => {
    const tasks = planFrom(
      parsePlanDraft(draft([item('a'), item('b', ['a']), item('c', ['a', 'b'])])),
      { maxSubtasks: 6 },
    )
    expect(tasks.map(task => task.dependsOn)).toEqual([[], ['t1'], ['t1', 't2']])
  })

  it('accepts a diamond, because two items may wait on the same predecessor', () => {
    const tasks = planFrom(
      parsePlanDraft(draft([item('root'), item('left', ['root']), item('right', ['root']), item('join', ['left', 'right'])])),
      { maxSubtasks: 6 },
    )
    expect(tasks).toHaveLength(4)
    expect(tasks[3]!.dependsOn).toEqual(['t2', 't3'])
  })

  it('reads the answer out of a code fence, and refuses an answer that is only prose', () => {
    const fenced = 'Here it is:\n```json\n' + draft([item('a')]) + '\n```\n'
    expect(planFrom(parsePlanDraft(fenced), { maxSubtasks: 6 })).toHaveLength(1)
    expect(() => parsePlanDraft('I would start by reading the files.')).toThrow(/no JSON object/)
  })

  it('refuses an empty plan, a repeated local id, an unknown dependency and a self-dependency', () => {
    expect(() => planFrom(parsePlanDraft(draft([])), { maxSubtasks: 6 })).toThrow(/the plan is empty/)
    expect(() => planFrom(parsePlanDraft(draft([item('a'), item('a')])), { maxSubtasks: 6 })).toThrow(/share the local id/)
    expect(() => planFrom(parsePlanDraft(draft([item('a', ['ghost'])])), { maxSubtasks: 6 })).toThrow(/which is not in the plan/)
    expect(() => planFrom(parsePlanDraft(draft([item('a', ['a'])])), { maxSubtasks: 6 })).toThrow(/depends on itself/)
  })

  it('refuses a cycle and names the items that could never start', () => {
    const looped = draft([item('a', ['b']), item('b', ['a'])])
    expect(() => planFrom(parsePlanDraft(looped), { maxSubtasks: 6 })).toThrow(/the plan loops: a, b can never start/)
  })

  it('refuses more items than the setting allows instead of truncating the answer', () => {
    const many = draft([item('a'), item('b'), item('c')])
    expect(() => planFrom(parsePlanDraft(many), { maxSubtasks: 2 })).toThrow(/3 sub-tasks, more than the 2 allowed/)
  })

  it('refuses a plan that carries a permission of its own', () => {
    const smuggled = draft([{ ...item('a'), mandate: { strength: 'explicit' } }])
    expect(() => parsePlanDraft(smuggled)).toThrow()
  })
})

const three = (): PlanRun => plan(planFrom(parsePlanDraft(draft([item('a'), item('b'), item('c')])), { maxSubtasks: 6 }))

describe('driving a plan', () => {

  it('offers every independent item at once, and offers nothing twice once it started', () => {
    const run = three()
    expect(ready(run).map(task => task.id)).toEqual(['t1', 't2', 't3'])
    startSubtask(run, 't1', 'as1', '2026-11-05T00:00:10.000Z')
    expect(ready(run).map(task => task.id)).toEqual(['t2', 't3'])
  })

  it('holds an item back until every dependency is done', () => {
    const run = plan(planFrom(parsePlanDraft(draft([item('a'), item('b', ['a'])])), { maxSubtasks: 6 }))
    expect(ready(run).map(task => task.id)).toEqual(['t1'])
    startSubtask(run, 't1', 'as1', '2026-11-05T00:00:10.000Z')
    expect(ready(run)).toEqual([])
    finishSubtask(run, 't1', { state: 'ready', summary: 'wrote it', at: '2026-11-05T00:01:00.000Z' }, '2026-11-05T00:01:00.000Z')
    expect(ready(run).map(task => task.id)).toEqual(['t2'])
  })

  it('skips everything behind a failed item, and keeps an unrelated branch running', () => {
    const run = plan(
      planFrom(parsePlanDraft(draft([item('root'), item('behind', ['root']), item('behind-too', ['behind']), item('beside')])), {
        maxSubtasks: 6,
      }),
    )
    startSubtask(run, 't1', 'as1', '2026-11-05T00:00:10.000Z')
    startSubtask(run, 't4', 'as4', '2026-11-05T00:00:10.000Z')
    const { blocked } = failSubtask(run, 't1', 'the worker crashed', '2026-11-05T00:02:00.000Z')
    expect(blocked.map(task => task.id)).toEqual(['t2', 't3'])
    expect(run.subtasks.map(task => task.state)).toEqual(['failed', 'skipped', 'skipped', 'running'])
    expect(run.subtasks[2]!.reason).toBe('blocked by a failed item: t2')
  })

  it('settles done only when every item did, partial when some did, failed when none did', () => {
    const all = three()
    for (const id of ['t1', 't2', 't3']) {
      startSubtask(all, id, `as-${id}`, '2026-11-05T00:00:10.000Z')
      finishSubtask(all, id, { state: 'ready', summary: 'ok', at: '2026-11-05T00:01:00.000Z' }, '2026-11-05T00:01:00.000Z')
    }
    expect(settledPlan(all)).toBe(true)
    expect(settlePlan(all, '2026-11-05T00:02:00.000Z')).toBe('done')

    const some = three()
    startSubtask(some, 't1', 'as1', '2026-11-05T00:00:10.000Z')
    startSubtask(some, 't2', 'as2', '2026-11-05T00:00:10.000Z')
    startSubtask(some, 't3', 'as3', '2026-11-05T00:00:10.000Z')
    finishSubtask(some, 't1', { state: 'ready', summary: 'ok', at: '2026-11-05T00:01:00.000Z' }, '2026-11-05T00:01:00.000Z')
    failSubtask(some, 't2', 'no', '2026-11-05T00:01:00.000Z')
    failSubtask(some, 't3', 'no', '2026-11-05T00:01:00.000Z')
    expect(settlePlan(some, '2026-11-05T00:02:00.000Z')).toBe('partial')

    const none = three()
    for (const id of ['t1', 't2', 't3']) {
      startSubtask(none, id, `as-${id}`, '2026-11-05T00:00:10.000Z')
      failSubtask(none, id, 'no', '2026-11-05T00:01:00.000Z')
    }
    expect(settlePlan(none, '2026-11-05T00:02:00.000Z')).toBe('failed')
  })

  it('does not re-label a plan a person stopped, however its items settle', () => {
    const run = three()
    run.state = 'stopped'
    startSubtask(run, 't1', 'as1', '2026-11-05T00:00:10.000Z')
    failSubtask(run, 't1', 'stopped by a person', '2026-11-05T00:01:00.000Z')
    expect(settlePlan(run, '2026-11-05T00:02:00.000Z')).toBe('stopped')
  })
})

describe('the clock a plan runs against', () => {
  it('counts the whole round from when it was queued', () => {
    const run = three()
    expect(planDeadline(run)).toBe(Date.parse('2026-11-05T00:10:00.000Z'))
    expect(planExpired(run, '2026-11-05T00:09:59.000Z')).toBe(false)
    expect(planExpired(run, '2026-11-05T00:10:01.000Z')).toBe(true)
  })

  it('counts a sub-task from when it started, and never past the round', () => {
    const run = plan(planFrom(parsePlanDraft(draft([item('a')])), { maxSubtasks: 6 }), '2026-11-05T00:00:00.000Z')
    run.limits.totalTimeoutMs = 90_000
    startSubtask(run, 't1', 'as1', '2026-11-05T00:00:30.000Z')
    const task = run.subtasks[0]!
    // The sub-task allowance would end at +60s, but the round ends at +90s, so the earlier of the two is the round… and
    // the later one when the allowance is shorter.
    expect(subtaskDeadline(run, task)).toBe(Date.parse('2026-11-05T00:01:30.000Z'))
    expect(subtaskExpired(run, task, '2026-11-05T00:01:20.000Z')).toBe(false)
    expect(subtaskExpired(run, task, '2026-11-05T00:01:31.000Z')).toBe(true)
  })

  it('says nothing about a sub-task that has not started', () => {
    const run = three()
    expect(subtaskDeadline(run, run.subtasks[0]!)).toBeUndefined()
    expect(subtaskExpired(run, run.subtasks[0]!, '2030-01-01T00:00:00.000Z')).toBe(false)
  })
})

describe('the settings a plan runs under', () => {
  it('is off by default, with room for six items and one level', () => {
    const config = PlanConfigSchema.parse({})
    expect(config).toEqual({
      enabled: false,
      maxSubtasks: 6,
      maxDepth: 1,
      planningTimeoutSeconds: 240,
      subtaskTimeoutSeconds: 1200,
      totalTimeoutSeconds: 3600,
    })
  })

  it('refuses a second level and a refusal of unknown fields', () => {
    expect(() => PlanConfigSchema.parse({ maxDepth: 2 })).toThrow()
    expect(() => PlanConfigSchema.parse({ recursive: true })).toThrow()
    expect(() => PlanConfigSchema.parse({ maxSubtasks: 0 })).toThrow()
  })

  it('fills the plan block into an executor block that predates it', async () => {
    const { ExecutorConfigSchema } = await import('../src/policy.ts')
    const old = { model: null, route: { code: [], writer: [], research: [], ops: [] }, maxWorkers: 2, directory: '', prepare: '', shell: 'auto', blockedCommands: [], shareDirectory: false }
    expect(ExecutorConfigSchema.parse(old).plan.enabled).toBe(false)
  })
})
describe('a plan whose clock cannot be read', () => {
  const broken = () => ({
    id: 'plan-1',
    state: 'running' as const,
    limits: { maxSubtasks: 6, subtaskTimeoutMs: 60_000, totalTimeoutMs: 60_000 },
    subtasks: planFrom({ subtasks: [{ id: 'a', title: 'A', task_kind: 'writer', depends_on: [], artifacts: [] }] } as never, { maxSubtasks: 6 }),
    createdAt: 'not-a-date',
    updatedAt: 'not-a-date',
  })

  it('treats an unreadable timestamp as already expired, instead of never timing out', () => {
    const plan = broken()
    expect(planExpired(plan, '2026-11-05T00:00:00.000Z')).toBe(true)
    const task = { ...plan.subtasks[0]!, state: 'running' as const, startedAt: 'also not a date' }
    expect(subtaskExpired(plan, task, '2026-11-05T00:00:00.000Z')).toBe(true)
  })
})
