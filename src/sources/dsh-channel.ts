/**
 * The write side of a `dsh` Thread: a reply that lands in the Session a Ticket came from.
 *
 * `dsh-superagent` already owns one way to put text into a Session without making its model answer — the main Session
 * receives notices and relays that way — so this Channel reuses `AgentDelivery` and adds only the lookup and the
 * decision of when a Session is gone. A reply appears in the conversation's history, marked as the agent's own, and
 * does not wake the person's Session: the person reads it when they next look, exactly as a person reading a shared
 * document would.
 */
import type { OutboundMessage } from '../core/index.ts'
import { AgentDelivery } from '../app/delivery.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks, SendResult, SourceChannel } from './kind.ts'
import { SOURCE } from './dsh-trigger.ts'

/** What a `dsh` Channel needs from the host: the delivery that knows each Session's history, and how to find one. */
export interface DshChannelHost {
  /** Delivers a message once per `requestId` into a Session the host holds. */
  readonly delivery: AgentDelivery
  /** The live agent of a Session, or undefined when no Session by that id is loaded. */
  agent(sessionId: string): { id: string } | undefined
  /**
   * Whether the store holds a Session by that id, whether or not this process has loaded it.
   *
   * A Session a person is not looking at right now is stored but absent from `agents`, so asking only `agent()` would
   * call every such Session gone and drop the reply. This is the check that separates a stored Session from a wrong id.
   */
  stored(sessionId: string): Promise<boolean>
}

/**
 * Whether a message is worth waking a bound Session for.
 *
 * A Session's own agent answers the person in the same second the message arrives, so an acknowledgement — "收到：会…" —
 * only makes that agent answer again: measured on this host, one request produced three `已转交` lines, one for the
 * message and one for each acknowledgement or notice injected beside it. What a Session does need is the result, and
 * anything that asks it for a decision; those already say what they are, so they arrive as written.
 */
const worthWriting = (message: OutboundMessage): boolean => message.kind !== 'acknowledgement'

/** The Session a reply goes to, from a Channel address. */
const targetOf = (message: OutboundMessage): { sessionId: string; messageId: string } => {
  const { sessionId, messageId } = message.channel.address
  if (!sessionId) throw new Error('Missing DSH reply Session')
  return { sessionId, messageId: messageId ?? '' }
}

/**
 * Writes a reply into its Session.
 *
 * A reply is injected into the Session's history rather than queued or steered: it must not start the person's model,
 * which would answer the agent in the agent's own loop. The delivery key is the outgoing message's own id, so a retry
 * after a lost acknowledgement cannot duplicate the text.
 *
 * `gone` is answered only when the id names no stored Session at all, which is the one case a retry cannot fix. A
 * Session that is stored but not loaded right now is not gone — the store still holds it — but it also cannot be
 * written: this Channel writes through a live agent, and writing into the stored log behind the harness's back would
 * mean fabricating Session events in a format only the harness may append. So a reply or a notice for such a Session
 * answers `waiting`, which keeps its receipt pending and retries until the person opens it and an agent exists. This is
 * why the check asks `stored` rather than `agent` — a person reading a different tab leaves their Session unloaded, and
 * calling that gone dropped every acknowledgement.
 *
 * An acknowledgement is settled as `sent` in that state on purpose: it is the one kind never written, so there is
 * nothing to wait for.
 * @param host - the delivery, the Session lookup and the store check.
 * @param message - the outgoing acknowledgement, reply, notice or result.
 */
export async function sendDsh(host: DshChannelHost, message: OutboundMessage): Promise<SendResult> {
  const { sessionId } = targetOf(message)
  const agent = host.agent(sessionId)
  if (agent) {
    const version = message.version ?? 1
    if (!worthWriting(message)) return { status: 'sent' }
    // Written as it stands: a reply is the result the person is waiting for, and a notice is an instruction such as
    // "say 批准 to start it". A preamble telling the agent not to repeat the work said the same thing to all of them and
    // left the person reading "已转交" where the result belonged.
    // Queued rather than injected: an injected message waits in the next step of a turn that may never start, so a
        // result written into an idle Session stayed unread until the person happened to write again. A queued message
        // wakes the Session and is read in a turn of its own.
        await host.delivery.send(agent as never, version > 1 ? `${message.id}#v${version}` : message.id,
          version > 1 ? `(v${version}) ${message.text}` : message.text, 'queue', new AbortController().signal)
    return { status: 'sent' }
  }
  // No loaded agent: the Session is still stored whenever a person has it and is merely not viewing it. Nothing can
  // write it here, so say so: `waiting` keeps the receipt pending and the Outbox retries, and the reply lands the moment
  // an agent exists. Settling it as sent was the one silent loss on this path — measured: a stored reply whose Session
  // never came back was recorded as delivered and never written, while the Channel's own comment claimed otherwise.
  if (!(await host.stored(sessionId))) return { status: 'gone' }
  return worthWriting(message) ? { status: 'waiting' } : { status: 'sent' }
}

/**
 * The Channel a `dsh` Source publishes.
 *
 * `allowed` re-checks the current configuration, so a Session a person removed from the list stops receiving replies
 * even for a Ticket that is still open. `link` names the Session rather than inventing a deep link this application
 * does not publish.
 * @param host - the delivery and the Session lookup.
 * @param listed - the Session ids the Source listens to now.
 */
export function dshChannel(host: DshChannelHost, listed: () => readonly string[]): SourceChannel<Record<string, unknown>> {
  return {
    allowed: (address, config) => {
      const sessionId = address.sessionId ?? ''
      const sessions = (config as { sessions?: { id: string }[] }).sessions ?? []
      return !!sessionId && sessions.some(item => item.id === sessionId) && listed().includes(sessionId)
    },
    send: (_ctx, message) => sendDsh(host, message),
    link: (address): ChannelLink => ({
      url: '',
      label: { zh: `会话 ${address.sessionId ?? ''}`, en: `Session ${address.sessionId ?? ''}` },
    }),
  }
}
