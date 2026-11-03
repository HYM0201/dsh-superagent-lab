/**
 * An Assignment has to say which model its worker runs on.
 *
 * Measured on this host: every worker ran on the main model, and nothing in the Ticket said whether that was the route
 * for its kind choosing that model or every candidate being unreachable. A routing feature nobody can read back is a
 * routing feature nobody can verify — so the choice is stored on the Assignment when the launch resolves it.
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
})