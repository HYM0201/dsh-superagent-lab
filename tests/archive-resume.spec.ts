/**
 * The archive sweep and a Ticket's resume, together.
 *
 * `archive-restore.spec.ts` covers `restoreArchived` itself: the moves, the idempotence, the shared-root case. None of that
 * notices whether a launch ever calls it — measured, deleting the call from `launch` left all four of those green, so a
 * resumed Ticket still launched beside its files. This spec drives the real Runtime: a Ticket ends, a sweep moves its
 * directory away, and a person's later message must put it back before the worker starts.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ARCHIVE_DIRECTORY } from '../src/executor/dsh.ts'
import { feishu, startRuntime } from './fixtures/host.ts'

describe('a sweep that archived an ended Ticket\'s directory', () => {
  it('puts the directory back before a person\'s later message resumes the work', async () => {
    const h = await startRuntime()
    try {
      const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
      const workspace = ticket.execution!.directory
      // The worker writes something the resume will need: this is what a launch beside the files would lose.
      writeFileSync(join(workspace, 'progress.md'), 'the work so far')
      await h.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: '停在这里' })
      expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeDefined()

      // What `scripts/archive-tickets.mjs` does to an ended Ticket's directory.
      mkdirSync(join(dirname(workspace), ARCHIVE_DIRECTORY), { recursive: true })
      renameSync(workspace, join(dirname(workspace), ARCHIVE_DIRECTORY, basename(workspace)))
      expect(existsSync(workspace)).toBe(false)

      // A person carrying on with the work that just ended is what resumes it now.
      h.runtime.receive(feishu('2', '继续', { root_id: 'om_1', mentions: [], sender_id: 'ou_guest' }))
      await h.runtime.idle()

      const stored = h.runtime.store.tickets.get(ticket.id)!
      expect(stored.ended).toBeUndefined()
      // Back where the Ticket records it, with what it held, and no second copy beside it.
      expect(existsSync(join(workspace, 'progress.md'))).toBe(true)
      expect(existsSync(join(dirname(workspace), ARCHIVE_DIRECTORY, basename(workspace)))).toBe(false)
    } finally { await h.stop() }
  })
})
