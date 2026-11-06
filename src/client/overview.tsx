/** Overview page: pending Tickets beside Executor load, active system problems, and a 24-hour funnel of counts. */
import type { ReactNode } from 'react'
import { usePoll, type Problem } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { TicketLine } from './rows.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { healthText, localized, reasonLabel, valueLabel, readableMarkers } from './text.ts'
import { CheckSetupButton, ConfirmButton, Hint, LoadState, Section, SetupMessage } from './widgets.tsx'

/** One worker slot: filled while running, filled while a queued Ticket has taken it, else an empty shell. */
export type Slot = 'running' | 'queued' | 'empty'
/** The Executor fields this page draws; each may be missing from a partial answer. */
export interface OverviewLoad { running?: number; queued?: number; maxWorkers?: number; idle?: number }
/** The flow fields this page draws; each may be missing from a partial answer. */
export interface OverviewFlow { received?: number; filtered?: number; judged?: number; accepted?: number; dropped?: number }

/**
 * A count that a missing, non-finite or negative field reads as zero.
 *
 * The Overview counts are never negative, so a negative one is not a count to draw: a bar's width taken from it would be
 * negative, which CSS ignores, leaving the bar invisible rather than at zero.
 */
const count = (value: number | undefined): number =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, value) : 0
/** One slot per worker: `running` filled first, then `queued`, the rest empty shells. */
export function overviewSlots(load: OverviewLoad): Slot[] {
  const total = Math.min(Math.max(count(load.maxWorkers), 1), 16)
  const running = Math.min(count(load.running), total), queued = Math.min(count(load.queued), total - running)
  return Array.from({ length: total }, (_, index) => index < running ? 'running'
    : index < running + queued ? 'queued' : 'empty')
}
/**
 * Each stage's width against the largest fixed stage, so the funnel shows how the numbers fall away.
 *
 * The two conditional stages - filtered and dropped - only render when they happened, so a zero there is not a stage
 * that went to nothing but a step that never took place. The three fixed stages keep their shape at zero: a hollow track
 * says "nothing yet", where no track at all would say the stage does not exist.
 */
export function overviewRatios(flow: OverviewFlow) {
  const received = count(flow.received), filtered = count(flow.filtered), judged = count(flow.judged)
  const accepted = count(flow.accepted), dropped = count(flow.dropped)
  const base = Math.max(received, judged, accepted, 1)
  const ratio = (value: number) => Math.round(value / base * 100)
  return { received, filtered, judged, accepted, dropped,
    empty: received === 0 && judged === 0 && accepted === 0,
    ratios: { received: ratio(received), filtered: ratio(filtered), judged: ratio(judged), accepted: ratio(accepted),
      dropped: ratio(dropped) } }
}

