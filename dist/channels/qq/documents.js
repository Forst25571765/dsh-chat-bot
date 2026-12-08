import { BotError } from '../../core/errors.js';
const mediaTypes = new Map([
    ['doc', 'application/msword'], ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['txt', 'text/plain'], ['md', 'text/markdown'], ['markdown', 'text/markdown'], ['pdf', 'application/pdf'],
    ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'],
]);
const cdnDomains = ['qq.com', 'qq.com.cn', 'qpic.cn', 'gtimg.cn', 'gtimg.com'];
function downloadUrl(value, base) {
    let url;
    try {
        const input = value.trim();
        if (!input)
            throw new Error();
        if (base)
            url = new URL(input, base);
        else if (input.startsWith('//'))
            url = new URL('https:' + input);
        else
            url = new URL(/^[a-z][a-z\d+.-]*:/iu.test(input) ? input : 'https://' + input);
        if (url.protocol === 'http:')
            url.protocol = 'https:';
        if (url.protocol !== 'https:' || url.username || url.password || url.port
            || !cdnDomains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain)))
            throw new Error();
    }
    catch {
        throw new BotError('QQ_FILE_URL', 'QQ 附件下载地址无效，请重新发送原始文件。');
    }
    return url;
}
async function* download(value, signal) {
    let url = downloadUrl(value);
    try {
        for (let redirects = 0; redirects <= 3; redirects++) {
            const response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer' });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                await response.body?.cancel();
                url = downloadUrl(response.headers.get('location') ?? '', url);
                continue;
            }
            if (!response.ok || !response.body) {
                await response.body?.cancel();
                break;
            }
            yield* response.body;
            return;
        }
    }
    catch (error) {
        signal.throwIfAborted();
        if (error instanceof BotError)
            throw error;
    }
    throw new BotError('QQ_FILE_DOWNLOAD', 'QQ 附件下载失败或链接已过期，请重新发送原始文件。');
}
function messageAttachments(event) {
    if (Array.isArray(event.attachments) && event.attachments.length)
        return event.attachments;
    // QQ 的回复消息将被引用的原件放在 msg_elements 中。只读取本次明确引用的那一条。
    if (event.msgType !== 103 && !event.refMsgIdx)
        return [];
    const elements = Array.isArray(event.msgElements) ? event.msgElements : [];
    const quoted = event.refMsgIdx ? elements.find(element => element?.msg_idx === event.refMsgIdx) : elements[0];
    const reference = quoted ?? (!elements[0]?.msg_idx ? elements[0] : undefined);
    return Array.isArray(reference?.attachments) ? reference.attachments : [];
}
export function qqDocuments(event) {
    const attachments = messageAttachments(event);
    return attachments.map((item, index) => {
        const filename = typeof item?.filename === 'string' ? item.filename.trim() : '';
        const declared = typeof item?.content_type === 'string' ? item.content_type.split(';')[0]?.trim().toLowerCase() : undefined;
        const matched = [...mediaTypes].find(([, type]) => type === (declared === 'text/x-markdown' ? 'text/markdown' : declared));
        const extension = /\.([^.]+)$/u.exec(filename)?.[1]?.toLowerCase();
        const declaredType = matched?.[1];
        const mediaType = declaredType?.startsWith('image/') ? declaredType : mediaTypes.get(extension ?? '') ?? declaredType;
        return {
            // QQ 可能为重投的事件更换下载链接，序号和该事件的消息 ID 一起标识同一个附件。
            sourceId: 'part-' + (index + 1), name: filename || '附件-' + (index + 1) + '.' + (matched?.[0] ?? 'bin'),
            mediaType: mediaType ?? 'application/octet-stream', sizeBytes: item?.size,
            async *open(signal) {
                if (event.kind !== 'c2c' && (mediaType?.startsWith('image/') || declared?.startsWith('image/'))) {
                    throw new BotError('QQ_IMAGE_SCOPE', '请在机器人私聊中发送或引用图片。');
                }
                if (!mediaType)
                    throw new BotError('QQ_FILE_TYPE', '支持 Word、TXT、Markdown 和文字 PDF，私聊还支持 PNG、JPEG 和 WebP 图片。');
                yield* download(item.url, signal);
            },
        };
    });
}
