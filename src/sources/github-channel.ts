/** GitHub outbound channel: posts issue/PR comments and review thread replies under the agent account. */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks, SendResult } from './kind.ts'
import { githubAddress, githubPage } from './github-trigger.ts'

const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), in_reply_to_id: z.number().nullish(), user: z.looseObject({ login: z.string() }).nullish(),
})
/** True when an issue is permanently deleted (410) or locked (403); 404 is retried because it can indicate temporary permission loss on a private repo. */
const gone = (error: unknown): boolean => error instanceof CliError
  && (error.code === 410 || (error.code === 403 && /locked/i.test(error.message)))
const missing = (error: unknown): boolean => error instanceof CliError && (error.code === 404 || error.code === 410)

/**
 * Posts a comment or review-thread reply with an embedded HTML marker so retries do not create duplicate comments, and
 * edits that same comment in place when this is a later writing of a message whose reference is already known.
 *
 * The body goes through a file rather than `-f body=`: this host runs the CLIs through `cmd /s /c`, which cuts a command
 * line at its first newline, and the marker sits behind one. Passed inline, the marker never reached GitHub, the duplicate
 * scan therefore never found the comment it had already posted, and the same comment was posted twice.
 */
export async function sendGithub(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<SendResult> {
  const { commands } = host
  const { repository, github } = commands.deployment
  const number = Number(message.channel.address.number)
  if (!number) throw new Error('Missing GitHub reply target')
  const version = message.version ?? 1
  try {
    // Retained trigger URLs also route replies queued before thread-aware delivery.
    const address = githubAddress(message.channel.address.url ?? '', repository)
    let rootId: number | undefined
    if (address?.pr && address.discussion && address.number === number) {
      // Fall back to a top-level PR comment if the target inline review comment was deleted.
      const source = await commands.api(CommentSchema, `pulls/comments/${address.discussion}`)
        .catch((error: unknown) => { if (missing(error)) return undefined; throw error })
      rootId = source ? source.in_reply_to_id ?? source.id : undefined
    }
    const path = rootId === undefined ? `issues/${number}/comments` : `pulls/${number}/comments`
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const mine = (comment: z.infer<typeof CommentSchema>) => sameName(comment.user?.login ?? '', github?.login ?? '')
      && (rootId === undefined || comment.in_reply_to_id === rootId) && (comment.body ?? '').includes(marker)
    // The state directory is the one place the deployment is known to own; the name carries the marker and the version, so
    // a retry overwrites its own file rather than filling the directory. Made first, so a directory that was removed under
    // a running host fails on the write it names rather than on a missing parent.
    const file = join(commands.deployment.stateDir, `comment-${message.id}-v${version}.json`)
    const body = `${message.text}\n\n${marker}`
    const send = async (target: string, method: 'POST' | 'PATCH'): Promise<z.infer<typeof CommentSchema>> => {
      await mkdir(commands.deployment.stateDir, { recursive: true })
      await writeFile(file, JSON.stringify({ body }), 'utf8')
      try { return await commands.api(CommentSchema, target, '--method', method, '--input', file) }
      finally { await rm(file, { force: true }).catch(() => {}) }
    }
    if (version > 1 && message.ref) {
      // An edit keeps the comment's place in the conversation, which is what a later version of a card is for: the
      // review-thread reply and the issue comment live on different endpoints, so the target depends on where it went.
      const edit = rootId === undefined ? `issues/comments/${message.ref}` : `pulls/comments/${message.ref}`
      await send(edit, 'PATCH')
      return { status: 'sent', ref: message.ref }
    }
    // What the duplicate scan finds is also the reference: a retry that finds what an earlier attempt posted learns the
    // id it could not record then, without posting anything again.
    const already = (await commands.pages(CommentSchema, path)).find(mine)
    if (already) return { status: 'sent', ref: String(already.id) }
    const target = rootId === undefined ? path : `${path}/${rootId}/replies`
    const created = await send(target, 'POST')
    return { status: 'sent', ref: String(created.id) }
  } catch (error) {
    if (gone(error)) return { status: 'gone' }
    throw error
  }
}
export function githubLink(address: Record<string, string>, links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const review = !!links.repository && !!githubAddress(address.url ?? '', links.repository)?.discussion
  return { url: address.url ?? (links.repository ? githubPage(links.repository, Number(number)) : ''),
    label: review ? { zh: `GitHub #${number} 的 review 讨论`, en: `Review discussion on GitHub #${number}` }
      : { zh: `GitHub #${number}`, en: `GitHub #${number}` } }
}
