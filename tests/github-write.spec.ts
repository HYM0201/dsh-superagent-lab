import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { commentOnIssue, WRITEBACK_LIMIT } from '../src/app/github-write.ts'
import { CliError } from '../src/infra/commands.ts'

const scratch: string[] = []
afterEach(async () => { await Promise.all(scratch.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

/** A `commands` stand-in that records what the writeback asked GitHub to do, and reads the body it handed over. */
const commands = async (options: { login?: string; comments?: { id: number; body: string; user: { login: string } }[]; code?: number } = {}) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'writeback-'))
  scratch.push(stateDir)
  const calls: string[][] = []
  const bodies: string[] = []
  const host = { commands: {
    deployment: { repository: 'acme/widgets', stateDir, github: options.login === undefined ? { login: 'agent' } : { login: options.login } },
    pages: async () => options.comments ?? [],
    api: async (_schema: unknown, path: string, ...args: string[]) => {
      calls.push([path, ...args])
      const at = args.indexOf('--input')
      if (at >= 0) bodies.push((JSON.parse(await readFile(args[at + 1]!, 'utf8')) as { body: string }).body)
      if (options.code) throw new CliError('boom', options.code)
      return {}
    },
  } } as unknown as Parameters<typeof commentOnIssue>[0]
  return { host, calls, bodies }
}

describe('writing back to GitHub', () => {
  it('comments once on the Issue with a marker, so a retry is recognisable', async () => {
    const { host, calls, bodies } = await commands()
    expect(await commentOnIssue(host, { number: 12, text: 'Fixed in #13' })).toBe('sent')
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe('issues/12/comments')
    expect(calls[0]).toContain('--method')
    expect(calls[0]).toContain('--input')
    expect(bodies[0]).toMatch(/^Fixed in #13\n\n<!-- dsh-superagent:[0-9a-f]{32} -->$/)
  })

  it('hands the body over as a file, because a command line stops at the first newline', async () => {
    const { host, calls, bodies } = await commands()
    await commentOnIssue(host, { number: 12, text: 'line one\nline two' })
    expect(calls[0]!.some(arg => arg.includes('\n'))).toBe(false)
    expect(bodies[0]).toContain('line one\nline two')
  })

  it('reports a repeat instead of posting the same comment twice', async () => {
    const first = await commands()
    expect(await commentOnIssue(first.host, { number: 12, text: 'Fixed in #13' })).toBe('sent')
    const marker = /<!-- dsh-superagent:([0-9a-f]{32}) -->/.exec(first.bodies[0]!)![1]!
    const again = await commands({ comments: [{ id: 1, body: `Fixed in #13\n\n<!-- dsh-superagent:${marker} -->`, user: { login: 'agent' } }] })
    expect(await commentOnIssue(again.host, { number: 12, text: 'Fixed in #13' })).toBe('repeated')
    expect(again.calls).toHaveLength(0)
  })

  it('posts again when the comment carrying the marker is somebody else’s', async () => {
    const { host, calls } = await commands({ comments: [{ id: 1, body: '<!-- dsh-superagent:abc -->', user: { login: 'someone' } }] })
    expect(await commentOnIssue(host, { number: 12, text: 'Fixed in #13' })).toBe('sent')
    expect(calls).toHaveLength(1)
  })

  it('refuses a number that is not an Issue and empty text', async () => {
    const { host, calls } = await commands()
    await expect(commentOnIssue(host, { number: 0, text: 'x' })).rejects.toThrow(/positive integer/)
    await expect(commentOnIssue(host, { number: 1, text: '   ' })).rejects.toThrow(/needs text/)
    expect(calls).toHaveLength(0)
  })

  it('refuses text past the limit, where a comment has become a document', async () => {
    const { host } = await commands()
    await expect(commentOnIssue(host, { number: 1, text: 'x'.repeat(WRITEBACK_LIMIT + 1) })).rejects.toThrow(String(WRITEBACK_LIMIT))
  })

  it('says the page is gone or locked rather than retrying forever', async () => {
    const { host } = await commands({ code: 410 })
    await expect(commentOnIssue(host, { number: 12, text: 'Fixed' })).rejects.toThrow(/gone or locked/)
  })
})