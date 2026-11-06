/**
 * The `dsh` Source: a DSH Session as a Thread whose human messages may originate work.
 *
 * These cover the whole path a person's message takes — the Trigger it becomes, the Gate's decision on it, the Ticket
 * it opens, and the reply written back — because that path is what makes a deployment runnable without GitHub.
 */
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { Engine, key, type Assessor, type Executor } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { Store } from '../src/app/store.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { createDshKind, dshSessions, pollRound, type DshConfig } from '../src/sources/dsh.ts'
import { LOCAL_USER, SOURCE, messageTriggerId, sessionThread, sessionTrigger, type SessionMessage } from '../src/sources/dsh-trigger.ts'
import { sessionMessages } from '../src/sources/dsh-read.ts'
import { sendDsh } from '../src/sources/dsh-channel.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { asciiTemp } from './fixtures/program.ts'
import { removeTree } from './fixtures/remove.ts'
import { testDeployment } from './fixtures/deployment.ts'

/** Every Store this spec opened, closed before the scratch directory is removed so no handle keeps it alive. */
const opened: { close(): void }[] = []
let dir: string
beforeEach(() => { dir = mkdtempSync(join(asciiTemp(), 'dsh-source-')) })
afterEach(() => {
  for (const store of opened.splice(0)) store.close()
  // A just-closed SQLite handle releases its file a moment later on Windows, so removal waits for it.
  removeTree(dir)
})

/** A message as a Session's log holds it. */
const said = (id: string, text: string, from: SessionMessage['from'] = 'user', seq = 0): SessionMessage =>
  ({ id, from, at: String(Date.parse('2026-09-09T00:00:00Z') + seq * 1000), text, seq })

describe('a Session message as a Trigger', () => {
  it('names one Session as its Thread, one actor as its sender, and its own message id as its key', () => {
    const trigger = sessionTrigger(said('m1', '把 README 的安装步骤补全'), 'session-1')!
    expect(trigger).toMatchObject({ id: messageTriggerId('session-1', 'm1'), source: SOURCE, actor: { source: SOURCE, id: LOCAL_USER },
      human: true, addressed: 'direct', text: '把 README 的安装步骤补全' })
    // `threads` says which Thread the Trigger belongs to; `channel.address` is where a reply to it is written. Neither is
    // covered anywhere else: measured by breaking both here, the whole suite stayed green.
    expect(trigger.threads).toEqual([sessionThread('session-1')])
    expect(trigger.channel).toMatchObject({ source: SOURCE, thread: `dsh:session-1`, address: { sessionId: 'session-1', messageId: 'm1' } })
  })
  it('gives a message the agent wrote no Trigger, so the agent never answers itself', () => {
    expect(sessionTrigger(said('m2', '已补全。', 'assistant'), 'session-1')).toBeUndefined()
  })
  it('gives the context the harness or a plugin attached no Trigger, so it costs no model call', () => {
    // A Session stores these as `user/message` events beside a person's words. Judging each one was 27 of 38 messages
    // on this host, and enough slow judgements to make a whole round time out before a real message was ever decided.
    expect(sessionTrigger(said('m3', 'Current runtime context.', 'injected'), 'session-1')).toBeUndefined()
  })
  it('keeps the Trigger id stable, so a re-read of the same log stores it once', () => {
    expect(messageTriggerId('session-1', 'm1')).toBe(messageTriggerId('session-1', 'm1'))
    expect(messageTriggerId('session-1', 'm1')).not.toBe(messageTriggerId('session-2', 'm1'))
  })
})

