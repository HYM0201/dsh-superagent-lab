/**
 * The `dsh` Source: makes a DSH Session a place where a person can ask `dsh-superagent` for work.
 *
 * A deployment names the Sessions this Source listens to. Each Session becomes a Thread, each human message becomes a
 * Trigger, and a Ticket's acknowledgement, question and result are written back into that Session. Nothing here needs
 * GitHub: this Source exists so a deployment can run the Router and its Executors over conversations alone.
 *
 * What a person sees is their own Session, and the agent works beside it. This Source only reads and writes messages,
 * so it does not change the Session's preset, cancel its model's turns, or take over its inbox.
 */
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AgentDelivery } from '../app/delivery.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
import type { SourceRegistry } from './registry.ts'
import { dshChannel } from './dsh-channel.ts'
import { dshThreadContext, sessionMessages, storedSession } from './dsh-read.ts'
import { LOCAL_USER, SOURCE, sessionThread, sessionTrigger } from './dsh-trigger.ts'

export { SOURCE, LOCAL_USER, messageTriggerId, sessionThread, sessionTrigger } from './dsh-trigger.ts'
export { dshChannel, sendDsh } from './dsh-channel.ts'
export { dshThreadContext, sessionMessages, storedSession } from './dsh-read.ts'

/** One Session a deployment listens to, by its id. */
const SessionSchema = z.object({ id: z.string().trim().min(1).max(200) }).strict()
/** The Source's configuration: the Sessions it listens to, and how often it rereads them for messages a listener missed. */
const DshConfigSchema = z.object({
  sessions: z.array(SessionSchema)
    .refine(sessions => new Set(sessions.map(session => session.id)).size === sessions.length, 'Duplicate Session IDs')
    .default([]),
  /** How often the Source rereads a Session's log, in seconds, so a message missed by a live event still arrives. */
  pollSeconds: z.number().int().min(5).max(3600).default(15),
}).strict()
export type DshConfig = z.infer<typeof DshConfigSchema>

/** The Sessions this Source lists right now; empty while its plugin is unloaded or off. */
export const dshSessions = (sources: SourceRegistry): string[] =>
  (sources.instance<DshConfig>(SOURCE)?.config ?? DshConfigSchema.parse({})).sessions.map(session => session.id)

/**
 * The Source kind.
 *
 * `scope` decides membership from the Trigger's own `sessionId` and the saved list, so a message from a Session a person
 * removed is filtered and recorded rather than silently dropped. `observed` is false everywhere: a person writes in a
 * Session they chose to share, and nothing unaddressed arrives from it.
 * @param host - the Session lookup and the delivery a reply uses.
 */
