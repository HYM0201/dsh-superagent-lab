/**
 * Chooses the model a ticket's worker runs on, from the kind of work its accept recorded.
 *
 * The rule that shapes this file: a configuration names preferences, not facts. The providers a deployment routes to
 * change — a person enables a model, a channel loses its quota — so a route that hardcoded one provider's model would
 * stop working the day the channel changed. Measured on this host: no single channel offered every model the four kinds
 * want, and the one channel that did was not the one configured.
 *
 * So each kind carries an ordered list of candidates, and the first one this deployment can actually reach wins. When
 * none can be reached the main model runs it, because a worker on the main model still finishes the ticket while a
 * refusal finishes nothing. `chosen` records which candidate won and whether the main model was a fallback, so a person
 * reading a ticket can tell "kimi did this" from "kimi was unavailable, so the main model did".
 */
import type { RouteCandidate, Route, RoleModel, Settings } from '../policy.ts'

/** Which model a ticket ran on, and why. */
export interface RouteChoice {
  /** The route used; `main` means every candidate for this kind was unusable. */
  source: 'route' | 'main'
  model: RoleModel
  /** The index into the kind's candidate list that won, or -1 for the main model. */
  candidate: number
  /** Why earlier candidates were skipped, in order, for a person reading the ticket. */
  skipped: { candidate: RouteCandidate; reason: string }[]
}

/** The model a deployment runs a worker on when a kind names none. */
export const mainModel = (settings: Pick<Settings, 'executor'>): RoleModel | null => settings.executor.model

/** The candidates a kind prefers; a kind that names none just uses the main model. */
export const candidatesFor = (route: Route, kind: keyof Route): RouteCandidate[] => route[kind] ?? []

/**
 * Whether a candidate can be used here, and the resolved selection when it can.
 *
 * Resolution goes through the live provider, so a candidate naming a provider this deployment does not have fails here
 * rather than at the worker's first request, where the ticket would already be open and half-run.
 */
export type Resolve = (candidate: RouteCandidate) => Promise<{ provider: string; model: string; reasoningEffort?: string } | undefined>

/**
 * Picks the model for a kind.
 *
 * `resolve` returning undefined is the "not usable here" answer; a thrown error is treated the same way, because a
 * provider that refuses to resolve is exactly the case the next candidate exists for.
 * @param route - the configured candidates per kind.
 * @param kind - the kind the accept recorded; `undefined` (a ticket from before kinds existed) behaves as `ops`.
 * @param resolve - the deployment's own resolution of a candidate, which is `resolveRoleModel` in the application.
 * @returns the winning model and why the others were skipped.
 */
export async function chooseWorkerModel(route: Route, kind: keyof Route | undefined, resolve: Resolve,
  main: RoleModel | null): Promise<RouteChoice> {
  const wanted = candidatesFor(route, kind ?? 'ops')
  const skipped: RouteChoice['skipped'] = []
  for (const [index, candidate] of wanted.entries()) {
    let resolved: Awaited<ReturnType<Resolve>>
    try { resolved = await resolve(candidate) } catch (error) { resolved = undefined; skipped.push({ candidate, reason: String(error).slice(0, 200) }) }
    if (!resolved) { if (!skipped.some(item => item.candidate === candidate)) skipped.push({ candidate, reason: 'not resolvable on this deployment' }); continue }
    return { source: 'route', model: { provider: resolved.provider, model: resolved.model,
      ...(resolved.reasoningEffort ? { reasoningEffort: resolved.reasoningEffort } : {}) }, candidate: index, skipped }
  }
  // Nothing the kind wanted is reachable: the main model still finishes the ticket, and the record says it was a fallback.
  return { source: 'main', model: main ?? { provider: '', model: '' }, candidate: -1, skipped }
}
