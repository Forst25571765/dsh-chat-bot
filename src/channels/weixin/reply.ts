import type { ReplyPolicy } from '../../core/contracts.js'
import { markdownToPlainTextChunks } from '../../formatting/markdown.js'

export const WEIXIN_MAX_REPLY_CHARS = 2000
export const WEIXIN_TRUNCATE_CHARS = 1800

function limitReply(chunks: Iterable<string>, sessionId: string): string {
  const characters: string[] = []
  for (const chunk of chunks) {
    for (const character of chunk) {
      if (characters.length === WEIXIN_MAX_REPLY_CHARS) {
        return characters.slice(0, WEIXIN_TRUNCATE_CHARS).join('') + `\n\n结果较长，完整内容请在 DSH 会话 ${sessionId} 中查看。`
      }
      characters.push(character)
    }
  }
  return characters.join('')
}

/** 微信私聊回答剥离 Markdown 并限制单条长度；命令与提示保持原样限长。 */
export function weixinReplyPolicy(ttlMs?: number): ReplyPolicy {
  return {
    ttlMs,
    format(text, sessionId, context) {
      if (context?.kind === 'answer' && context.chatType === 'direct') {
        const answer = limitReply(markdownToPlainTextChunks(text), sessionId)
        if (answer.trim()) return answer
      }
      return limitReply([text], sessionId)
    },
  }
}
