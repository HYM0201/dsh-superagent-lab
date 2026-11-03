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
import { describe, expect, it } from 'vitest'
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
})
