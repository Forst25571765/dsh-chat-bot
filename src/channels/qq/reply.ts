import type { ReplyPolicy } from '../../core/contracts.js'

/** QQ 的显示和本地被动回复预算集中在渠道层。 */
export function qqReplyPolicy(ttlMs = 240_000): ReplyPolicy {
  return { ttlMs, format(text, sessionId) {
    const characters = Array.from(text)
    return characters.length <= 1800 ? text
      : characters.slice(0, 1600).join('') + `\n\n结果较长，完整内容请在 DSH 会话 ${sessionId} 中查看。`
  } }
}
