/**
 * An Assignment has to say which model its worker runs on.
 *
 * Measured on this host: every worker ran on the main model, and nothing in the Ticket said whether that was the route
 * for its kind choosing that model or every candidate being unreachable. A routing feature nobody can read back is a
 * routing feature nobody can verify — so the choice is stored on the Assignment when the launch resolves it.
 *
 * Two claims, because the first one alone is cheap to satisfy. "It wrote something down" needs only that the field
 * exists; "it wrote down the model this kind asked for" is the one that catches a launch handing every kind the same
 * model, which is exactly the state this host shipped in.
 */
import { describe, expect, it, vi } from 'vitest'
import { feishu, startRuntime } from './fixtures/host.ts'

describe('the model an Assignment runs on', () => {
  it('is recorded when its worker launches, with the provider and whether the route or the main model supplied it', async () => {
    const h = await startRuntime()
    try {
      const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一'))
      const stored = h.runtime.store.tickets.get(ticket.id)!
      const assignment = stored.assignments.at(-1)!
      // The fixture host names no main model, so the values are empty strings; what this test pins is that the launch
      // wrote the choice down at all, and which of the two sources supplied it. `model-route.spec.ts` owns the question
      // of which candidate wins.
      expect(assignment.model).toBeDefined()
      expect(typeof assignment.model!.provider).toBe('string')
      expect(typeof assignment.model!.model).toBe('string')
      expect(['route', 'main']).toContain(assignment.model!.source)
    } finally { await h.stop() }
  })

  it('is the model its kind asked for, not the main model, when the route can supply one', async () => {
    // A route that names a different model for each kind, and a main model none of them names: any launch that ignores
    // the kind, or reads the wrong entry, records the main model and fails here.
    const ROUTE = {
      code: [{ provider: 'acme', model: 'coder' }],
      writer: [{ provider: 'acme', model: 'writer' }],
      research: [{ provider: 'acme', model: 'reader' }],
      ops: [{ provider: 'acme', model: 'runner' }],
    }
    const h = await startRuntime(seeded => {
      const settings = seeded.settings()
      seeded.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'acme', model: 'main' }, route: ROUTE } })
    })
    try {
      const trigger = feishu('1', '@bot 修一下回归')
      h.runtime.receive(trigger)
      await h.runtime.idle()
      const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix',
        acknowledgement: '收到。', task_kind: 'code' })
      await h.runtime.idle()
      const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
      expect(ticket.taskKind).toBe('code')
      // `resolveCallConfig` in the fixture is the identity, so the recorded value is the candidate's own: this reads the
      // route entry, not a stand-in for it.
      expect(ticket.assignments.at(-1)!.model).toEqual({ provider: 'acme', model: 'coder', source: 'route' })
    } finally { await h.stop() }
  })

  it('follows the choice a rebuilt worker Session makes, which a provider that came back can change', async () => {
    // A launch records the candidate it picked. If the Session is deleted afterwards and rebuilt during a delivery, the
    // route is resolved again — a provider that was unreachable then can be reachable now — and the recorded model has to
    // follow that second choice, or the Ticket names a model its worker is not running.
    const ROUTE = { code: [], writer: [], research: [], ops: [{ provider: 'acme', model: 'runner' }] }
    const h = await startRuntime(seeded => {
      const settings = seeded.settings()
      seeded.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'acme', model: 'main' }, route: ROUTE } })
    })
    try {
      const trigger = feishu('1', '@bot 修一下回归')
      h.runtime.receive(trigger)
      await h.runtime.idle()
      const accepted = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix',
        acknowledgement: '收到。', task_kind: 'ops' })
      await h.runtime.idle()
      const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
      expect(ticket.assignments.at(-1)!.model).toEqual({ provider: 'acme', model: 'runner', source: 'route' })
      // The provider starts answering differently, as one does when a channel that was down comes back. Without a change
      // of answer the two resolutions are indistinguishable and this test would pass whichever line ran.
      const llm = h.ctx.reflect.get('llm') as { resolveCallConfig: ReturnType<typeof vi.fn> }
      llm.resolveCallConfig.mockImplementation(async (value: unknown) => ({ ...value as object, model: 'runner-after' }))
      // The worker's Session goes away, as a person deleting it in the panel does. The next delivery rebuilds it.
      h.agents.get(`worker-${ticket.id}` as never)!.status = 'idle'
      h.agents.delete(`worker-${ticket.id}` as never)
      h.runtime.receive(feishu('2', '再补一句', { mentions: [], root_id: 'om_1', sender_id: 'ou_guest' }))
      await h.runtime.idle()
      expect(h.agents.has(`worker-${ticket.id}` as never)).toBe(true)
      // Rebuilding resolved the route again, and the Assignment follows that second resolution rather than the first.
      expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.model)
        .toEqual({ provider: 'acme', model: 'runner-after', source: 'route' })
    } finally { await h.stop() }
  })
})
