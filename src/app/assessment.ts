/** Proactive candidate assessment for the main Session: relays candidate cards, serves bounded context reads, and records outcomes. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { reasonText, threadKey, type Assessor, type AssessmentOutcome, type Candidate, type EngineForMainSession,
  type Trigger } from '../core/index.ts'
import { AdmissionDirectionSchema, RuleAssessmentSchema, assessmentOutcome, directionAllowed, type Settings } from '../policy.ts'
import { checkedImText } from '../infra/text.ts'
import type { Commands } from '../infra/commands.ts'
import type { Deployment } from '../deployment.ts'
import { admissionContext } from '../sources/admission-context.ts'
import { readRepositoryPath } from '../sources/github-read.ts'
import type { TriggerContext } from '../sources/kind.ts'
import { relatedTickets } from './cards.ts'
import { textPage } from './context.ts'
import { AcknowledgementSchema } from './tools/tool.ts'
import type { Effects } from './effects.ts'

/** Schema for a short lowercase kebab-case English ticket worktree name (1–4 words, at most 32 characters). */
export const WorktreeNameSchema = z.string().max(32).regex(/^[a-z]+(?:-[a-z0-9]+){0,3}$/, 'Use 1–4 short English words in lowercase kebab-case, at most 32 characters').describe('Meaningful short English ticket name, e.g. fix-plan-color. Translate Chinese titles into English; no Chinese, pinyin or generic ticket names. 1–4 lowercase words in kebab-case, at most 32 characters.')
/** Schema for the main Session's proactive candidate assessment decision (`orchestrator_eval_decide`). */
/**
 * The kind of work an accepted ticket holds, which decides the model its worker runs on.
 *
 * `ops` is the default because it is the cheapest and the most forgiving: a mechanical change done by the main model costs
 * little, while a code change sent to the wrong model wastes a whole ticket. An uncertain classification therefore falls
 * to the case that loses least.
 */
export const TaskKindSchema = z.enum(['code', 'writer', 'research', 'ops'])
export type TaskKind = z.infer<typeof TaskKindSchema>

export const AssessmentSchema = z.object({
  decision: z.enum(['accept', 'ignore', 'unavailable']),
  rule_assessments: z.array(RuleAssessmentSchema)
    .refine(assessments => new Set(assessments.map(assessment => assessment.rule_id)).size === assessments.length,
      'Duplicate rule assessment IDs').describe('One per enabled rule.'),
  direction: AdmissionDirectionSchema.describe('Required for every decision.'),
  title: z.string().min(1).max(160),
  worktree_name: WorktreeNameSchema.optional(),
  // Required for an accept and absent otherwise, because only accepted work reaches a worker whose model this selects.
  task_kind: TaskKindSchema.optional().describe('For acceptance: code, writer, research, or ops.'),
  scope: z.string().max(1500),
  intent_evidence: z.string().trim().min(1).max(700).nullish().describe('For acceptance: the quotes that establish the three facts.'),
  acknowledgement: AcknowledgementSchema.nullish().describe('For acceptance: one sentence in the source language, posted as a reply to the trigger; omit only when a matched rule asks for silence.'),
  reason: z.string().min(1).max(500),
}).strict().refine(value => value.decision !== 'accept' || !directionAllowed(value.direction) || !value.rule_assessments.some(rule => rule.matched)
  || !!value.worktree_name, { message: 'Accepted work requires a short English worktree_name', path: ['worktree_name'] })