export function createDshKind(host: { delivery: AgentDelivery; agent(sessionId: string): Agent | undefined
  persistence: SourceContextDepsPersistence; listed(): readonly string[] }): SourceKind<DshConfig> {
  const kind: SourceKind<DshConfig> = {
    kind: SOURCE,
    title: { zh: 'DSH 会话', en: 'DSH Session' },
    description: { zh: '把下列 DSH 会话里的本人消息当作请求，并把工单的确认、提问和结果写回该会话。不需要 GitHub。',
      en: 'Treats a person\'s messages in these DSH Sessions as requests, and writes a Ticket\'s acknowledgement, question and result back into that Session. Needs no GitHub.' },
    schema: DshConfigSchema,
    fields: [
      { key: 'sessions', type: 'rows', label: { zh: '接收的会话', en: 'Sessions' },
        hint: { zh: '每个会话是一个线程，其中本人的消息可以发起工作。加入前请用专门的会话：绑定不会关闭该会话原有的智能体行为。',
          en: 'Each Session is one Thread whose human messages may originate work. Use a dedicated Session before adding one: binding does not turn off that Session\'s own agent behavior.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '会话 id', en: 'Session id' } }] },
      { key: 'pollSeconds', type: 'number', advanced: true, min: 5, max: 3600, label: { zh: '补读间隔 / 秒', en: 'Reread interval / seconds' },
        hint: { zh: '每隔多久重读一次会话日志，补上实时监听漏掉的消息。', en: 'How often a Session log is reread, to recover a message the live listener missed.' } },
    ],
    health: ['dsh'],
    scope({ meta }, config) {
      const sessionId = String(meta.sessionId ?? '')
      const listed = config.sessions.some(session => session.id === sessionId)
      return listed ? { listened: true, observed: false, row: sessionId } : { listened: false, reason: 'session_not_listed' }
    },
    channel: dshChannel({ delivery: host.delivery, agent: sessionId => host.agent(sessionId),
    stored: sessionId => storedSession(host.persistence, sessionId) }, () => host.listed()),
    threadContext: dshThreadContext(host.persistence, sessionId => host.listed().includes(sessionId)),
    find: query => ({ threads: [...new Set([...query.matchAll(/dsh:([A-Za-z0-9_-]+)/g)].map(match => `dsh:${match[1]!}`))], terms: [] }),
    policy: {
      unnamed: { person: { zh: '本机用户', en: 'This host\'s user' }, bot: { zh: '智能体', en: 'Agent' } },
      schema: z.object({
        allowed: z.array(z.object({ id: z.string().min(1).max(100), name: z.string().trim().max(100).optional() }).strict())
          .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate actors').default([]),
      }).strict(),
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的人', en: 'People who may originate work' },
        hint: { zh: '本机只有一个用户身份 local-user，因为宿主无法区分同一操作系统账户下的两个人。', en: 'This host has one actor, local-user, because the host cannot tell two people apart under one OS account.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '身份', en: 'Actor' }, pattern: 'local-user' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
      explicit: { zh: '名单里的 local-user 在接收的会话里写消息，就是明确的请求。', en: 'The listed local-user writing in a Session the Source receives is an explicit request.' },
      rows(stored) {
        const config = DshConfigSchema.parse(stored)
        return config.sessions.map(session => ({ id: session.id, label: session.id, note: { zh: '接收', en: 'Received' },
          cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } }))
      },
    },
    environment: {
      variables: [
        { key: 'DSH_SUPERAGENT_DSH_SESSION_ID', description: { zh: '接下工单的 DSH 会话 id；工单不是从 DSH 会话来的时为空',
          en: 'The DSH Session that started the ticket; empty when the ticket did not start in one' } },
        { key: 'DSH_SUPERAGENT_DSH_MESSAGE_ID', description: { zh: '发起该工单的消息 id；工单不是从 DSH 会话来的时为空',
          en: 'The message that started the ticket; empty when the ticket did not start in a Session' } },
      ],
      values: ({ trigger }) => ({
        DSH_SUPERAGENT_DSH_SESSION_ID: trigger?.source === SOURCE ? String(trigger.meta.sessionId ?? '') : '',
        DSH_SUPERAGENT_DSH_MESSAGE_ID: trigger?.source === SOURCE ? String(trigger.meta.messageId ?? '') : '',
      }),
    },
  }
  return kind
}

/** What a `dsh` Source needs from the host to read Session logs: the persistence service, without importing its types here. */
export type SourceContextDepsPersistence = Parameters<typeof dshThreadContext>[0]

/**
 * Polls the listened Sessions for messages a live listener missed.
 *
 * A person's message whose live event never arrived still reaches the domain on the next round, because the log is the
 * record and the cursor is persisted. A cursor is the number of messages already taken, and it advances only after
 * `receive` stored them, so an interrupted round leaves it where it was and stable Trigger ids make a replay harmless.
 * @param ctx - the Source's own context: configuration, state, and `receive`.
 * @param signal - stops the loop, including during a plugin restart or a Source switch-off.
 * @param persistence - the Session log reader.
 */
export async function watchDsh(ctx: SourceContext, signal: AbortSignal, persistence: SourceContextDepsPersistence): Promise<void> {
  await ctx.ready
  let failures = 0
  while (!signal.aborted) {
    failures = await pollRound(ctx, persistence, signal, failures)
    await delay((ctx.config<DshConfig>(SOURCE)?.pollSeconds ?? 15) * 1000, undefined, { signal }).catch(() => {})
  }
}

/**
 * One reread round: takes in what the listened Sessions hold past their cursors and reports the Source's health.
 *
 * The loop above owns the waiting; this owns the work, so a test drives a round without waiting for the interval.
 * @returns the count of consecutive rounds with an unreadable Session, which reports an error at three.
 */
export async function pollRound(ctx: SourceContext, persistence: SourceContextDepsPersistence, signal: AbortSignal,
  failures = 0): Promise<number> {
  const config = ctx.config<DshConfig>(SOURCE)
  if (!ctx.configured()) { ctx.report('dsh', health('paused', 'setupPending')); return failures }
  if (!config) { ctx.report('dsh', health('paused', 'sourceOff')); return failures }
  const at = new Date().toISOString()
  let taken = 0
  let unreadable = 0
  for (const session of config.sessions) {
    if (signal.aborted) break
    try { taken += await pollSession(ctx, session.id, persistence, signal) }
    catch { unreadable++ }
  }
  // One unreadable Session is retried next round; three failing rounds in a row need a person.
  const streak = unreadable ? failures + 1 : 0
  if (unreadable && streak >= 3) ctx.report('dsh', health('error', 'pollFailures', { count: String(streak), error: `${unreadable} Session(s) unreadable` }))
  else if (!signal.aborted && !unreadable) ctx.report('dsh', { state: 'ready', detail: `${taken} new message(s)`, at })
  return streak
}

/**
 * Takes in the messages of one Session that the cursor has not covered.
 * @returns how many Triggers the Session produced this round.
 */
async function pollSession(ctx: SourceContext, sessionId: string, persistence: SourceContextDepsPersistence, signal: AbortSignal): Promise<number> {
  const messages = await sessionMessages(persistence, sessionId)
  const cursor = ctx.state.get(KV.dsh.cursor(sessionId)) ?? 0
  let taken = 0
  for (const message of messages.slice(cursor)) {
    if (signal.aborted) throw new Error('The dsh Source stopped during a read')
    const trigger = sessionTrigger(message, sessionId)
    // The cursor counts every message, including the model's, so a later read resumes at the same place.
    if (trigger) { await ctx.receive(trigger); taken++ }
  }
  ctx.state.set(KV.dsh.cursor(sessionId), messages.length)
  // The Thread's label is the Session itself, so the panel names a conversation rather than an id.
  for (const ref of [sessionThread(sessionId)]) ctx.threads.describe(`dsh:${ref.id}`, { label: sessionId, facts: {} as Record<string, never> })
  return taken
}

export const name = 'dsh-superagent-dsh'
export const inject = ['orchestrator', 'sessionPersistence', 'agents']

/**
 * Mounts the Source: registers its kind, and runs its reread loop with the Host's Session persistence.
 *
 * The loop is an effect, so a plugin stop or restart aborts it and awaits its completion; the `SourceContext` it uses
 * reports health under the entry names this kind declares.
 */
export function apply(ctx: Context): void {
  const host = { delivery: new AgentDelivery(ctx), agent: (sessionId: string) => ctx.agents.get(sessionId as never) as Agent | undefined,
    persistence: ctx.sessionPersistence, listed: () => dshSessions(ctx.orchestrator.sources) }
  const kind = createDshKind(host)
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'dsh: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, kind)
    const controller = new AbortController()
    // DSH ends its process on an unhandled rejection, so a failure that escapes the loop becomes the Source's health.
    const running = watchDsh(source, controller.signal, ctx.sessionPersistence)
      .catch((error: unknown) => { source.report('dsh', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
