/**
 * The line a Session gets when an Eval could not judge the message it queued.
 *
 * An Eval that expires past its last requeue records an `unavailable` Decision with the `timeout` reason and queues
 * nothing: the request the person wrote disappears with no trace they can see. This module is the one place that tells
 * them, through the Trigger's own Channel rather than a path invented here, so a `dsh` reply lands in the Session the
 * message came from while a Source whose Channel this layer does not write to is left alone.
 */
import { key, type Decision, type DomainEvent, type OutboundMessage, type Repositories, type Trigger } from '../core/index.ts'
import { family } from '../kv.ts'
import type { SendResult } from '../sources/kind.ts'
import { SOURCE } from '../sources/dsh-trigger.ts'
import type { Store } from './store.ts'

/**
 * Decisions already announced.
 *
 * `decision.recorded` fires once per Decision, but a restarted host can replay the event while reading its state, and a
 * person must not read the same apology twice. The value is when it was written, which also makes the record readable
 * while debugging why a notice is missing.
 */
export const evalNoticeKey = family<number, [decision: string]>('eval-notice:')

/** The notice's fixed ends; what sits between them is trimmed so the whole line stays within 60 characters. */
const BEFORE = '评估超时未处理：「'
const AFTER = '」，再说一次就重新判断。'
/** How much of the message the notice quotes, its ellipsis included. */
const QUOTE = 60 - BEFORE.length - AFTER.length
/** What the notice quotes when the message holds no text at all, such as an attachment alone. */
const EMPTY = '(没有文字)'

/** Compresses runs of whitespace, trims, and cuts to the quote length, counting characters rather than UTF-16 units. */
export function quote(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return EMPTY
  const characters = Array.from(flat)
  return characters.length <= QUOTE ? flat : `${characters.slice(0, QUOTE - 1).join('')}…`
}

/** The one line a Session reads when its message timed out: what was not processed, and that saying it again re-judges. */
export const evalTimeoutNotice = (text: string): string => `${BEFORE}${quote(text)}${AFTER}`

/** What announcing a Decision needs: the records it reads, the memory that keeps it once, and the Channel it sends through. */
export interface EvalNoticeHost {
  /** Reads the recorded Decision and the Trigger whose text the notice quotes. */
  readonly store: Pick<Repositories, 'decisions' | 'triggers'>
  /** Whether this Decision was announced before, and the record that makes that true across a restart. */
  readonly announced: { has(decisionId: string): boolean; add(decisionId: string): void; clear(decisionId: string): void }
  /** Sends through the Trigger's Channel; a Source with none answers `gone` or `waiting`, which is no failure to record. */
  readonly send: (message: OutboundMessage) => Promise<SendResult>
}

/** Binds the announcement record to the store's key-value table. */
export function announcedNotices(store: Pick<Store, 'get' | 'set' | 'delete'>): EvalNoticeHost['announced'] {
  return { has: id => store.get(evalNoticeKey(id)) !== undefined, add: id => store.set(evalNoticeKey(id), Date.now()),
    clear: id => store.delete(evalNoticeKey(id)) }
}

/** The Trigger worth answering: one a person wrote, on a Source whose Channel this layer writes to. */
const answerable = (triggers: readonly Trigger[]): Trigger | undefined =>
  triggers.find(item => item.human && !!item.channel && item.channel.source === SOURCE)

/**
 * Announces an `unavailable` Decision that dropped its Triggers, once.
 *
 * Only the `timeout` reason drops them: the other unavailable Decisions queue their Triggers for a fresh Eval, so the
 * message is not lost and a notice would tell the person something untrue. The announcement is recorded before the send
 * so a replayed event cannot produce a second notice while the first is still in flight, and cleared again when the send
 * fails, so a notice that never went out is not remembered as one.
 * @param host - the records, the announcement memory and the Channel.
 * @param event - the domain event the Engine emitted.
 */
export async function evalNotice(host: EvalNoticeHost, event: DomainEvent): Promise<void> {
  if (event.type !== 'decision.recorded' || event.data.kind !== 'unavailable') return
  const decision: Decision | undefined = host.store.decisions.get(event.data.decisionId)
  if (!decision?.reason.some(reason => reason.code === 'timeout')) return
  const trigger = answerable(decision.triggerIds.flatMap(id => { const found = host.store.triggers.get(id); return found ? [found] : [] }))
  if (!trigger?.channel || host.announced.has(decision.id)) return
  host.announced.add(decision.id)
  // The id names the Decision, so the Channel's own deduplication agrees with this record about what was already said.
  const message: OutboundMessage = { id: key('eval-notice', decision.id), channel: trigger.channel, text: evalTimeoutNotice(trigger.text), kind: 'notice', version: 1 }
  try { await host.send(message) } catch (error) { host.announced.clear(decision.id); throw error }
}