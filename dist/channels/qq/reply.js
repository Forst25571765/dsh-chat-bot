import { markdownToPlainTextChunks } from '../../formatting/markdown.js';
function limitReply(chunks, sessionId) {
    const characters = [];
    for (const chunk of chunks) {
        for (const character of chunk) {
            if (characters.length === 1800) {
                return characters.slice(0, 1600).join('') + `\n\n结果较长，完整内容请在 DSH 会话 ${sessionId} 中查看。`;
            }
            characters.push(character);
        }
    }
    return characters.join('');
}
/** QQ 的显示和本地被动回复预算集中在渠道层。 */
export function qqReplyPolicy(ttlMs = 240_000) {
    return {
        ttlMs,
        format(text, sessionId, context) {
            if (context?.kind === 'answer' && context.chatType === 'direct') {
                const answer = limitReply(markdownToPlainTextChunks(text), sessionId);
                if (answer.trim())
                    return answer;
            }
            return limitReply([text], sessionId);
        },
    };
}
