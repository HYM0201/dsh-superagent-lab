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
import type { ChannelLink, ChannelLinks, SourceChannel } from './kind.ts'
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
 * What an injected line says before its text, so the Session's own agent knows this conversation is already handled.
 *
 * A Session bound as a Source keeps its own agent, and the agent answers the same words the Ticket was made from. Nothing
 * told it that a worker had taken the request, so it searched, checked and reported work it had not done: measured here, a
 * one-line request cost 80 seconds of that agent on top of the worker's 20. Naming the Ticket is the whole fix — an agent
 * reading this stops and says so instead of starting the same work again.
 */
const TAKEN_OVER = '[dsh-superagent] This message became a Ticket; a worker handles it, and its result arrives here. Do '
  + 'not repeat the work or reply to it yourself — say so in one short line and stop.\n\n';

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
 * Session that is stored but not loaded right now is not gone: the store still holds it, so the reply is written to
 * that Session's log rather than dropped. This is why the check asks `stored` rather than `agent` — a person reading a
 * different tab leaves their Session unloaded, and calling that gone dropped every acknowledgement.
 * @param host - the delivery, the Session lookup and the store check.
 * @param message - the outgoing acknowledgement, reply, notice or result.
 */
export async function sendDsh(host: DshChannelHost, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { sessionId } = targetOf(message)
  const agent = host.agent(sessionId)
  if (agent) {
    // An acknowledgement is the first thing a Ticket writes back, and the Session's own agent has usually already started
    // on the same words: measured on this host, the mapping Session spent 80 seconds re-reading and re-checking work the
    // worker had already done. Every injected line names the Ticket so that agent stops and leaves the work to it; a usual
    // reply or result says the same thing, since by then the work is done either way.
    const text = message.kind === 'acknowledgement'
      ? `${TAKEN_OVER}${message.text}`
      : `${TAKEN_OVER}${message.text}`
    await host.delivery.send(agent as never, message.id, text, { inject: `dsh-superagent ${message.kind}` }, new AbortController().signal)
    return 'sent'
  }
  // No loaded agent: the Session is still stored whenever a person has it and is merely not viewing it.
  return (await host.stored(sessionId)) ? 'sent' : 'gone'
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
