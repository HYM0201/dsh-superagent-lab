/**
 * The model layer a watchdog checks, beyond whether an HTTP route answers and a process is alive.
 *
 * `watchdog-loop.ps1` can see that the management API replied, which proves the web server runs. It cannot see whether
 * the models this deployment named still exist: a provider whose catalog failed to load, or a model someone renamed,
 * leaves a working API and a service that cannot assess or execute anything. This module answers that question from
 * the same catalog the panel reads, so a check needs no extra credential and no model call of its own.
 */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { Settings } from '../policy.ts'

/** The models a deployment named, by the role that uses them. */
export interface NamedModel {
  /** `eval` assesses a Trigger, `worker` accepts a Ticket; the panel's wording is taken from this. */
  readonly role: 'eval' | 'worker'
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** What the check found, in the terms an operator acts on. */
export interface ModelWatch {
  /** `ok` when every named model is availble, `unconfigured` when a role has no model, `broken` when one is missing. */
  readonly state: 'ok' | 'unconfigured' | 'broken'
  /** The problems, each naming the role and what to change; empty when `ok`. */
  readonly problems: readonly string[]
  /** Providers whose catalog lookup failed, so an operator knows a whole route is missing rather than one model. */
  readonly failedProviders: readonly string[]
}

/**
 * The models the settings name, one entry per role that has one.
 *
 * An unset model is not a problem here: a deployment may deliberately let the host's default apply, and the panel shows
 * that. A role with no model therefore reports `unconfigured` rather than `broken`.
 */
export function namedModels(settings: Settings): NamedModel[] {
  const named: NamedModel[] = []
  const { eval: evaluation, executor } = settings
  if (evaluation.model) named.push({ role: 'eval', ...evaluation.model })
  if (executor.model) named.push({ role: 'worker', ...executor.model })
  return named
}

/**
 * Checks the named models against the host's catalog.
 *
 * A provider absent from `routableProviders` is reported once, as a failed route, because every model on it is
 * unavailable for the same reason; a provider present but without the named model is reported per role, because that is
 * a different fix — renaming the model rather than reloading the provider.
 * @param settings - the saved settings, whose roles name the models.
 * @param catalog - the catalog the host built, as the panel's model picker reads it.
 */
export function watchModels(settings: Settings, catalog: ModelCatalog | undefined): ModelWatch {
  const named = namedModels(settings)
  if (!named.length) return { state: 'unconfigured', problems: [], failedProviders: [] }
  // A catalog this host could not read leaves every named model unverifiable, which is its own answer rather than a pass.
  if (!catalog) {
    return { state: 'broken', failedProviders: [], problems: [`The host read no model catalog, so ${named.map(entry => entry.role).join(' and ')} cannot be verified`] }
  }
  const failedProviders = catalog.failures.map(failure => failure.id)
  const problems: string[] = []
  for (const entry of named) {
    const message = catalog.failures.find(failure => failure.id === entry.provider)?.message
    if (message !== undefined) {
      problems.push(`The ${entry.role} role uses ${entry.provider}, whose catalog did not load: ${message}`)
      continue
    }
    const group = catalog.groups.find(candidate => candidate.id === entry.provider)
    if (!group) { problems.push(`The ${entry.role} role uses ${entry.provider}, which this host does not offer`); continue }
    const model = group.models.find(candidate => candidate.id === entry.model)
    if (!model) {
      problems.push(`The ${entry.role} role uses ${entry.model} on ${entry.provider}, which that provider no longer offers`)
      continue
    }
    // An effort the model does not declare is accepted by the API and rejected at request time, so it is checked here.
    // A model that declares no reasoning at all offers no effort, so asking one is a problem in its own right.
    const efforts = model.reasoning?.efforts.map(effort => effort.id) ?? []
    if (entry.reasoningEffort && !efforts.includes(entry.reasoningEffort)) {
      const offered = efforts.length ? `which offers ${efforts.join(', ')}` : 'which declares no reasoning effort'
      problems.push(`The ${entry.role} role asks for reasoning effort ${entry.reasoningEffort} on ${entry.model}, ${offered}`)
    }
  }
  return { state: problems.length ? 'broken' : 'ok', problems, failedProviders }
}

/**
 * The report line a status script prints, kept here so its wording is tested rather than written twice.
 * @param watch - the result of `watchModels`.
 */
export function modelWatchLine(watch: ModelWatch): string {
  if (watch.state === 'ok') return 'models: every named model is available'
  if (watch.state === 'unconfigured') return 'models: no model is named, so each role uses the host default'
  return `models: ${watch.problems.length} problem(s): ${watch.problems.join('; ')}`
}
