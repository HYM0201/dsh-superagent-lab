/**
 * Reads the structure a worker leaves in its Ticket directory, so the host can check a report instead of believing it.
 *
 * A worker's prose report says "done" and nothing in it can be verified. `report.json` is the part a machine can hold to:
 * the host reads it when the Ticket ends, and the files it names are checked against the disk. A worker that writes none,
 * or writes something unreadable, is not an error: the host then falls back to the names the request spelled out.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkerArtifacts } from '../core/index.ts'

/** The name a worker's structured report takes inside its Ticket's own directory. */
export const ARTIFACTS_FILE = 'report.json'

/** The strings of one list, or undefined when the value is not a list: anything else is left for a reader, not a check. */
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : undefined

/**
 * What the worker of `directory` left as `report.json`, or undefined when the file is absent, unreadable, not an object, or
 * names nothing: an empty report is the same as none, and a broken one must not stop a Ticket from ending.
 */
export function readArtifacts(directory: string | undefined): WorkerArtifacts | undefined {
  if (!directory) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(join(directory, ARTIFACTS_FILE), 'utf8')) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object') return undefined
  const record = parsed as Record<string, unknown>
  const artifacts: WorkerArtifacts = {
    changedFiles: strings(record.changedFiles),
    commands: strings(record.commands),
    tests: strings(record.tests),
    skipped: strings(record.skipped),
  }
  const named = [artifacts.changedFiles, artifacts.commands, artifacts.tests, artifacts.skipped]
  return named.some(list => list?.length) ? artifacts : undefined
}