import { describe, expect, it } from 'vitest'
import { commentOnIssue, WRITEBACK_LIMIT } from '../src/app/github-write.ts'
import { CliError } from '../src/infra/commands.ts'

/** A `commands` stand-in that records what the writeback asked GitHub to do. */
const commands = (options: { login?: string; comments?: { id: number; body: string; user: { login: string } }[]; code?: number } = {}) => {
  const calls: string[][] = []
  const host = { commands: {
    deployment: { repository: 'acme/widgets', github: options.login === undefined ? { login: 'agent' } : { login: options.login } },
    pages: async () => options.comments ?? [],
    api: async (_schema: unknown, path: string, ...args: string[]) => {
      calls.push([path, ...args])
      if (options.code) throw new CliError('boom', options.code)
      return {}
    },
  } } as unknown as Parameters<typeof commentOnIssue>[0]
  return { host, calls }
}

describe('writing back to GitHub', () => {
  it('comments once on the Issue with a marker, so a retry is recognisable', async () => {
    const { host, calls } = commands()
    expect(await commentOnIssue(host, { number: 12, text: 'Fixed in #13' })).toBe('sent')
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe('issues/12/comments')
    expect(calls[0]).toContain('--method')
    expect(calls[0]!.at(-1)).toMatch(/^body=Fixed in #13\n\n<!-- dsh-superagent:[0-9a-f]{32} -->$/)
  })

  it('reports a repeat instead of posting the same comment twice', async () => {
    const { host, calls } = commands()
    const first = await commentOnIssue(host, { number: 12, text: 'Fixed in #13' })
    const body = calls[0]!.at(-1)!
    const marker = /<!-- dsh-superagent:([0-9a-f]{32}) -->/.exec(body)![1]!
    const again = commands({ comments: [{ id: 1, body: `Fixed in #13\n\n<!-- dsh-superagent:${marker} -->`, user: { login: 'agent' } }] })
    expect(first).toBe('sent')
    expect(await commentOnIssue(again.host, { number: 12, text: 'Fixed in #13' })).toBe('repeated')
    expect(again.calls).toHaveLength(0)
  })

  it('posts again when the comment carrying the marker is somebody else’s', async () => {
    const { host, calls } = commands({ comments: [{ id: 1, body: '<!-- dsh-superagent:abc -->', user: { login: 'someone' } }] })
    expect(await commentOnIssue(host, { number: 12, text: 'Fixed in #13' })).toBe('sent')
    expect(calls).toHaveLength(1)
  })

  it('refuses a number that is not an Issue and empty text', async () => {
    const { host, calls } = commands()
    await expect(commentOnIssue(host, { number: 0, text: 'x' })).rejects.toThrow(/positive integer/)
    await expect(commentOnIssue(host, { number: 1, text: '   ' })).rejects.toThrow(/needs text/)
    expect(calls).toHaveLength(0)
  })

  it('refuses text past the limit, where a comment has become a document', async () => {
    const { host } = commands()
    await expect(commentOnIssue(host, { number: 1, text: 'x'.repeat(WRITEBACK_LIMIT + 1) })).rejects.toThrow(String(WRITEBACK_LIMIT))
  })

  it('says the page is gone or locked rather than retrying forever', async () => {
    const { host } = commands({ code: 410 })
    await expect(commentOnIssue(host, { number: 12, text: 'Fixed' })).rejects.toThrow(/gone or locked/)
  })
})