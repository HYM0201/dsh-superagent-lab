/** Feishu outbound channel: posts threaded bot replies and constructs chat deep links. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks, SendResult } from './kind.ts'
import { feishuTriggerId } from './feishu-trigger.ts'

/** Feishu or Lark AppLink that opens a chat; used when the message's own link was not delivered with the event. */
export const feishuChatLink = (brand: 'feishu' | 'lark', chatId: string): string =>
  `https://applink.${brand === 'lark' ? 'larksuite.com' : 'feishu.cn'}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
/**
 * True when Feishu permanently rejects a reply because the target message was recalled, withdrawn, or not found.
 * Only a Feishu response carrying one of these error codes means the target message is gone; timeouts or crashes do not.
 */
const gone = (error: unknown): boolean => error instanceof CliError && error.code !== undefined && (error.code === 230011
  || /withdrawn/i.test(error.message) || (Math.floor(error.code / 100) === 2300 && /not found/i.test(error.message)))
/** What `im +messages-reply` answers with: the id of the message it created, which a later version could edit if the bot may. */
const REPLY = z.object({ message_id: z.string().optional() })
/**
 * Replies in the topic of the target message; Feishu keeps at most one reply per idempotency key (the outgoing message's
 * `message.id`).
 *
 * A second writing of the same message appends rather than edits: editing belongs to the bot's own messages and to a
 * window Feishu decides, and this deployment has no Feishu bot to check either against. So each version gets its own
 * idempotency key and says which version it is, which keeps the conversation readable and keeps a retry from posting the
 * same version twice.
 */
export async function sendFeishu(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<SendResult> {
  const messageId = message.channel.address.messageId
  if (!messageId) throw new Error('Missing Feishu reply target')
  const version = message.version ?? 1
  const text = checkedImText(version > 1 ? `(v${version}) ${message.text}` : message.text)
  const reply = ['im', '+messages-reply', '--message-id', messageId, '--markdown', text, '--reply-in-thread',
    '--idempotency-key', version > 1 ? `${message.id}#v${version}` : message.id]
  try {
    const created = await host.commands.lark<unknown>(reply)
    const parsed = REPLY.safeParse(created)
    // A version nobody can edit is still a version that went out; the reference is what makes editing possible later.
    return { status: 'sent', ...parsed.success && parsed.data.message_id ? { ref: parsed.data.message_id } : {} }
  } catch (error) {
    if (gone(error)) return { status: 'gone' }
    throw error
  }
}
/** Fallback chat link on the bot's brand; the message's own deep link on its Trigger is preferred when available. */
export const feishuLink = (address: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: feishuChatLink(links.feishu?.brand ?? 'feishu', address.chatId ?? ''), label: { zh: '飞书消息', en: 'Feishu message' },
  ...address.messageId ? { triggerId: feishuTriggerId(address.messageId) } : {},
})