/** Character limits in the initial thread window: for the trigger itself, its two nearest neighbours, other window messages, and stub previews. */
const TRIGGER_CHARS = 4000, NEAR_CHARS = 1200, WINDOW_CHARS = 400, STUB_CHARS = 50
const FINISHED = 'This assessment has finished: it was decided, timed out or restarted'
const EXPLICIT = 'This is an explicit request, which is routed instead of assessed: use orchestrator_route with its trigger_id and kind accept, attach, stop or ignore'
type AssessmentContext = Awaited<ReturnType<typeof admissionContext>>
type ReadCache = {
  snapshots: Map<string, string>; images: Map<string, { id: string; text: string }>; messages: Map<string, string>; cursors: Set<string>
}
/** Per-evaluation state kept while an Eval runs: served reads cache, loaded thread context (or error), and any in-flight initial load. */
interface EvalReads { cache: ReadCache; context?: AssessmentContext; error?: string; loading?: Promise<void> }
/** Message returned when assessing a Trigger whose Source provides no thread context. */
const NO_CONTEXT = 'This Source gives no Thread context; assess the Trigger\'s own text and the batch.'
/** Host dependencies used by `MasterAssessor`. */
export interface AssessorHost {
  /** Active evaluations in `Engine` that the assessor reads and decides. */
  readonly engine: Pick<EngineForMainSession, 'candidate' | 'candidateDelivered' | 'decide'>
  readonly commands: Commands
  readonly deployment: Deployment
  /** Durable effect queue through which candidate assessments are delivered. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  settings(): Settings
  /** Whether processing is paused, which holds candidate deliveries. */
  paused(): boolean
  /** Thread context reader for `trigger`'s Source, or `undefined` when the Source has none. */
  threadContext(trigger: Trigger): TriggerContext | undefined
  /**
   * Delivers a candidate card to the main Session once per request ID, resolving after the Session receives it.
   *
   * The mode decides whether an idle Session starts a turn for the card: `steer` only reaches a step that is already
   * running, so a card steered into an idle Session is never read and the Eval expires unanswered.
   */
  deliver(requestId: string, text: string, mode: 'queue' | 'steer'): Promise<void>
  candidateCard(candidate: Candidate): Promise<Record<string, unknown>>
  /**
   * Decides an Eval without the main Session, for when the Session never runs a turn for the card.
   *
   * Absent means no fallback: an Eval then depends on the Session alone, and the card of a Session that is closed,
   * asleep or wedged is never read.
   */
  judge?(candidate: Candidate, signal: AbortSignal): Promise<z.infer<typeof AssessmentSchema>>
}

/** Schema for bounded context or repository read requests during an active evaluation (`orchestrator_eval_read`). */
export const EvalReadSchema = z.object({
  trigger_id: z.string().min(1).describe('Original candidate ID returned by orchestrator_eval; every reference is scoped to this trigger.'),
  resource: z.enum(['message', 'root', 'parent', 'thread', 'file', 'directory', 'image']),
  path: z.string().optional().describe('Repository-relative path, only for file/directory.'),
  message_id: z.string().optional().describe('Only for message: omit for the trigger, or the id of a window message or stub.'),
  cursor: z.string().optional().describe('Only for thread: omit on the first page, then the next_cursor of the window or the cursor of next_read. Never a thread or message ID.'),
  image_id: z.string().optional().describe('Only for image: an image id the window or a read lists.'),
  offset: z.number().int().min(0).default(0).describe('Text pagination: copy next_offset; keep the other arguments unchanged. Images use 0.'),
}).strict().superRefine((read, ctx) => {
  if ((read.resource === 'file' || read.resource === 'directory') !== (read.path !== undefined)) ctx.addIssue({ code: 'custom', message: 'path is required only for file/directory. To read the source/root/parent, use resource=message/root/parent without a path.' })
  if (read.message_id !== undefined && read.resource !== 'message') ctx.addIssue({ code: 'custom', message: 'message_id is only for message; use returned image_id for images.' })
  if (read.cursor !== undefined && read.resource !== 'thread') ctx.addIssue({ code: 'custom', message: 'cursor is only for thread. First page: {resource:"thread"}.' })
  if ((read.resource === 'image') !== (read.image_id !== undefined)) ctx.addIssue({ code: 'custom', message: 'Images require image_id from a returned read reference. Read the thread or root first to discover their images.' })
})
/** Validated arguments for `MasterAssessor.read`. */
export type EvalRead = z.infer<typeof EvalReadSchema>

/**
 * Implements the `Engine` `Assessor` port for proactive candidate evaluation in the main Session.
 * Relays each evaluation's candidate card to the main Session through the durable `assessment` effect, serves bounded `TriggerContext` and repository reads while the evaluation runs, and converts the main Session's assessment into an `AssessmentOutcome` for `Engine.decide`.
 * Depends on `SourceRegistry` (via `AssessorHost`) for source-specific thread context and on `Sessions` for deduplicated candidate delivery; the main Session's `orchestrator_eval*` tools call `context`, `read`, and `decide`.
 */
