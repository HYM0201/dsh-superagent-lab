import { describe, expect, it, vi } from 'vitest'
import { Planner } from '../src/app/planning.ts'
import type { Ticket } from '../src/core/index.ts'

const limits = { maxSubtasks: 3, subtaskTimeoutMs: 1_200_000, totalTimeoutMs: 3_600_000 }

const ticket = (overrides: Partial<Ticket> = {}): Ticket =>
  ({
    id: 'tkt-1',
    title: '写三份周报',
    taskKind: 'writer',
    ...overrides,
  }) as Ticket

const request = { ticket: ticket(), request: '写三份周报，分别给三个组', scope: 'H:\\study', maxSubtasks: 3 }

const reply = (subtasks: unknown[]): string => JSON.stringify({ subtasks })

const one = [{ id: 'a', title: '写一组的周报', task_kind: 'writer', depends_on: [], artifacts: ['H:\\study\\a.md'] }]
const two = [
  ...one,
  { id: 'b', title: '写二组的周报', task_kind: 'writer', depends_on: ['a'], artifacts: [] },
]

describe('planning a ticket', () => {
  it('keeps the first answer when it can be run', async () => {
    const ask = vi.fn(async (_prompt: string, _signal: AbortSignal) => reply(one))
    const { attempts, draft } = await new Planner(ask).plan(request, new AbortController().signal)
    expect(attempts).toBe(1)
    expect(draft.subtasks).toHaveLength(1)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]![0]).toContain('写三份周报，分别给三个组')
  })

  it('asks once more with the complaint when the answer could not be run', async () => {
    const ask = vi.fn(async (prompt: string, _signal: AbortSignal) => (prompt.includes("could not be run") ? reply(two) : "I would split it in three."))
    const { attempts, draft, prompt } = await new Planner(ask).plan(request, new AbortController().signal)
    expect(attempts).toBe(2)
    expect(draft.subtasks).toHaveLength(2)
    expect(prompt).toContain('could not be run')
    expect(ask.mock.calls[1]![0]).toContain('no JSON object')
  })

  it('names the impossible graph in the retry, so a cycle can be corrected', async () => {
    const loop = [
      { id: 'a', title: '一', task_kind: 'writer', depends_on: ['b'], artifacts: [] },
      { id: 'b', title: '二', task_kind: 'writer', depends_on: ['a'], artifacts: [] },
    ]
    const ask = vi.fn(async (_prompt: string, _signal: AbortSignal) => (ask.mock.calls.length === 1 ? reply(loop) : reply(two)))
    const { attempts } = await new Planner(ask).plan(request, new AbortController().signal)
    expect(attempts).toBe(2)
    expect(ask.mock.calls[1]![0]).toContain('can never start')
  })

  it('gives up after the second unusable answer, rather than asking a third time', async () => {
    const ask = vi.fn(async () => 'no json here')
    await expect(new Planner(ask).plan(request, new AbortController().signal)).rejects.toThrow('no JSON object')
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('does not retry a call that failed, because asking again cannot reach a provider', async () => {
    const ask = vi.fn(async (_prompt: string, _signal: AbortSignal) => {
      throw new Error('The planning call finished without an answer: error')
    })
    await expect(new Planner(ask).plan(request, new AbortController().signal)).rejects.toThrow('without an answer')
    expect(ask).toHaveBeenCalledTimes(1)
  })

  it('refuses a plan larger than this host will run', async () => {
    const four = [
      ...two,
      { id: 'c', title: '三', task_kind: 'writer', depends_on: [], artifacts: [] },
      { id: 'd', title: '四', task_kind: 'writer', depends_on: [], artifacts: [] },
    ]
    const ask = vi.fn(async (_prompt: string, _signal: AbortSignal) => reply(four))
    await expect(new Planner(ask).plan(request, new AbortController().signal)).rejects.toThrow('more than the 3 allowed')
  })

  it('builds a running plan with the host ids, and keeps the model order', async () => {
    const ask = vi.fn(async () => reply(two))
    const planner = new Planner(ask)
    const attempt = await planner.plan(request, new AbortController().signal)
    const run = planner.run(attempt, 'run-1', limits, '2026-11-05T00:00:00.000Z')
    expect(run.state).toBe('running')
    expect(run.subtasks.map(task => task.id)).toEqual(['t1', 't2'])
    expect(run.subtasks[1]!.dependsOn).toEqual(['t1'])
    expect(run.subtasks.every(task => task.state === 'waiting')).toBe(true)
    expect(run.limits).toEqual(limits)
  })
})