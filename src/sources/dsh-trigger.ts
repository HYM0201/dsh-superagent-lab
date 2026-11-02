/**
 * Where the `dsh` Source maps a DSH Session's messages onto the domain.
 *
 * One Session is one Thread, and each human message in it is a Trigger. The Source listens to Sessions a deployment
 * named, so a conversation reaches the agent only when someone chose it.
 *
 * The host's own sessions are one process and one OS user, so every message here came from that user; the Source
 * therefore names one actor, `local-user`, rather than inventing an identity per person that the host cannot verify.
 */
import type { ThreadRef, Trigger } from '../core/index.ts'
import { key } from '../core/index.ts'

/** The Source kind, and the prefix of every Thread and Trigger key it produces. */
export const SOURCE = 'dsh'
/** The actor a message from this host carries; the Policy's allowed list names it to permit work. */
export const LOCAL_USER = 'local-user'

/** A message in a Session, as the Source reads it from the Session's own log. */
export interface SessionMessage {
  /** The message's own id, which makes a Trigger id stable across a restart. */
  id: string
  /**
   * Who wrote it: the person at this host, the Session's own model answering, or a plugin and the harness attaching
   * context. `injected` is kept as its own case rather than treated as a person's words, and it produces no Trigger.
   */
  from: 'user' | 'assistant' | 'injected'
  /** When it was written, as the Session recorded it. */
  at: string
  /** The text the message holds, without attachments. */
  text: string
  /** The Session's own event sequence number, so two reads of one message agree. */
  seq: number
}

/** The Thread a Session is: one Session, one Thread, with a stable key. */
export const sessionThread = (sessionId: string): ThreadRef => ({ source: SOURCE, id: sessionId })

/** The Trigger id of one message, stable so a re-read stores it once. */
export const messageTriggerId = (sessionId: string, messageId: string): string => key(SOURCE, sessionId, messageId)

/**
 * Translates one human message into a Trigger.
 *
 * A message from the Session's model produces none: the agent does not answer itself, and a formal answer is the
 * Channel's write, not a request. `addressed` is `direct` because the person wrote it in this Session, which is where
 * the agent reads, so the Gate treats an allowed sender's message as an explicit request.
 * @param message - the message as the Session's log holds it.
 * @param sessionId - the Session it belongs to, which is its Thread.
 */
export function sessionTrigger(message: SessionMessage, sessionId: string): Trigger | undefined {
  if (message.from !== 'user') return undefined
  const thread = sessionThread(sessionId)
  return {
    id: messageTriggerId(sessionId, message.id),
    source: SOURCE,
    threads: [thread],
    actor: { source: SOURCE, id: LOCAL_USER },
    human: true,
    addressed: 'direct',
    at: message.at,
    text: message.text,
    channel: { source: SOURCE, thread: `${SOURCE}:${sessionId}`, address: { sessionId, messageId: message.id } },
    meta: { sessionId, messageId: message.id, seq: message.seq },
  }
}