/** A span of wall time as hours and minutes, the way a person reads a total rather than a millisecond count. */
const span = (ms: number): string => {
  const minutes = Math.round(ms / 60_000)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** The kinds a Ticket can be, matching the locale keys that name them. */
export type TaskKind = 'code' | 'writer' | 'research' | 'ops'
/** What the Tickets recorded over their whole life, and how that work divides by kind. */
export interface LifetimeView {
  /** No Ticket has ever run, so the page says so rather than showing a row of zeros. */
  empty: boolean
  /** One figure per thing a person judges the automation by. */
  kpis: { label: DshSuperagentKey; value: string; tone: 'neutral' | 'success' | 'error' }[]
  /** Each kind with its Ticket count and its share of them all, largest first. */
  kinds: { kind: TaskKind; tickets: number; ratio: number }[]
}

/**
 * Reads the usage answer as lifetime totals.
 *
 * A completion rate is completed over completed plus failed: a Ticket still open is neither, and counting it as a
 * failure would make a healthy deployment look broken. Kinds with no Tickets are left out, since a kind nobody used is
 * not a kind that did nothing.
 */
export function usageTotals(usage: { totals?: Partial<Record<'tickets' | 'assignments' | 'timeMs' | 'completed' | 'failed', number>>
  kinds?: { kind?: string; tickets?: number }[] } | undefined): LifetimeView {
  const tickets = count(usage?.totals?.tickets), assignments = count(usage?.totals?.assignments)
  const timeMs = count(usage?.totals?.timeMs), completed = count(usage?.totals?.completed), failed = count(usage?.totals?.failed)
  if (tickets === 0) return { empty: true, kpis: [], kinds: [] }
  const judged = completed + failed
  const kpis: LifetimeView['kpis'] = [
    { label: 'lifetimeTickets', value: String(tickets), tone: 'neutral' },
    { label: 'lifetimeAssignments', value: String(assignments), tone: 'neutral' },
    { label: 'lifetimeWorked', value: span(timeMs), tone: 'neutral' },
    // The rate says nothing when nothing ended yet, so it reads as the plain counts instead of a made-up percentage.
    { label: 'lifetimeOutcome', value: `${completed} / ${judged}`, tone: judged ? completed > failed ? 'success' : 'error' : 'neutral' },
  ]
  // Only the kinds this page can name: a kind a deployment never used, or one added later, is left out rather than shown
  // under a label nobody wrote.
  const known: TaskKind[] = ['ops', 'code', 'writer', 'research']
  const listed = (usage?.kinds ?? []).flatMap(item => known.includes(item.kind as TaskKind)
    ? [{ kind: item.kind as TaskKind, tickets: count(item.tickets) }] : [])
    .filter(item => item.tickets > 0).sort((a, b) => b.tickets - a.tickets)
  const most = Math.max(0, ...listed.map(item => item.tickets), 1)
  return { empty: false, kpis,
    kinds: listed.map(item => ({ ...item, ratio: Math.round(item.tickets / most * 100) })) }
}


function ProblemLine({ problem, onChanged }: { problem: Problem; onChanged: () => Promise<void> }) {
  const { t, call, navigate } = usePanel()
  const post = useAction((request: () => Promise<unknown>) => request(), { reload: onChanged })
  const row = (title: string, detail: ReactNode, route: Route | undefined, hint?: string, actions?: ReactNode) => <li
    className="dt-row dt-link dt-att dt-att-error">
    <div className="dt-row-main">
      <div className="dt-att-what">{route ? <button type="button" className="dt-open dt-open-wrap"
        onClick={() => navigate(route)}>{title}</button> : title}</div>
      {detail}{hint && <Hint>{hint}</Hint>}{actions && <div className="dt-row-meta dt-row-buttons">{actions}</div>}
    </div>
  </li>
  const go = (label: string, route: Route) => <Button variant="outline" size="sm" icon={<Icon name="settings"
    size={14} />} onClick={() => navigate(route)}>{label}</Button>
  const raw = (text: string | undefined) => text && <p className="dt-error dt-clamp dt-mono">{text}</p>
  const worded = (text: string) => <p className="dt-error">{text}</p>
  switch (problem.kind) {
    // A failed Feishu bot check pauses only the Feishu Source; other setup problems halt the entire service.
    case 'setup': return row(t(problem.place === 'feishu' ? 'problemSetupFeishu' : 'problemSetup'), <p className="dt-error"><SetupMessage
      problem={problem} /></p>,
      setupPage(problem.place), t(`problemSetupFix.${problem.place}`), <CheckSetupButton />)
    case 'no-source': return row(t('problemNoSource'), undefined, settingsRoute('source'), undefined, go(t('actionOpenSources'),
      settingsRoute('source')))
    case 'no-allowed': return row(t('problemNoAllowed'), undefined, settingsRoute('eval'), undefined, go(t('actionAddAllowed'),
      settingsRoute('eval')))
    case 'executor-paused': return row(t('problemPaused'), undefined, { page: 'execution' }, undefined,
      <ConfirmButton variant="outline" icon="play" label={t('resumeProcessing')} title={t('resumeProcessing')}
        message={t('resumeProcessingConfirm')}
        onConfirm={async () => { await call('POST executor/pause', { body: { paused: false } }); await onChanged() }} />)
    case 'runtime-error': return row(t('problemRuntime', { name: valueLabel(t, 'health', problem.name) }), raw(problem.detail), undefined)
    case 'source-error': {
      const health = problem.source.health
      return row(t('sourceError', { source: localized(t, problem.source.title) }), health.code ? worded(healthText(t, health))
        : raw(health.detail), { page: 'source' }, t('sourceErrorHint'))
    }
    case 'eval-overdue': return row(t('problemEvalOverdue', { thread: readableMarkers(t, problem.thread.title) }), undefined, { page: 'trigger',
      id: problem.thread.key })
    case 'eval-unavailable': return row(t('problemEvalUnavailable', { thread: readableMarkers(t, problem.thread.title) }), raw(reasonLabel(t,
      problem.reason)),
      { page: 'trigger', id: problem.thread.key, query: { trigger: problem.triggerId } }, undefined, <>
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => call('POST triggers/:id/requeue', { id: problem.triggerId })) }}>{t('requeue')}</Button>
        <Button variant="outline" size="sm" icon={<Icon name="dismiss" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => call('POST decisions/:id/dismiss', { id: problem.decisionId })) }}>{t('dismiss')}</Button>
      </>)
    case 'outgoing': return row(t('problemReply', { source: valueLabel(t, 'source', problem.outgoing.channel.source),
      attempts: problem.outgoing.attempts }),
      raw(problem.outgoing.error), undefined)
  }
}