export class MasterAssessor implements Assessor {
  /** Per-evaluation read caches and thread contexts, keyed by `evalId`. */
  private readonly evals = new Map<string, EvalReads>()
  private readonly controller = new AbortController()
  /** Pending fallback deadlines, by `evalId`. */
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Registers the handler that relays each Eval's candidate card, which a link lookup may delay for seconds. */
  constructor(private readonly host: AssessorHost) {
    // Start the evaluation deadline only after the main Session receives the candidate card, so a busy Session does not consume evaluation time.
    host.effects.handle('assessment', async ({ triggerId }, evalId) => {
      const candidate = this.host.engine.candidate(triggerId)
      if (candidate?.evalId !== evalId) return
      // Queued, not steered: a candidate card asks the Session to open an Eval, and an idle Session has no step to steer into.
      await this.host.deliver(`candidate:${evalId}`, JSON.stringify({ kind: 'candidate', ...await this.host.candidateCard(candidate) }), 'queue')
      this.host.engine.candidateDelivered(evalId)
      // The Session has the card now; the window for answering it starts here.
      this.arm(evalId, triggerId)
    }, { limit: () => host.paused() ? 0 : 4 })
  }
  /** Decides `candidate` at once when a judgement call is configured, and otherwise asks the main Session for it. */
  /** Enqueues an `assessment` effect to deliver `candidate`'s card to the main Session. */
  request(candidate: Candidate): void {
    this.host.effects.enqueue('assessment', candidate.evalId, { triggerId: candidate.triggers[0]!.id })
    // Armed before delivery too: an effect that keeps failing would otherwise leave the Eval to its deadline alone.
    this.arm(candidate.evalId, candidate.triggers[0]!.id)
  }
  /** How long the main Session gets with the card before the fallback decides instead. */
  static readonly FALLBACK_MS = 45_000
  /**
   * What is left of `evalId`'s own deadline, or `undefined` when the Eval no longer holds the Trigger.
   *
   * Three numbers were sized independently: the Session's window (`FALLBACK_MS`), the judgement's budget (`JUDGE_MS`)
   * and the Eval's deadline (`eval.timeoutSeconds`). A judgement slower than the remainder was then certain to lose —
   * the Eval expired, its Triggers went back into the queue under a new evalId, and the answer that finally arrived was
   * dropped for naming an Eval that no longer existed, while the call itself ran on for its own four minutes.
   */
  private remaining(evalId: string, triggerId: string): number | undefined {
    const candidate = this.host.engine.candidate(triggerId)
    if (candidate?.evalId !== evalId) return undefined
    const deadline = candidate.thread.evaluating?.deadline
    if (deadline === undefined) return undefined
    const left = Date.parse(deadline) - Date.now()
    return Number.isFinite(left) ? Math.max(0, left) : undefined
  }
  /** Starts, or restarts, the fallback deadline for `evalId`; does nothing when no fallback is configured. */
  private arm(evalId: string, triggerId: string): void {
    if (!this.host.judge) return
    this.disarm(evalId)
    // The Session may never get more than the Eval has left: waiting past the deadline asks for an answer nobody reads.
    const left = this.remaining(evalId, triggerId)
    const wait = left === undefined ? MasterAssessor.FALLBACK_MS : Math.min(MasterAssessor.FALLBACK_MS, left)
    if (wait <= 0) return
    const timer = setTimeout(() => { void this.fallback(evalId, triggerId) }, wait)
    ;(timer as { unref?: () => void }).unref?.()
    this.timers.set(evalId, timer)
  }
  /** Drops a pending fallback deadline. */
  private disarm(evalId: string): void {
    const timer = this.timers.get(evalId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.timers.delete(evalId)
  }
  /**
   * Decides an Eval the main Session has not answered, using the configured judgement call.
   *
   * The call is bounded by what is left of the Eval's own deadline, not by a budget of its own: an answer that arrives
   * after the deadline names an Eval that has already been requeued, so it would be dropped however good it was.
   *
   * A failure here is silent on purpose: the Session may still answer, and its deadline still ends the Eval. What this
   * must not do is decide twice — the Eval is re-read before the outcome is recorded, so a late Session answer wins.
   */
  private async fallback(evalId: string, triggerId: string): Promise<void> {
    this.timers.delete(evalId)
    const judge = this.host.judge
    if (!judge) return
    const bounded = new AbortController()
    const stop = () => bounded.abort(this.controller.signal.reason)
    if (this.controller.signal.aborted) stop()
    else this.controller.signal.addEventListener('abort', stop, { once: true })
    const left = this.remaining(evalId, triggerId)
    // A timer rather than `AbortSignal.timeout`: this one has to move with the clock the Eval's own deadline reads.
    const deadline = left === undefined ? undefined : setTimeout(() => {
      bounded.abort(new Error('The evaluation deadline passed before the judgement answered'))
    }, left)
    try {
      // Inside the try: a timer can outlive the store it was armed against, and a rejection here would surface as an
      // unhandled one in whatever process the timer happened to fire in.
      const candidate = this.host.engine.candidate(triggerId)
      if (candidate?.evalId !== evalId) return
      const result = await judge(candidate, bounded.signal)
      if (this.host.engine.candidate(triggerId)?.evalId !== evalId) return
      await this.record(triggerId, result)
    } catch (error) {
      // A judgement cut off by the deadline says so: it is the case that used to look like a fallback that never ran,
      // because the call kept going for minutes after the Eval it served had been requeued.
      if (bounded.signal.aborted && !this.controller.signal.aborted) {
        console.warn('[dsh-superagent] the judgement call was stopped at the Eval deadline; the Session may still answer',
          error instanceof Error ? error.message : String(error))
        return
      }
      // Left to the Session and to the Eval's own deadline, but never silently: a fallback that fails on every Eval looks
      // exactly like one that was never configured, and that is how it went unnoticed for a night.
      console.error('[dsh-superagent] the judgement call failed; the Eval is left to its own deadline', error)
    } finally {
      if (deadline !== undefined) clearTimeout(deadline)
      this.controller.signal.removeEventListener('abort', stop)
    }
  }
  /** Whether `evalId` is still the active evaluation for `trigger`. */
  private live(evalId: string, trigger: Trigger): boolean { return this.host.engine.candidate(trigger.id)?.evalId === evalId }
  /** Drop an Eval's context and reads once it finishes; any running load for it discards its result. */
  release(evalId: string): void { this.disarm(evalId); this.evals.delete(evalId) }
  /** Resolve the active evaluation for a trigger; historical triggers have none, and explicit requests are routed instead. */
  private evalFor(triggerId: string): { candidate: Candidate; trigger: Trigger } {
    const candidate = this.host.engine.candidate(triggerId)
    if (!candidate) throw new Error('No assessment is in progress for this trigger; it was already decided, timed out, or never reached assessment')
    if (candidate.strength === 'explicit') throw new Error(EXPLICIT)
    const trigger = candidate.triggers.find(item => item.id === triggerId)!
    return { candidate, trigger }
  }
  /** Returns or initializes the read cache for `evalId`, seeded with the trigger's own message and image references; throws if `evalId` has finished. */
  private reads(evalId: string, trigger: Trigger): EvalReads {
    let reads = this.evals.get(evalId)
    if (!reads) {
      // Reject reads after the evaluation ends so completed evaluations do not retain cached state.
      if (!this.live(evalId, trigger)) throw new Error(FINISHED)
      const context = this.host.threadContext(trigger)
      const messages = new Map([[context?.messageId ?? '', trigger.text]])
      reads = { cache: { snapshots: new Map(), images: new Map(), messages, cursors: new Set() } }
      this.evals.set(evalId, reads)
      this.imageReferences(context, trigger, trigger.text, context?.messageId ?? '', reads.cache)
    }
    return reads
  }
  private imageReferences(context: TriggerContext | undefined, trigger: Trigger, text: string, messageId: string, cache: ReadCache) {
    return (context?.images(text) ?? []).map(imageKey => {
      const imageId = `${messageId}/${imageKey}`
      cache.images.set(imageId, { id: messageId, text })
      return { message_id: messageId, image_key: imageKey, read: { trigger_id: trigger.id, resource: 'image', image_id: imageId } }
    })
  }
  /** Loads and caches the initial bounded thread window once per evaluation (including after a host restart). */
  private async seed(evalId: string, trigger: Trigger, caller?: AbortSignal): Promise<void> {
    caller?.throwIfAborted()
    const reads = this.reads(evalId, trigger)
    if (reads.context || reads.error !== undefined) return
    const thread = this.host.threadContext(trigger)
    if (!thread) { reads.error = NO_CONTEXT; return }
    let loading = reads.loading
    if (!loading) {
      // Guard against concurrent completion or replacement while async context loading is running.
      const current = () => this.evals.get(evalId)?.loading === loading
      // Defer start until `reads.loading` is assigned below so `current()` holds from the first step.
      loading = Promise.resolve().then(async () => {
        try {
          const timeout = AbortSignal.timeout(this.host.deployment.admissionContextTimeoutMs.get())
          const signal = AbortSignal.any([this.controller.signal, ...(caller ? [caller] : []), timeout])
          const commands = this.host.commands.withSignal(signal)
          const context = await admissionContext(thread, commands, this.host.deployment.admissionContextMaxPages.get())
          if (!current()) return
          reads.context = context
          // Allow pagination to continue from the end of the initial window.
          if (context.next) reads.cache.cursors.add(context.next)
          for (const message of context.messages) if (!message.deleted) {
            reads.cache.messages.set(message.id, message.text)
            this.imageReferences(thread, trigger, message.text, message.id, reads.cache)
          }
        } catch (error) {
          caller?.throwIfAborted()
          if (current()) reads.error = `Thread context unavailable: ${String(error).slice(0, 300)}. Use orchestrator_eval_read before deciding based on missing context.`
        }
      }).finally(() => { if (current()) delete reads.loading })
      reads.loading = loading
    }
    await loading
    caller?.throwIfAborted()
    if (!this.live(evalId, trigger)) throw new Error(FINISHED)
  }
  /**
   * Returns the `orchestrator_eval` payload: the trigger's text once (up to `TRIGGER_CHARS`), batch peers, related tickets
   * on the thread, the Policy version its Eval was built from, and the initial thread window (first five messages and five
   * on either side of the trigger, truncated to `WINDOW_CHARS` or `NEAR_CHARS` for its two nearest neighbours with total
   * length and image IDs, plus other loaded messages as `STUB_CHARS` previews; `orchestrator_eval_read` reads any message
   * in full by ID).
   * Assessment instructions live in the main Session's prompt (`prompts/admission.md`), not in this payload.
   */
  async context(triggerId: string, signal?: AbortSignal) {
    const { candidate, trigger } = this.evalFor(triggerId)
    await this.seed(candidate.evalId, trigger, signal)
    const { context, error } = this.evals.get(candidate.evalId) ?? {}
    const source = this.host.threadContext(trigger)
    const images = (text: string) => source?.images(text) ?? []
    const imageIds = (id: string, text: string) => { const keys = images(text); return keys.length
      ? { images: keys.map(key => `${id}/${key}`) } : {} }
    const cut = (text: string, limit: number) => text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length }
    const thread = context ? (() => {
      const shown = new Map(context.window.entries.map(entry => [entry.message.id, entry]))
      const at = context.messages.findIndex(message => message.id === source?.messageId)
      const messages = context.messages.map((message, index) => {
        const author = { id: message.id, from: message.from, ...message.bot ? { bot: true } : {} }
        if (message.deleted) return { ...author, deleted: true }
        if (!shown.has(message.id)) return { ...author, preview: message.text.replace(/\s+/g, ' ').slice(0, STUB_CHARS) }
        // The trigger's own text is already included once at the top level.
        if (index === at) return { ...author, at: message.at, trigger: true }
        const near = at >= 0 && Math.abs(index - at) <= 2
        return { ...author, at: message.at, ...cut(message.text, near ? NEAR_CHARS : WINDOW_CHARS), ...imageIds(message.id, message.text) }
      })
      return { complete: context.complete, loaded_messages: context.messages.length, source_found: context.window.source_found,
        ...context.next ? { next_cursor: context.next } : {}, messages }
    })() : { error: error ?? 'Call orchestrator_eval to load initial context', complete: false }
    const settings = this.host.settings()
    const others = candidate.triggers.filter(item => item.id !== trigger.id)
    return { trigger_id: trigger.id, strength: candidate.strength, mode: settings.eval.mode,
      source: { kind: trigger.source, actor: trigger.actor.id, thread: threadKey(trigger.threads[0]!), ...(trigger.url
        ? { url: trigger.url } : {}) },
      ...cut(trigger.text, TRIGGER_CHARS), ...imageIds(source?.messageId ?? '', trigger.text),
      ...others.length ? { batch: others.map(item => {
        const text = cut(item.text, WINDOW_CHARS)
        return { trigger_id: item.id, actor: item.actor.id, at: item.at, ...text, ...'chars' in text ? { read: `trigger/${item.id}` } : {} }
      }) } : {},
      // The rules are in the main Session's Policy section, which names the version the candidate's Eval was built from.
      ...relatedTickets(candidate.tickets), policy_version: candidate.policyVersion,
      thread }
  }
  /**
   * Serves bounded paginated text or image attachments from the evaluation's thread context or repository for
   * `orchestrator_eval_read`; `agent` is the main Session, which receives images as attachments.
   */
  async read(agent: Agent, read: EvalRead, signal: AbortSignal) {
      const { candidate, trigger } = this.evalFor(read.trigger_id)
      await this.seed(candidate.evalId, trigger, signal)
      const { cache } = this.reads(candidate.evalId, trigger)
      const { snapshots, images, messages, cursors } = cache
      const commands = this.host.commands.withSignal(AbortSignal.any([this.controller.signal, signal]))
      if (read.resource === 'image') {
        if (read.offset !== 0) throw new Error('Images are not paginated; use offset 0')
        const image = images.get(read.image_id!)
        if (!image) throw new Error('Unknown image reference. Read the source/root/thread for this trigger first and copy its image read arguments.')
        const source = this.host.threadContext(trigger)
        if (!source) throw new Error(NO_CONTEXT)
        const key = read.image_id!.slice(read.image_id!.indexOf('/') + 1)
        return source.image(agent, commands, image, key, this.host.deployment.stateDir, signal)
      }
      const cacheKey = JSON.stringify([read.resource, read.path, read.cursor, read.message_id])
      if (read.offset > 0) {
        const cached = snapshots.get(cacheKey)
        if (cached === undefined) throw new Error('Read this resource at offset 0 first')
        return textPage(read.resource, cached, read.offset, 4000)
      }
      let body: string
      const source = this.host.threadContext(trigger)
      if (read.resource === 'message') {
        const message = messages.get(read.message_id ?? source?.messageId ?? '')
        if (message === undefined) throw new Error('Unknown message reference. Use resource=root/parent or read the thread first; copy a returned message read call.')
        body = message
      }
      else if (read.resource === 'thread' || read.resource === 'root' || read.resource === 'parent') {
        if (!source) throw new Error(NO_CONTEXT)
        if (read.cursor !== undefined && !cursors.has(read.cursor)) throw new Error('Unknown thread cursor. First call {resource:"thread"}; then copy the returned next_read exactly.')
        const result = await source.read(commands, read.resource, read.cursor)
        const references = result.messages.filter(message => !message.deleted).flatMap(message => {
          messages.set(message.id, message.text)
          return this.imageReferences(source, trigger, message.text, message.id, cache)
        })
        if (result.next) cursors.add(result.next)
        const next = result.next ? { trigger_id: trigger.id, resource: 'thread', cursor: result.next } : null
        body = JSON.stringify({ images: references, next_read: next, ...result.body })
      }
      else {
        body = await readRepositoryPath(commands, read.path!, read.resource === 'directory' ? 'directory' : 'file')
      }
      snapshots.set(cacheKey, body)
      return textPage(read.resource, body, read.offset, 4000)
  }
  /** Converts the assessment into an outcome under current settings and passes it to `Engine.decide` for policy verification. */
  async decide(triggerId: string, result: z.infer<typeof AssessmentSchema>, signal?: AbortSignal): Promise<{ state: string; ticket_id?: string; reason: string }> {
    const { candidate } = this.evalFor(triggerId)
    signal?.throwIfAborted()
    let outcome: AssessmentOutcome = assessmentOutcome(result, this.host.settings(), candidate.strength)
    if (outcome.kind === 'accept' && outcome.acknowledgement) outcome = { ...outcome, acknowledgement: checkedImText(outcome.acknowledgement) }
    const decision = this.host.engine.decide(triggerId, { ...outcome, evalId: candidate.evalId })
    return { state: decision.kind, ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}), reason: reasonText(decision.reason) }
  }
  /**
   * Records an outcome for a candidate the main Session never answered.
   *
   * Deliberately not `decide`: that one is the Session's own tool, and it refuses an explicit request because a Session
   * is there to route it instead. When nothing routes it, refusing again decides nothing, and the Eval expires — which
   * is exactly what a scheduled or directly addressed request did all night. So the outcome is computed here under the
   * candidate's own strength, and `Engine.decide` still verifies it against the policy.
   */
  private async record(triggerId: string, result: z.infer<typeof AssessmentSchema>): Promise<void> {
    const candidate = this.host.engine.candidate(triggerId)
    if (!candidate) return
    let outcome: AssessmentOutcome = assessmentOutcome(result, this.host.settings(), candidate.strength)
    if (outcome.kind === 'accept' && outcome.acknowledgement) outcome = { ...outcome, acknowledgement: checkedImText(outcome.acknowledgement) }
    this.host.engine.decide(triggerId, { ...outcome, evalId: candidate.evalId })
  }
  /** Aborts in-flight reads and drops pending fallback deadlines when the runtime stops, so a timer cannot fire into a closed store. */
  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.controller.abort()
  }
}
