/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { readArtifacts } from './artifacts.ts'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, liveTicket, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import { fileLog, type FileLog, type HostLogger } from '../infra/log-file.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { askAssessment, assessModelFn, JUDGE_MS } from './assess-model.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost, type WatchdogNotices, type WatchdogView } from './http.ts'
import { alertAction, alertRecord, isConcern } from './alert.ts'
import { namedModels } from './model-watch.ts'
import { reviewModelFn, reviewRoute } from './review-model.ts'
import { reviewSuspects } from './review-suspects.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { dshSessions } from '../sources/dsh.ts'
import { Schedule } from './schedule.ts'
import { commentOnIssue } from './github-write.ts'
import { Planner } from './planning.ts'
import { planModelFn } from './plan-model.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { announcedNotices, evalNotice, type EvalNoticeHost } from './eval-notice.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { watchModels } from './model-watch.ts'
import { diagnoseAll, type ProgressEntry } from './progress-watch.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  /** Fires the entries a person scheduled; set once the Router is constructed. */
  private schedule?: Schedule
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  /**
   * Where this deployment writes its own warnings and failures, in addition to the host logger. Readable to the entry
   * point, which records the line that tells a person which run a later failure belongs to.
   */
  readonly log: FileLog
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  /**
   * Splits one Ticket into a plan of sub-tasks, then hands the plan to the engine.
   *
   * The model call happens here rather than in the engine because it is slow and has no business holding the store. A
   * plan that cannot be built ends the Ticket as dropped, saying why: falling back to a single worker would look like the
   * split happened when it did not.
   */
  private async planTicket(ticket: Ticket, ticketId: string): Promise<void> {
    const current = this.store.settings()
    const config = current.executor.plan
    // The executor's own model does the planning: it is the one already trusted with the Ticket's work.
    const picked = current.executor.model
    const route = picked ? { provider: picked.provider, model: picked.model, ...picked.reasoningEffort ? { reasoningEffort: picked.reasoningEffort } : {} } : undefined
    if (!route) { this.engine.planFailed(ticketId, 'no model is configured to plan with'); return }
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    const request = [ticket.title, origin?.text ?? ''].filter(Boolean).join('\n')
    try {
      const planner = new Planner(planModelFn(this.ctx, route))
      const attempt = await planner.plan(
        { ticket, request, scope: ticket.mandate.scope, maxSubtasks: config.maxSubtasks },
        AbortSignal.timeout(config.planningTimeoutSeconds * 1000)
      )
      const limits = {
        maxSubtasks: config.maxSubtasks,
        subtaskTimeoutMs: config.subtaskTimeoutSeconds * 1000,
        totalTimeoutMs: config.totalTimeoutSeconds * 1000
      }
      const id = key('plan', ticketId, String(Date.now()))
      this.engine.planReady(ticketId, planner.run(attempt, id, limits, new Date().toISOString()))
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      this.engine.planFailed(ticketId, `the plan could not be built: ${why}`)
    }
  }

  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    // Warnings go to a file beside the database as well as to the host logger, because the desktop host's output is not
    // reachable: a failure raised from this plugin left no file anywhere to read.
    this.log = fileLog(machine.stateDir, ctx.logger as HostLogger)
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { this.log.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket, agent.id) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text, mode) => sessions.prompt(masterId, id, text, mode), candidateCard: candidate => candidateCard(links, candidate),
        // The Session is the assessor by design, but a Session that is closed, asleep or wedged never runs the turn that
        // reads its card. This decides the Eval instead when nothing came back in time, so a message never expires
        // unjudged just because the Session was not awake.
        judge: async (candidate, signal) => {
          try {
            const current = store.settings()
            const route = reviewRoute(namedModels(current).find(named => named.role === 'eval'))
            if (!route) throw new Error('No evaluation model is configured')
            const rules = current.policy.rules.filter(rule => rule.enabled)
              .map(rule => ({ id: rule.id, name: rule.name, instruction: rule.instruction }))
            const ask = assessModelFn(this.ctx, route)
            return await askAssessment(ask, rules, candidate, AbortSignal.any([signal, AbortSignal.timeout(JUDGE_MS)]))
          } catch (error) {
            // A judgement that fails on every Eval is indistinguishable from one that was never configured, and this
            // host's stdout is not readable. The failure goes next to the state it concerns, so it can be read later.
            try {
              appendFileSync(join(machine.stateDir, 'judge.log'),
                `${new Date().toISOString()} ${candidate.evalId} ${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}\n`)
            } catch { /* A log that cannot be written must not replace the failure it describes. */ }
            throw error
          }
        } })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      // An Eval that expires past its last requeue records an unavailable Decision and queues nothing, so the person's
      // message vanishes without a word. This says so, once, through the Channel of the Source it came from.
      const evalNotices: EvalNoticeHost = { store, announced: announcedNotices(store), send: message => sources.send(message, commands) }
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, exists: path => existsSync(path),
        artifacts: ticket => readArtifacts(ticket.execution?.directory),
        // A Ticket is split only when the operator asked for it and the executor can run items side by side: without
        // `startSubtask` a plan would sit in the queue with nobody to run it, so the switch stays off instead.
        plan: {
          wanted: ticket => store.settings().executor.plan.enabled && typeof executor.startSubtask === 'function' && liveTicket(ticket),
          request: (ticket, ticketId) => {
            // Planning calls a model, so it must not run inside the transaction that created the Ticket.
            setTimeout(() => void this.planTicket(ticket, ticketId), 0)
          }
        },
        // A Ticket that is never split has no per-item deadline, so its single worker needs one from the same place the
        // split items get theirs: the operator's sub-task timeout. A silent worker is ended there and its slot freed.
        silentWorkerMs: () => store.settings().executor.plan.subtaskTimeoutSeconds * 1_000,
        prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
          // Detached because `emit` runs inside the repository transaction: awaiting a Session write here would hold that
          // transaction open for as long as the write takes, and a failed notice must not roll the Decision back.
          void evalNotice(evalNotices, event)
            .catch(error => this.log.warn('dsh-superagent could not announce an unavailable Eval: %s', String(error)))
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      // Scheduled entries become ordinary person Triggers on the bound Session's Thread, so their acknowledgement and
      // result arrive where the request would have come from if somebody had typed it.
      this.schedule = new Schedule({ entries: () => store.settings().schedule.entries,
        session: () => dshSessions(sources)[0],
        fired: (entry, daily) => store.get(KV.schedule.fired(entry, daily)),
        mark: (entry, daily, at) => store.set(KV.schedule.fired(entry, daily), at),
        receive: trigger => passes.receive(trigger) })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // The model check reads a catalog that costs a provider round trip, so it is read once here rather than on every
    // state request; a watchdog polls that route and must not wait on a provider.
    await this.readModelCatalog()
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.schedule?.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /** The last model catalog read, kept so the state route can check the named models without an await. */
  private modelCatalog?: ModelCatalog

  /**
   * Reads the model catalog and keeps it for modelsWatch, and reports a failed read as the check's own verdict.
   * The state route is what a watchdog polls, so it must not depend on a request that could hang.
   */
  async readModelCatalog(): Promise<void> {
    try { this.modelCatalog = await this.ctx.sessionController.modelCatalog() } catch (error) {
      // A catalog that cannot be read leaves every named model unverifiable, which is what modelsWatch reports.
      this.log.warn('dsh-superagent cannot read the model catalog: %s', String(error))
    }
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() },
      comment: writeback => commentOnIssue(runtime.context({ kind: 'github', health: [] }), writeback),
      models: () => this.ctx.sessionController.modelCatalog(),
      modelsWatch: saved => watchModels(saved, this.modelCatalog), watchdogView: query => this.watchdogView(query), watchdogNotices: query => this.watchdogNotices(query) }
  }
  /**
   * The progress diagnoses worth a person's attention.
   *
   * A worker slot is free when the executor holds fewer than the configured maximum, which is what lets a pending
   * Assignment past the queue window be called a stuck launch rather than ordinary waiting. The Session lookup asks the
   * host for the worker Session, so an Assignment that names one the host does not hold is reported instead of assumed
   * alive.
   *
   * `review: '1'` spends one narrow model call per suspect Ticket, which is why it is opt-in: a poll loop reads the
   * timestamp diagnosis for free, and a person who wants a verdict asks for the review. A deployment that named no
   * eval model cannot review, so the entries come back as they were and `review.unreviewed` says why.
   */
  async watchdogView(query: { review: '0' | '1' } = { review: '0' }): Promise<WatchdogView> {
    const settings = this.store.settings()
    const checkedAt = now()
    // The windows are configurable because the right silence depends on the machine: a host running long builds needs
    // a wider window or every healthy Ticket is reported, and one exercising the diagnosis needs a narrower one.
    const windows = { activityMs: settings.eval.watch.activitySeconds * 1_000,
      evidenceMs: settings.eval.watch.evidenceSeconds * 1_000, queueMs: settings.eval.watch.queueSeconds * 1_000 }
    const entries = diagnoseAll({ tickets: this.store.tickets.open(), settings, now: Date.parse(checkedAt),
      windows, slotFree: this.executor.activeCount() < settings.executor.maxWorkers,
      sessionExists: sessionId => this.ctx.agents.get(sessionId as never) ? true : undefined })
    if (query.review !== '1') return { checkedAt, entries, windows }
    const route = reviewRoute(namedModels(settings).find(named => named.role === 'eval'))
    if (!route) return { checkedAt, entries, windows, review: { verdicts: [], unreviewed: entries.length } }
    const reviewed = await reviewSuspects(entries, id => this.store.tickets.get(id), reviewModelFn(this.ctx, route),
      { now: Date.parse(checkedAt), lastReviewed: id => this.store.get(KV.runtime.reviewed(id)) })
    for (const item of reviewed) {
      if (item.unusable === undefined && item.skipped === undefined) this.store.set(KV.runtime.reviewed(item.entry.ticketId), Date.parse(checkedAt))
    }
    return { checkedAt, entries: reviewed.map(item => item.entry), windows,
      review: { verdicts: reviewed.map(item => ({ ticketId: item.entry.ticketId, verdict: item.verdict,
        ...(item.unusable === undefined ? {} : { unusable: item.unusable }),
        ...(item.skipped === undefined ? {} : { skipped: item.skipped }) })),
      unreviewed: reviewed.filter(item => item.unusable !== undefined || item.skipped !== undefined).length } }
  }

  /**
   * The diagnoses a poll has not already said, with an announcement for each change.
   *
   * `watchdogView` answers what is true; this answers what is new. A stuck Ticket stays stuck for as long as nobody
   * acts, so a route that repeats it every poll is one a reader learns to ignore — the failure the whole layer exists
   * to prevent. Each call writes the record it compared against, so the next call knows what was already said.
   * @param query - `review` as the plain route takes it.
   */
  async watchdogNotices(query: { review: '0' | '1' } = { review: '0' }): Promise<WatchdogNotices> {
    const view = await this.watchdogView(query)
    const now = Date.parse(view.checkedAt)
    const raised: { ticketId: string; status: string; reason: string }[] = []
    const cleared: { ticketId: string; previous: string; heldMs: number }[] = []
    const changed: { ticketId: string; previous: string; status: string; reason: string }[] = []
    const repeated: { ticketId: string; status: string; rounds: number; heldMs: number }[] = []
    // Every open Ticket is recorded, not only the ones a concern names, so a Ticket that clears is noticed on the poll
    // after it clears rather than never.
    const seen = new Map(view.entries.map(entry => [entry.ticketId, entry]))
    for (const ticket of this.store.tickets.open()) {
      const entry = seen.get(ticket.id) ?? { ticketId: ticket.id, status: 'moving' as const,
        reason: 'Nothing needs a person', windows: view.windows, checkedAt: view.checkedAt }
      const previous = this.store.get(KV.runtime.alert(ticket.id))
      const action = alertAction(entry, previous, now)
      if (action.kind === 'raised') raised.push({ ticketId: ticket.id, status: entry.status, reason: entry.reason })
      else if (action.kind === 'changed') changed.push({ ticketId: ticket.id, previous: action.previous, status: entry.status, reason: entry.reason })
      else if (action.kind === 'cleared') cleared.push({ ticketId: ticket.id, previous: action.previous, heldMs: action.heldMs })
      else repeated.push({ ticketId: ticket.id, status: entry.status, rounds: action.rounds, heldMs: action.heldMs })
      this.store.set(KV.runtime.alert(ticket.id), alertRecord(entry, previous, now))
    }
    // A Ticket that ended is not open any more, so the loop above can never see it clear. Its last concern is cleared
    // here and the record removed: a resolved Ticket has nothing left to watch, and leaving the record behind would
    // keep a concern alive in the store after the work was done — which is what "merged" was, measured.
    for (const key of this.store.keys(KV.runtime.alert)) {
      const ticketId = String(key).slice(KV.runtime.alert.prefix.length)
      const previous = this.store.get(KV.runtime.alert(ticketId))
      if (!previous || !isConcern(previous.status as ProgressEntry['status'])) { this.store.delete(KV.runtime.alert(ticketId)); continue }
      const ticket = this.store.tickets.get(ticketId)
      if (ticket && !ticket.ended) continue
      cleared.push({ ticketId, previous: previous.status, heldMs: Math.max(0, now - Date.parse(previous.since)) })
      this.store.delete(KV.runtime.alert(ticketId))
    }
    return { checkedAt: view.checkedAt, windows: view.windows, raised, cleared, changed, repeated,
      ...(view.review ? { review: view.review } : {}) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; this.schedule?.stop(); const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.log.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
