import { randomBytes } from 'node:crypto'
import type { AnswerReader, ReplyPolicy } from '../../core/contracts.js'
import { readLongAnswer } from '../../formatting/answer-reader.js'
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

const privateReader: AnswerReader = {
  expand: '展开',
  expandHint: '请在原工作区引用带编号的摘要回复「展开」，或发送「展开 摘要编号」。',
  expandCode(message) {
    const input = message.text.trim()
    if (input !== this.expand) return /^展开\s+([0-9A-F]{10})$/iu.exec(input)?.[1].toUpperCase()
    // 引用可能只有标题，也可能包含 /result 的任务标题或文件取回提示。
    const matches = message.quotedText?.matchAll(/【(?:摘要|节选) ([0-9A-F]{10})】/gu)
    if (!matches) return
    const codes = new Set(Array.from(matches, match => match[1]))
    if (codes.size === 1) return [...codes][0]
  },
  read(source, question, sessionId) {
    const answer = readLongAnswer(source, { summarySize: 150, detailSize: 360, question })
    if (answer.kind === 'original' || answer.kind === 'text') return { text: limitReply([answer.text], sessionId) }
    const label = answer.kind === 'summary' ? '摘要' : '节选'
    if (!answer.detail) return { text: label + '\n' + answer.text + '\n\n全文可在 DSH 原会话查看。' }
    const detailCode = randomBytes(5).toString('hex').toUpperCase()
    return {
      text: `【${label} ${detailCode}】\n${answer.text}\n\n引用本条回复「展开」，或发送「展开 ${detailCode}」。`,
      detail: '详细摘要\n' + answer.detail,
      detailCode,
    }
  },
}

/** 私聊启用两层摘要。单独格式化的回答和命令仍保留原来的单条长度限制。 */
export function weixinReplyPolicy(ttlMs?: number): ReplyPolicy {
  return {
    ttlMs,
    reader: chatType => chatType === 'direct' ? privateReader : undefined,
    format(text, sessionId, context) {
      if (context?.kind === 'answer' && context.chatType === 'direct') {
        const answer = limitReply(markdownToPlainTextChunks(text), sessionId)
        if (answer.trim()) return answer
      }
      return limitReply([text], sessionId)
    },
  }
}
