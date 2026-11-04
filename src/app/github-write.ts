/**
 * Writing back to GitHub under the agent's account: one comment on an Issue or a pull request, at most once.
 *
 * The Sources read GitHub; this is the other direction, for a person or a Ticket that has something to say on the page
 * rather than in a conversation. Three rules:
 *
 * - The comment carries a marker naming the writeback, so a retry after a timeout finds its own comment and reports
 *   `repeated` instead of posting twice. The reply path in `github-channel.ts` made the same choice for the same reason.
 * - The body reaches the CLI as a file, not as an argument. On Windows the CLI runs through `cmd /s /c`, which ends the
 *   command line at the first newline: a body passed as `-f body=…` arrives with everything after its first blank line
 *   cut off, marker included. `--input` carries the same JSON through the file system instead.
 * - It posts as the account the deployment configured, and only when the body is short enough to be a comment rather
 *   than a document. Long text belongs in the repository, where it can be reviewed and diffed.
 */
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { key } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from '../sources/host.ts'

const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: z.looseObject({ login: z.string() }).nullish(),
})

/** The most one comment carries; past this it is a document, not a note, and belongs in a file. */
export const WRITEBACK_LIMIT = 20_000

/** What to write and where: an Issue or pull request number, and the text. */
export interface Writeback { readonly number: number; readonly text: string }

/** True for an Issue or pull request deleted inside the repository's history (410) or locked (403). */
const gone = (error: unknown): boolean => error instanceof CliError
  && (error.code === 410 || (error.code === 403 && /locked/i.test(error.message)))

/**
 * Comments `text` on Issue or pull request `number` as the deployment's GitHub account.
 * @returns `sent` when this call posted it, `repeated` when an earlier call already had.
 */
export async function commentOnIssue(host: Pick<SourceContext, 'commands'>, writeback: Writeback): Promise<'sent' | 'repeated'> {
  const { commands } = host
  const number = writeback.number
  const text = writeback.text.trim()
  if (!Number.isInteger(number) || number <= 0) throw new Error('A GitHub number is a positive integer')
  if (!text) throw new Error('A comment needs text')
  if (text.length > WRITEBACK_LIMIT) throw new Error(`A comment carries at most ${WRITEBACK_LIMIT} characters`)
  const login = commands.deployment.github?.login
  const marker = key('github-writeback', String(number), text)
  const path = `issues/${number}/comments`
  const body = `${text}\n\n<!-- dsh-superagent:${marker} -->`
  // The state directory is the one place the deployment is known to own; the name is the marker, so a retry overwrites
  // its own file rather than filling the directory.
  const file = join(commands.deployment.stateDir, `writeback-${marker}.json`)
  try {
    const mine = (comment: z.infer<typeof CommentSchema>) =>
      sameName(comment.user?.login ?? '', login ?? '') && (comment.body ?? '').includes(marker)
    if ((await commands.pages(CommentSchema, path)).some(mine)) return 'repeated'
    await writeFile(file, JSON.stringify({ body }), 'utf8')
    await commands.api(z.unknown(), path, '--method', 'POST', '--input', file)
    return 'sent'
  } catch (error) {
    if (gone(error)) throw new Error(`GitHub #${number} is gone or locked`)
    throw error
  } finally {
    await rm(file, { force: true }).catch(() => {})
  }
}