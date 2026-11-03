/**
 * The routing report: reading a worker Session's request header, and answering "did this Ticket run where its kind says".
 *
 * It had no test, which is the same omission the archive sweep had. The pieces that can be wrong are small — the frame
 * walk, the workspace lookup, the option parse — and each of them decides whether a report says AGREES or is silently
 * empty, so they are asserted rather than trusted.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { options, readSessionLog, sessionFile, workerModel } from '../scripts/verify-routing.mjs'
import { removeTree } from './fixtures/remove.ts'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'verify-routing-')) })
afterEach(() => { removeTree(root) })

/**
 * Write a Session log the way the deployment does: zstd frames, one frame holding a few JSON lines.
 * The report reads frames by searching for the magic bytes, so the fixture has to carry a real frame rather than plain
 * JSON — otherwise the test would pass against a reader that never decompressed anything.
 */
function writeSession(directory: string, events: object[]): string {
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'session.v4.jsonl.zstd')
  const text = events.map(event => JSON.stringify(event)).join('\n') + '\n'
  // zstd is available through node:zlib as a stream; the compressed frame is produced by compressing the whole text.
  const { zstdCompressSync } = require('node:zlib') as typeof import('node:zlib')
  writeFileSync(file, zstdCompressSync(Buffer.from(text, 'utf8')))
  return file
}

it('finds the first request header of a worker Session and reports what it ran under', () => {
  const directory = join(root, '--H-dsh-workspace--', 'worker-abc')
  writeSession(directory, [
    { type: 'user/message', data: { content: [] } },
    { type: 'request/header', data: { header: { config: { provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash',
      reasoningEffort: 'high' } } } },
    { type: 'request/header', data: { header: { config: { provider: 'other', model: 'later' } } } },
  ])
  const model = workerModel(root, 'worker-abc')
  expect(model).toMatchObject({ provider: 'qwen-token-plan-cn', model: 'deepseek-v4.1-flash', effort: 'high' })
})

it('says a Session is missing rather than reporting an empty model', () => {
  // An empty report would read as "ran nowhere", which is a different answer from "no Session was found".
  expect(workerModel(root, 'worker-nope')).toMatchObject({ missing: 'worker Session not found' })
  expect(sessionFile(root, 'worker-nope')).toBeUndefined()
})

it('reports a Session that holds no request header as such', () => {
  const directory = join(root, '--H-dsh-workspace--', 'worker-empty')
  writeSession(directory, [{ type: 'user/message', data: { content: [] } }])
  expect(workerModel(root, 'worker-empty')).toMatchObject({ missing: 'no request/header recorded' })
})

it('reads across more than one zstd frame, because these logs concatenate them', () => {
  // The real logs are appended in frames; a reader that stopped after the first would silently miss the header.
  const file = join(root, 'multi.zstd')
  const { zstdCompressSync } = require('node:zlib') as typeof import('node:zlib')
  const first = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'user/message', data: { content: [] } }) + '\n'))
  const second = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'request/header',
    data: { header: { config: { provider: 'trae', model: 'glm-5.3-flash' } } } }) + '\n'))
  writeFileSync(file, Buffer.concat([first, second]))
  const text = readSessionLog(file)
  expect(text).toContain('request/header')
  expect(text).toContain('glm-5.3-flash')
})

it('parses the options the report accepts, and refuses one it does not', () => {
  expect(options([])).toMatchObject({ limit: 5, state: 'E:\\dsh\\state\\superagent' })
  expect(options(['--limit', '2', '--state', 'D:\\x'])).toMatchObject({ limit: 2, state: 'D:\\x' })
  expect(() => options(['--nope'])).toThrow('unknown option')
})

it('leaves the log it only read alone', () => {
  const directory = join(root, '--H-dsh-workspace--', 'worker-probe')
  const file = writeSession(directory, [{ type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } }])
  const before = readFileSync(file)
  workerModel(root, 'worker-probe')
  expect(readFileSync(file).equals(before)).toBe(true)
})