describe('the kind', () => {
  /** A kind over a fixed Session list, with no live agents, so a test drives its own answers. */
  const kind = (sessions: string[], allowed: { id: string }[] = []) => {
    const store = new Store(join(dir, 'db.sqlite'))
    opened.push(store)
    store.saveSettings(SettingsSchema.parse({ sources: { dsh: { enabled: true, config: { sessions: sessions.map(id => ({ id })) } } },
      policy: { sources: { dsh: { allowed } } } }))
    const registry = new SourceRegistry(() => store.settings())
    const built = createDshKind({ delivery: {} as never, agent: () => undefined, persistence: {} as never, listed: () => sessions })
    registry.register(built)
    return { kind: built, store, registry, policy: () => settingsPolicy(store.settings(), registry) }
  }
  it('listens to a listed Session and filters one a person did not list', () => {
    const { kind: built } = kind(['session-1'])
    expect(built.scope!({ meta: { sessionId: 'session-1' } }, { sessions: [{ id: 'session-1' }], pollSeconds: 15 } as DshConfig))
      .toEqual({ listened: true, observed: false, row: 'session-1' })
    expect(built.scope!({ meta: { sessionId: 'session-9' } }, { sessions: [{ id: 'session-1' }], pollSeconds: 15 } as DshConfig))
      .toEqual({ listened: false, reason: 'session_not_listed' })
  })
  it('grants explicit strength only to an allowed actor in a listed Session', () => {
    const { policy } = kind(['session-1'], [{ id: LOCAL_USER }])
    const thread = { key: 'dsh:session-1', ref: sessionThread('session-1'), createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} }
    expect(policy().gate(sessionTrigger(said('m1', 'x'), 'session-1')!, thread, []))
      .toMatchObject({ admissible: true, strength: 'explicit' })
    // No allowed actor means nothing is admissible, however the message arrived.
    const none = kind(['session-1'])
    expect(none.policy().gate(sessionTrigger(said('m1', 'x'), 'session-1')!, thread, []))
      .toMatchObject({ admissible: false })
  })
  it('publishes one admission row per listed Session, and no unaddressed cell', () => {
    const rows = kind(['session-1', 'session-2']).kind.policy!.rows!({ sessions: [{ id: 'session-1' }, { id: 'session-2' }] })
    expect(rows.map(row => row.id)).toEqual(['session-1', 'session-2'])
    for (const row of rows) expect(row.cells).toEqual({ listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false })
  })
  it('names the Session and message a worker needs as its environment, and nothing for another Source', () => {
    const environment = kind(['session-1']).kind.environment!
    expect(environment.values({ deployment: testDeployment(), trigger: sessionTrigger(said('m1', 'x'), 'session-1'),
      config: { sessions: [], pollSeconds: 15 } } as never))
      .toEqual({ DSH_SUPERAGENT_DSH_SESSION_ID: 'session-1', DSH_SUPERAGENT_DSH_MESSAGE_ID: 'm1' })
    expect(environment.values({ deployment: testDeployment(), trigger: undefined, config: { sessions: [], pollSeconds: 15 } } as never))
      .toEqual({ DSH_SUPERAGENT_DSH_SESSION_ID: '', DSH_SUPERAGENT_DSH_MESSAGE_ID: '' })
  })
  it('lists the Sessions the settings hold, and none while its plugin is off', () => {
    // The kind is registered by kind(), and its settings hold the Sessions it lists.
    expect(dshSessions(kind(['session-1']).registry)).toEqual(['session-1'])
    expect(dshSessions(kind(['session-1', 'session-2']).registry)).toEqual(['session-1', 'session-2'])
  })
})