export function OverviewPage() {
  const { t, call, navigate } = usePanel()
  const { setup } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET overview'), [])
  // What the Tickets recorded over their whole life: the same poll reads it, so a page that shows only the last day
  // does not hide everything the deployment has ever done.
  const { data: usage } = usePoll(() => call('GET usage'), [])
  if (!data) return <LoadState error={error} loading />
  const stat = (label: string, value: ReactNode, route?: Route) => <span className="dt-stat">
    <span className="dt-stat-label">{label}</span>
    {route ? <button type="button" className="dt-textlink dt-stat-value" onClick={() => navigate(route)}>{value}</button> : <span
      className="dt-stat-value">{value}</span>}
  </span>
  const more = (route: Route) => <button type="button" className="dt-textlink dt-more-link"
    onClick={() => navigate(route)}>{t('details')}</button>
  const goSources = () => navigate(settingsRoute('source'))
  const start = <Button variant="outline" size="sm" icon={<Icon name="settings" size={14} />}
    onClick={goSources}>{t('actionOpenSources')}</Button>
  const flow = overviewRatios(data.flow)
  const slots = overviewSlots(data.executor)
  const lifetime = usageTotals(usage)
  // The bar is drawn beside the count it stands for and carries no text of its own: the number is the readable form.
  const funnelRow = (stage: string, label: string, value: number, ratio: number, route?: Route) => <div
    className="dt-funnel-row" data-stage={stage} key={stage}>
    {stat(label, value, route)}
    <span className="dt-funnel-track" data-empty={ratio === 0 || undefined} aria-hidden="true">
      <span className="dt-funnel-fill" style={{ width: `${ratio}%` }} /></span>
  </div>
  return <>
    {error && <LoadState error={error} loading={false} />}
    <div className="dt-board">
      <section className="dt-tile">
        <h2 className="dt-tile-head"><span className="dt-section-name">{t('pendingTickets')}</span>
          <span className="dt-count">{data.person.length}</span></h2>
        <div className="dt-tile-body">
          {data.person.length ? <ul className="dt-list dt-cards">{data.person.map(ticket => <TicketLine key={ticket.id} ticket={ticket}
            question onChanged={reload} />)}</ul>
            : <div className="dt-empty"><span>{t('needsYouNone')}</span>{start}</div>}
        </div>
      </section>
      <section className="dt-tile">
        <h2 className="dt-tile-head"><span className="dt-section-name">{t('term.executor')}</span>
          <span style={{ marginLeft: 'auto' }}>{more({ page: 'execution' })}</span></h2>
        <div className="dt-tile-body">
          {/* Pauses surface in `problems` above, so the slot strip renders the same in both states; while setup waits, nothing runs. */}
          {setup?.problem ? <Hint>{t('executorWaitingSetup')}</Hint> : <>
            <div className="dt-slots" aria-hidden="true">{slots.map((state, index) => <span key={index} className="dt-slot"
              data-state={state === 'empty' ? undefined : state} />)}</div>
            <div className="dt-slot-legend">
              {stat(t('executingLabel'), `${data.executor.running} / ${data.executor.maxWorkers}`)}
              {stat(t('queuedLabel'), data.executor.queued)}
              {stat(t('idleLabel'), data.executor.idle)}
            </div>
          </>}
        </div>
      </section>
    </div>
    {/* The life of the deployment, not the last day: one figure per kind of thing a person judges the automation by. */}
    {lifetime.empty ? null : <section className="dt-tile">
      <h2 className="dt-tile-head"><span className="dt-section-name">{t('lifetimeTitle')}</span></h2>
      <div className="dt-tile-body">
        <div className="dt-kpis">
          {lifetime.kpis.map(kpi => <div className="dt-kpi" data-tone={kpi.tone} key={kpi.label}>
            <span className="dt-kpi-value">{kpi.value}</span>
            <span className="dt-kpi-label">{t(kpi.label)}</span>
          </div>)}
        </div>
      </div>
    </section>}
    {/* How the work divides by kind, so a deployment's shape is visible and not only its total. */}
    {lifetime.kinds.length === 0 ? null : <section className="dt-tile">
      <h2 className="dt-tile-head"><span className="dt-section-name">{t('byKindTitle')}</span>
        <span style={{ marginLeft: 'auto' }}>{more({ page: 'execution' })}</span></h2>
      <div className="dt-tile-body">
        <div className="dt-kinds">
          {lifetime.kinds.map(kind => <div className="dt-kind" key={kind.kind}>
            <span className="dt-kind-label">{t(`taskKind.${kind.kind}`)}</span>
            <span className="dt-kind-value">{kind.tickets}</span>
            <span className="dt-kind-track" data-empty={kind.ratio === 0 || undefined} aria-hidden="true">
              <span className="dt-kind-fill" style={{ width: `${kind.ratio}%` }} /></span>
          </div>)}
        </div>
      </div>
    </section>}
    {data.problems.length > 0 && <Section title={t('problems')} count={data.problems.length}>
      <ul className="dt-list dt-cards">{data.problems.map((problem, index) => <ProblemLine key={index} problem={problem}
        onChanged={reload} />)}</ul>
    </Section>}
    <Section title={t('lastDay')} action={more({ page: 'trigger', query: { filter: 'recent' } })}>
      {/* Received and evaluated counts operate on Triggers rather than Threads or Decisions, so they do not link to filtered views. */}
      {flow.empty ? <div className="dt-empty"><span>{t('overviewEmpty')}</span>{start}</div>
        : <div className="dt-funnel">
          {funnelRow('received', t('flowReceivedLabel'), flow.received, flow.ratios.received)}
          {flow.filtered > 0 && funnelRow('filtered', t('flowFilteredLabel'), flow.filtered, flow.ratios.filtered,
            { page: 'source' })}
          {funnelRow('judged', t('flowJudgedLabel'), flow.judged, flow.ratios.judged)}
          {funnelRow('accepted', t('flowAcceptedLabel'), flow.accepted, flow.ratios.accepted,
            { page: 'eval', query: { window: '24h' } })}
          {flow.dropped > 0 && funnelRow('dropped', t('flowDroppedLabel'), flow.dropped, flow.ratios.dropped,
            { page: 'source' })}
        </div>}
    </Section>
  </>
}
