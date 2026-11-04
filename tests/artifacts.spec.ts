/** The structure a worker leaves as `report.json`, read so a Ticket's end can be checked rather than believed. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ARTIFACTS_FILE, readArtifacts } from '../src/app/artifacts.ts'

let dirs: string[] = []
const directory = (content?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-'))
  dirs.push(dir)
  if (content !== undefined) writeFileSync(join(dir, ARTIFACTS_FILE), content)
  return dir
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

describe('readArtifacts', () => {
  it('reads the lists a worker wrote, dropping entries that are not text', () => {
    const dir = directory(JSON.stringify({ changedFiles: ['out.md', 7, ''], commands: ['npm test'], tests: [], skipped: ['deploy'] }))
    expect(readArtifacts(dir)).toEqual({ changedFiles: ['out.md'], commands: ['npm test'], tests: [], skipped: ['deploy'] })
  })
  it('treats an absent, unreadable or empty report as none, so a Ticket still ends', () => {
    expect(readArtifacts(undefined)).toBeUndefined()
    expect(readArtifacts(directory())).toBeUndefined()
    expect(readArtifacts(directory('{ not json'))).toBeUndefined()
    expect(readArtifacts(directory('[1, 2]'))).toBeUndefined()
    expect(readArtifacts(directory(JSON.stringify({ changedFiles: [], skipped: [] })))).toBeUndefined()
  })
})