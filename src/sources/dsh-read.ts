/**
 * Reads a `dsh` Thread: the messages of one DSH Session, as an assessment or a worker asks for them.
 *
 * The read is a window over the Session's own persisted log, not a second store. Only text a person or the model wrote
 * is returned: tool results, system prompts and the model's private reasoning are not a conversation's content, and
 * exposing them would both drown the assessment and leak what the person never wrote.
 */
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError, type SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { Trigger } from '../core/index.ts'
import type { ContextMessage, ContextPart, ContextPartName, ThreadContext } from './kind.ts'
import type { SessionMessage } from './dsh-trigger.ts'

/** Events read per page, matching the `read` limit `app/delivery.ts` uses for a Session's history. */
const PAGE = 512
/** Characters one message may keep in a page, so a long paste does not crowd out its neighbours. */
const MESSAGE_CHARS = 1200

/** The text of a message, with its non-text attachments named rather than silently dropped. */
function textOf(parts: readonly { type: string; text?: string }[]): string {
  return parts.flatMap(part => part.type === 'text' && part.text ? [part.text] : part.type === 'image' ? ['[image]'] : []).join('\n')
}

/**
 * Reads one Session's messages through its persisted log.
 *
 * `SessionEvent` carries `data` as a `UserMessage` for `user/message` and a model message for `assistant/message`; both
 * hold `content` parts and an id, which is what a Trigger is keyed on. A message written by this plugin is the agent's
 * own reply, so it is returned as conversation text but never becomes a Trigger of its own.
 */
export async function sessionMessages(persistence: SessionPersistence, sessionId: string): Promise<SessionMessage[]> {
  await using handle = await persistence.open(SessionId(sessionId), 'read')
  const messages: SessionMessage[] = []
  for (let offset = 0; ; ) {
    const { events } = await handle.read(offset, PAGE)
    if (!events.length) break
    for (const event of events) collect(event, messages)
    offset += events.length
  }
  return messages
}

/** Adds one event's message, when it is one, to the list; kept apart so the paging loop stays plain. */
/**
 * The kinds a Session records for messages nobody typed: the harness's own runtime and time notes, and the plugins that
 * hang context on a turn. A Session stores them as `user/message` events beside the person's own words, so a reader that
 * treated every such event as a request asked the model to judge 27 notes for every 11 things a person actually said —
 * measured on this host, and enough slow judgements to make the whole round time out.
 *
 * `dsh-mnemon` is here because that plugin writes its memory snapshot and its recall note as `user/message` events
 * with that kind, and nothing in them is a person's words: measured on one Session, four of its six Triggers were
 * Mnemon and Hindsight notes, each one spending a model call to be judged and ignored.
 *
 * `compact-checkpoint` is a compaction summary of earlier turns. It is the harness talking about the conversation, not
 * a person asking for something, and it is the worst kind to mistake for a request: the summary quotes requests the
 * ticket already carried out, so judging it can start that work a second time. Measured on this host, one checkpoint
 * arrived as a `human`, `addressed: direct` Trigger and resumed a finished ticket.
 */
const INJECTED_KINDS = new Set(['runtime-context', 'time-context', 'skill-catalog', 'agent-instructions', 'model-selection',
  'dsh-mnemon', 'compact-checkpoint'])

/** Whether a message event's source marks it as context a plugin or the harness attached, not a person's words. */
function injected(source: { kind: string; plugin?: unknown } | undefined): boolean {
  if (!source) return false
  if (INJECTED_KINDS.has(source.kind)) return true
  // Any plugin's own note is context it attached; a plugin that speaks on a person's behalf would set `human` itself,
  // and none of the ones installed here does. Plugins name themselves either `plugin` or `plugin:<name>`.
  return source.kind === 'plugin' || source.kind.startsWith('plugin:')
}