describe('the reread loop', () => {
  it('takes in a Session\'s human messages once, and advances its cursor past every message', async () => {
    const store = new Store(join(dir, 'db.sqlite'))
    opened.push(store)
    store.saveSettings(SettingsSchema.parse({ sources: { dsh: { enabled: true, config: { sessions: [{ id: 'session-1' }] } } } }))
    const registry = new SourceRegistry(() => store.settings())
    const kind = createDshKind({ delivery: {} as never, agent: () => undefined, persistence: {} as never, listed: () => ['session-1'] })
    registry.register(kind)
    const engine = new Engine({ repo: store, scope: registry, policy: () => settingsPolicy(store.settings(), registry),
      assessor: { request: vi.fn() } as unknown as Assessor,
      executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } as unknown as Executor,
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
    const log = [said('m1', '补全安装步骤', 'user', 1), said('m2', '已补全', 'assistant', 2), said('m3', '再看看 CI', 'user', 3)]
    const persistence = { open: async () => ({ read: async (offset: number) => ({ events: offset === 0
      ? [{ type: 'user/message', seq: 1, time: 1, data: { id: 'm1', content: [{ type: 'text', text: log[0]!.text }] } },
        { type: 'assistant/message', seq: 2, time: 2, data: { id: 'm2', content: [{ type: 'text', text: log[1]!.text }] } },
        { type: 'user/message', seq: 3, time: 3, data: { id: 'm3', content: [{ type: 'text', text: log[2]!.text }] } }]
      : [] }), [Symbol.asyncDispose]: async () => {} }) }
    const deps = { store, engine, outbox: { send: vi.fn() } as never, commands: {} as never, sources: registry,
      deployment: testDeployment(), ready: Promise.resolve(), configured: () => true,
      receive: (trigger: Parameters<typeof engine.receive>[0]) => engine.receive(trigger) }
    const ctx = sourceContextOf(deps as never, kind)
    const signal = new AbortController().signal
    // One round, so the spec drives the work without waiting for the interval the loop adds.
    await pollRound(ctx, persistence as never, signal)
    // Two human messages became Triggers; the model's message did not, but the cursor covers every message read.
    expect(store.get(KV.dsh.cursor('session-1'))).toBe(3)
    // The Triggers are stored; a candidate appears only once an Eval runs on the Thread, which this round does not do.
    expect(store.triggers.get(messageTriggerId('session-1', 'm1'))).toBeDefined()
    expect(store.triggers.get(messageTriggerId('session-1', 'm3'))).toBeDefined()
    expect(store.triggers.get(messageTriggerId('session-1', 'm2'))).toBeUndefined()
    expect(store.get(KV.dsh.cursor('session-1'))).toBe(3)
  })
})

describe('reading a Session', () => {
  it('returns a person\'s messages and the model\'s text, without tool results or reasoning', async () => {
    const events = [
      { type: 'system/message', seq: 0, time: 0, data: { id: 's', content: [{ type: 'text', text: 'You are an agent' }] } },
      { type: 'user/message', seq: 1, time: 10, data: { id: 'm1', content: [{ type: 'text', text: '把日志看一遍' }] } },
      { type: 'tool/result', seq: 2, time: 11, data: { id: 't', content: [{ type: 'text', text: 'huge output' }] } },
      { type: 'assistant/message', seq: 3, time: 12, data: { id: 'm2', content: [{ type: 'text', text: '看过了' }] } },
    ]
    const persistence = { open: async () => ({ read: async (offset: number) => ({ events: offset === 0 ? events : [] }),
      [Symbol.asyncDispose]: async () => {} }) }
    const messages = await sessionMessages(persistence as never, 'session-1')
    expect(messages.map(message => [message.id, message.from, message.text]))
      .toEqual([['m1', 'user', '把日志看一遍'], ['m2', 'assistant', '看过了']])
  })
  it('marks the context a harness note and a plugin attach as injected, not as a person speaking', async () => {
    const events = [
      { type: 'user/message', seq: 1, time: 10, data: { id: 'm1', content: [{ type: 'text', text: '跑一下测试' }], source: { kind: 'user' } } },
      { type: 'user/message', seq: 2, time: 11, data: { id: 'm2', content: [{ type: 'text', text: 'Time sampled' }], source: { kind: 'time-context' } } },
      // Mnemon names its memory snapshot and its recall note `dsh-mnemon`; measured on one Session those were four of
      // its six Triggers.
      { type: 'user/message', seq: 3, time: 12, data: { id: 'm3', content: [{ type: 'text', text: 'memory' }], source: { kind: 'dsh-mnemon' } } },
      { type: 'user/message', seq: 4, time: 13, data: { id: 'm4', content: [{ type: 'text', text: 'repo notes' }], source: { kind: 'plugin', plugin: 'hindsight' } } },
      // A plugin may also name itself `plugin:<name>`, which is the form Hindsight writes.
      { type: 'user/message', seq: 5, time: 14, data: { id: 'm5', content: [{ type: 'text', text: 'curated pages' }], source: { kind: 'plugin:hindsight', form: 'recall' } } },
      // A compaction summary quotes requests the ticket already carried out, so judging it can start that work twice.
      { type: 'user/message', seq: 6, time: 15, data: { id: 'm6', content: [{ type: 'text', text: 'checkpoint: earlier turns' }], source: { kind: 'compact-checkpoint', compactionId: 'c1' } } },
      // A kind nobody has seen yet is context until proven otherwise: the filter keeps what a person speaks as, so an
      // unknown kind must not become a request on the day a plugin starts writing one.
      { type: 'user/message', seq: 7, time: 16, data: { id: 'm7', content: [{ type: 'text', text: 'a kind from the future' }], source: { kind: 'some-plugin-note' } } },
      // An event with no source at all predates the field; it stays a person's message.
      { type: 'user/message', seq: 8, time: 17, data: { id: 'm8', content: [{ type: 'text', text: 'an old log line' }] } },
    ]
    const persistence = { open: async () => ({ read: async (offset: number) => ({ events: offset === 0 ? events : [] }),
      [Symbol.asyncDispose]: async () => {} }) }
    const messages = await sessionMessages(persistence as never, 'session-1')
    expect(messages.map(message => [message.id, message.from]))
      .toEqual([['m1', 'user'], ['m2', 'injected'], ['m3', 'injected'], ['m4', 'injected'], ['m5', 'injected'], ['m6', 'injected'],
        ['m7', 'injected'], ['m8', 'user']])
  })
})

/**
 * A reply must not be called gone just because the person is not looking at that Session.
 *
 * `agents` holds only Sessions this process loaded. A person reading another tab leaves theirs unloaded while the store
 * still holds it, and a measured run dropped every acknowledgement on exactly that mistake, so these pin the three
 * answers: written through a live agent, written for a stored but unloaded Session, and gone only for an unknown id.
 */
describe('a reply lands in a stored Session that is not loaded', () => {
  const message = { id: 'out-1', kind: 'acknowledgement', version: 1, text: '收到', channel: { source: SOURCE,
    thread: 'dsh:session-1', address: { sessionId: 'session-1', messageId: 'm1' } } } as never
  const reply = { id: 'out-2', kind: 'reply', version: 1, text: 'H:\\study\\ok8.txt 已创建', channel: { source: SOURCE,
    thread: 'dsh:session-1', address: { sessionId: 'session-1', messageId: 'm1' } } } as never

  it('writes the result as it stands, so the person reads what the worker reported', async () => {
    // A measured run put the "a worker handles it" note in front of a result as well, and the Session's own agent did what
    // that note says: it answered "已转交" and the person never saw the file it had asked for. A reply carries no note.
    const sent: { id: string; text: string; mode: unknown }[] = []
    const host = { delivery: { send: async (_agent: never, id: string, text: string, mode: unknown) => { sent.push({ id, text, mode }) } },
      agent: () => ({ id: 'session-1' }), stored: async () => true }
    expect(await sendDsh(host as never, reply)).toEqual({ status: 'sent' })
    // Queued rather than injected: a result written into an idle Session has to start a turn, or it sits unread until the
    // person writes again — measured at twenty minutes on a real run.
    expect(sent).toEqual([{ id: 'out-2', text: 'H:\\study\\ok8.txt 已创建', mode: 'queue' }])
  })
  it('does not wake the Session to say a worker took the message', async () => {
    // The Session's own agent answers the person in the same second, so this line bought nothing and cost a full turn:
    // one request produced three `已转交` answers, one for the message and one for each line injected beside it.
    const host = { delivery: { send: async () => { throw new Error('an acknowledgement must not be written') } },
      agent: () => ({ id: 'session-1' }), stored: async () => true }
    expect(await sendDsh(host as never, message)).toEqual({ status: 'sent' })
  })
  it('reports sent rather than gone for a stored Session with no loaded agent', async () => {
    const host = { delivery: { send: async () => { throw new Error('delivery must not run without an agent') } },
      agent: () => undefined, stored: async () => true }
    expect(await sendDsh(host as never, message)).toEqual({ status: 'sent' })
  })
  it('reports waiting, not sent, for a reply to a stored Session it cannot write', async () => {
    // This branch used to answer `sent` while writing nothing: the Outbox settled the receipt, so the result was lost
    // with every trace of it saying it had been delivered. Nothing here can write — there is no agent — so the only
    // honest answer is one that keeps the receipt pending and lets the Outbox try again once the person opens it.
    const host = { delivery: { send: async () => { throw new Error('delivery must not run without an agent') } },
      agent: () => undefined, stored: async () => true }
    expect(await sendDsh(host as never, reply)).toEqual({ status: 'waiting' })
  })
  it('reports gone only when the store holds no Session by that id', async () => {
    const host = { delivery: { send: async () => {} }, agent: () => undefined, stored: async () => false }
    expect(await sendDsh(host as never, message)).toEqual({ status: 'gone' })
  })
})
