/**
 * A card written again: the same message id with a newer version.
 *
 * Two things used to make that silently do nothing, and both are checked here in the direction that catches them. The
 * receipt store recorded a message with `INSERT OR IGNORE`, so a newer version of an id it already held was dropped on
 * the floor while the call reported success. And the `dsh` Channel deduplicated by message id alone, so its delivery
 * skipped the newer text as already written. Either one alone makes a card that cannot be updated.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import { removeTree } from './fixtures/remove.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-card-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); removeTree(directory) })

const channel = { source: 'github', thread: 'github:12', address: { number: '12' } }
const message = (version: number, text = 'Draft', extra: Partial<OutboundMessage> = {}): OutboundMessage =>
  ({ id: 'card-1', channel, text, kind: 'notice', version, ...extra })
/** The receipt's queue position, which decides whether it waits behind the messages that came after it. */
const rowid = (id: string): number => Number(store.db.prepare('SELECT rowid FROM outbox WHERE id = ?').get(id)!.rowid)

describe('a receipt recorded again', () => {
  it('queues the first writing', () => {
    expect(store.receipts.add(message(1))).toBe(true)
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'pending', version: 1, text: 'Draft' })
  })

  it('replaces the content of a receipt that has not gone out, and queues it again', () => {
    // INSERT OR IGNORE used to leave the first text in place here while claiming success. A delivery may have read the
    // older content into memory before it went out, so replacing the row is not enough: the newer content has to be
    // queued again or it is never sent.
    expect(store.receipts.add(message(1))).toBe(true)
    expect(store.receipts.add(message(2, 'Final'))).toBe(true)
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'pending', version: 2, text: 'Final' })
  })

  it('keeps the place in the queue when the newer writing has not gone out', () => {
    expect(store.receipts.add(message(1, 'First'))).toBe(true)
    const first = rowid('card-1')
    store.receipts.add({ ...message(1, 'Second'), id: 'card-2' })
    store.receipts.add(message(2, 'Third'))
    expect(rowid('card-1')).toBe(first)
  })

  it('records a newer writing of what has been sent again as pending, so it goes out', () => {
    expect(store.receipts.add(message(1))).toBe(true)
    store.receipts.settle(message(1), 'sent', '77')
    expect(store.receipts.add(message(2, 'Final'))).toBe(true)
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'pending', version: 2, text: 'Final', ref: '77' })
  })

  it('puts a newer writing at the end of the queue, so it waits behind what came after rather than in front of it', () => {
    // An UPDATE would keep the original rowid, and `behind()` reads rowid order: the newer card would then be delivered
    // before the reply queued while it was being written.
    expect(store.receipts.add(message(1))).toBe(true)
    const before = rowid('card-1')
    store.receipts.add({ ...message(1, 'Later reply'), id: 'card-2' })
    store.receipts.settle(message(1), 'sent', '77')
    store.receipts.add(message(2, 'Final'))
    expect(rowid('card-1')).toBeGreaterThan(rowid('card-2'))
    expect(rowid('card-1')).toBeGreaterThan(before)
  })

  it('leaves a dropped receipt dropped, because its conversation can never take it', () => {
    expect(store.receipts.add(message(1))).toBe(true)
    store.receipts.settle(message(1), 'channelGone')
    expect(store.receipts.add(message(2, 'Final'))).toBe(false)
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'dropped' })
  })

  it('does nothing for the same version twice, so a retry cannot post what it already posted', () => {
    expect(store.receipts.add(message(1))).toBe(true)
    store.receipts.settle(message(1), 'sent', '77')
    expect(store.receipts.add(message(1))).toBe(false)
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'sent' })
  })

  it('does nothing for an earlier version once a newer one has gone out', () => {
    store.receipts.add(message(2, 'Final'))
    store.receipts.settle(message(2), 'sent', '77')
    expect(store.receipts.add(message(1, 'Draft'))).toBe(false)
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'sent', text: 'Final' })
  })

  it('reads a receipt recorded before versions existed as version 1', () => {
    // Receipts written by an older deployment carry no version; comparing them must not treat them as newer than a
    // first writing, and the stored record must stay exactly as it was written.
    const legacy = { id: 'card-0', channel, text: 'Older', kind: 'notice', status: 'sent' }
    store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)').run('card-0', JSON.stringify(legacy))
    expect(store.receipts.add({ ...message(1), id: 'card-0' })).toBe(false)
    expect(store.receipts.get('card-0')).toEqual(legacy)
  })

    it('keeps a reference a version did not bring, so the entry point to editing is not lost', () => {
    store.receipts.add(message(1))
    store.receipts.settle(message(1), 'sent', '77')
    // A later version whose send came back without a reference must keep the one already known.
    store.receipts.settle(message(2), 'sent')
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'sent', ref: '77' })
  })
})

describe('a newer version sent through the dsh channel', () => {
  it('is not skipped as already written', async () => {
    // The delivery remembers what it wrote by request id. Without the version in that id, the newer text is taken for the
    // first one and never reaches the conversation, which is the whole of what an update means there.
    const { sendDsh } = await import('../src/sources/dsh-channel.ts')
    const written: { requestId: string; text: string }[] = []
    const agent = { id: 'session-1' }
    const host = {
      delivery: { send: async (_agent: unknown, requestId: string, text: string) => { written.push({ requestId, text }) } },
      agent: (id: string) => id === 'session-1' ? agent : undefined,
      stored: async () => true,
    }
    const target = { source: 'dsh', thread: 'dsh:session-1', address: { sessionId: 'session-1' } }
    await sendDsh(host as never, { id: 'card-1', channel: target, text: 'Draft', kind: 'notice', version: 1 })
    await sendDsh(host as never, { id: 'card-1', channel: target, text: 'Final', kind: 'notice', version: 2 })
    expect(written.map(item => item.requestId)).toEqual(['card-1', 'card-1#v2'])
    expect(written.map(item => item.text)).toEqual(['Draft', '(v2) Final'])
  })

  it('says nothing for an acknowledgement, whatever its version', async () => {
    const { sendDsh } = await import('../src/sources/dsh-channel.ts')
    const written: string[] = []
    const host = {
      delivery: { send: async (_agent: unknown, requestId: string) => { written.push(requestId) } },
      agent: (id: string) => id === 'session-1' ? { id } : undefined,
      stored: async () => true,
    }
    await sendDsh(host as never, { id: 'ack-1', channel: { source: 'dsh', thread: 'dsh:session-1', address: { sessionId: 'session-1' } },
      text: '收到', kind: 'acknowledgement', version: 2 })
    expect(written).toEqual([])
  })
})


  it('queues the newer writing again while an older one is still in flight, so it is not marked sent without going out', () => {
    // A delivery reads its receipt before `await send` and settles with that snapshot afterwards. A newer version recorded
    // meanwhile must survive that settle: marked sent, it would never be delivered, and the whole point of a version is to
    // be delivered.
    expect(store.receipts.add(message(1, 'v1'))).toBe(true)
    const inFlight = store.receipts.get('card-1')!
    // The newer text arrives while the first send is still out. It has to queue again: nothing has been sent for it.
    expect(store.receipts.add(message(2, 'v2'))).toBe(true)
    store.receipts.settle(inFlight, 'sent', '77')
    // The newer version is still waiting, and the reference the older send got back is kept for it to edit with.
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'pending', version: 2, text: 'v2' })
    store.receipts.settle(message(2, 'v2'), 'sent', '78')
    expect(store.receipts.get('card-1')).toMatchObject({ status: 'sent', version: 2, text: 'v2', ref: '78' })
  })