function collect(event: SessionEvent, messages: SessionMessage[]): void {
  if (event.type !== 'user/message' && event.type !== 'assistant/message') return
  const data = event.data as { id: string; content?: readonly { type: string; text?: string }[]; source?: { kind: string; plugin?: unknown } }
  const source = data.source
  // A message this plugin wrote is the agent's reply, one a person wrote is a request, and one the harness or a plugin
  // attached is neither: judging that last kind spends a model call on context and is what made a round time out.
  const from = source && (source.kind === 'dsh-superagent' || (source.kind === 'plugin' && source.plugin === 'dsh-superagent'))
    ? 'assistant'
    : event.type === 'assistant/message' ? 'assistant'
    : injected(source) ? 'injected' : 'user'
  messages.push({ id: data.id, from, at: String(event.time), text: textOf(data.content ?? []), seq: event.seq })
}

/**
 * Whether the store holds a Session by that id, whether or not this process has loaded it as a live agent.
 *
 * `agents` is an in-process registry: a Session a person is not looking at right now is absent from it while still
 * being stored on disk. A Channel that asked only `agents` therefore called every such Session gone and dropped its
 * reply. The store is the authority for whether an id still names a Session, and a wrong id is the one case a retry
 * cannot fix.
 *
 * `stat` answers for one id without the sweep `list` performs over every stored log, which matters because this runs
 * once per reply. A backend raises `SessionPersistenceNotFoundError` for an id it does not hold, and any other refusal
 * means the store could not answer — that is not evidence the Session is gone, so it propagates rather than dropping
 * the reply.
 * @param persistence - the host's Session persistence, which owns the stored logs.
 * @param sessionId - the id to look for.
 */
export async function storedSession(persistence: SessionPersistence, sessionId: string): Promise<boolean> {
  try {
    await persistence.stat(SessionId(sessionId))
    return true
  } catch (error) {
    if (error instanceof SessionPersistenceNotFoundError) return false
    throw error
  }
}

/** Cuts a message for a context page, keeping its start and telling the reader how much more it holds. */
const capped = (text: string): string => text.length <= MESSAGE_CHARS ? text : `${text.slice(0, MESSAGE_CHARS)}… (${text.length} characters)`

/**
 * The Thread context an assessment reads.
 *
 * A Session is a flat conversation: `thread` returns the messages in order, `root` the person's first message, and
 * `parent` nothing, because a Session's messages answer the one before them rather than an explicit parent. A cursor is
 * the message count already read, so a second page continues where the first stopped.
 * @param persistence - the host's Session persistence, which owns the stored logs.
 * @param listened - whether the Source still lists the Session, rechecked before every read.
 */
export function dshThreadContext(persistence: SessionPersistence, listened: (sessionId: string) => boolean): ThreadContext<Record<string, unknown>> {
  const sessionOf = (trigger: Trigger): string => {
    const sessionId = trigger.meta.sessionId
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('The Trigger names no Session')
    if (!listened(sessionId)) throw new Error(`The dsh Source no longer listens to ${sessionId}`)
    return sessionId
  }
  return {
    messageId: trigger => String(trigger.meta.messageId ?? ''),
    async read(_commands, trigger, part: ContextPartName, cursor): Promise<ContextPart> {
      const sessionId = sessionOf(trigger)
      const all = await sessionMessages(persistence, sessionId)
      const people = all.filter(message => message.from === 'user')
      const shown = part === 'root' ? people.slice(0, 1) : part === 'parent' ? [] : all
      const start = cursor ? Number(cursor) : 0
      const page = shown.slice(start, start + PAGE)
      const messages: ContextMessage[] = page.map(message => ({ id: message.id, from: message.from === 'user' ? 'local-user' : 'agent',
        at: new Date(Number(message.at)).toISOString(), text: capped(message.text) }))
      const next = start + page.length < shown.length ? String(start + page.length) : undefined
      return { messages, ...(next ? { next } : {}), body: { messages: messages.map(message => ({ id: message.id, from: message.from, at: message.at,
        text: message.text })) } }
    },
  }
}
