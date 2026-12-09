import { readLongAnswer } from '../../formatting/answer-reader.js';
import { markdownToPlainTextChunks } from '../../formatting/markdown.js';
const privateReader = {
    expand: '展开',
    read(source, question, sessionId) {
        const answer = readLongAnswer(source, { summarySize: 150, detailSize: 360, question });
        if (answer.kind === 'original' && (source.length > 2000 || [...source].length > 1000)) {
            return { text: `原文较长，可在 DSH 会话 ${sessionId} 查看和复制完整内容。` };
        }
        if (answer.kind === 'text' || answer.kind === 'original')
            return { text: answer.text };
        const label = answer.kind === 'summary' ? '摘要' : '节选';
        const text = label + '\n' + answer.text;
        if (!answer.detail)
            return { text: text + '\n\n全文可在 DSH 原会话查看。' };
        return { text: text + '\n\n回复本条「展开」看详细摘要。', detail: '详细摘要\n' + answer.detail };
    },
};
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
        reader: chatType => chatType === 'direct' ? privateReader : undefined,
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
