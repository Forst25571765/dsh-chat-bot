import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { BotError } from '../core/errors.js';
import { attachmentReadTool } from './dsh-files.js';
import { object } from './dsh-host-gateway.js';
import { textWindow } from './attachment-text.js';
async function wordWindow(bytes, offset, signal) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(15_000);
    const worker = new Worker(new URL('./word-worker.js', import.meta.url), {
        workerData: { bytes, offset }, resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    try {
        const [result] = await once(worker, 'message', { signal: AbortSignal.any([signal, timeout]) });
        if (typeof result.text !== 'string')
            throw new BotError(result.code, result.message);
        return result.text;
    }
    catch (error) {
        signal.throwIfAborted();
        if (error instanceof BotError)
            throw error;
        throw new BotError('FILE_WORD', 'Word 解析未能完成，请检查文件或分成较小的文档。');
    }
    finally {
        await worker.terminate();
    }
}
async function pdfPage(bytes, pageNumber, signal) {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    signal.throwIfAborted();
    const assets = fileURLToPath(new URL('../../', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))).split(sep).join('/');
    const loading = getDocument({ data: Uint8Array.from(bytes), stopAtErrors: true,
        cMapUrl: `${assets}cmaps/`, standardFontDataUrl: `${assets}standard_fonts/` });
    let disposal;
    const close = () => disposal ??= loading.destroy();
    const abort = () => { void close().catch(() => undefined); };
    signal.addEventListener('abort', abort, { once: true });
    try {
        const document = await loading.promise;
        signal.throwIfAborted();
        if (pageNumber > document.numPages)
            throw new BotError('FILE_PAGE', `该 PDF 共 ${document.numPages} 页，请指定有效页码。`);
        const page = await document.getPage(pageNumber);
        const { items } = await page.getTextContent();
        signal.throwIfAborted();
        const text = items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('').trim();
        if (!text)
            throw new BotError('FILE_NO_TEXT', `PDF 第 ${pageNumber} 页未提取到文字，扫描页需要文字识别。`);
        return { text, title: `第 ${pageNumber} / ${document.numPages} 页` };
    }
    catch (error) {
        signal.throwIfAborted();
        if (error instanceof BotError)
            throw error;
        if (error instanceof Error && error.name === 'PasswordException')
            throw new BotError('FILE_ENCRYPTED', 'PDF 需要密码，请上传已解锁的版本。');
        throw new BotError('FILE_INVALID', '无法解析该 PDF，请检查文件后重新上传。');
    }
    finally {
        signal.removeEventListener('abort', abort);
        await close().catch(() => undefined);
    }
}
function plainText(bytes, file, page) {
    const invalid = () => new BotError('FILE_INPUT_UNAVAILABLE', 'DSH 无法从此附件提取文字，请检查文件内容或格式。');
    const textFile = /\.(txt|md|markdown)$/iu.test(file.name) || file.mediaType.startsWith('text/');
    let encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    let text;
    try {
        text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    }
    catch {
        if (!textFile || encoding !== 'utf-8')
            throw invalid();
        encoding = 'gb18030';
        try {
            text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
        }
        catch {
            throw invalid();
        }
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text))
        throw invalid();
    if (page !== 1)
        throw new BotError('FILE_PAGE', '文本附件没有页码，请使用 offset 继续读取。');
    if (!text.trim())
        throw new BotError('FILE_NO_TEXT', '附件没有可读取的文字。');
    return { text, title: encoding.toUpperCase() + ' 文本' };
}
async function documentWindow(bytes, file, page, offset, signal, native) {
    const word = /\.docx?$/iu.test(file.name) || ['application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(file.mediaType);
    const ole = bytes.subarray(0, 8).equals(Buffer.from('d0cf11e0a1b11ae1', 'hex'));
    const zip = bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]));
    const pdf = bytes.subarray(0, 1024).includes('%PDF-');
    if (ole || (zip && (word || bytes.includes('word/document.xml'))) || (word && !pdf)) {
        if (page !== 1)
            throw new BotError('FILE_PAGE', 'Word 正文请用 offset 继续读取。');
        return { title: 'Word 正文', text: await wordWindow(bytes, offset, signal) };
    }
    if (pdf || file.mediaType === 'application/pdf') {
        const content = await pdfPage(bytes, page, signal);
        return { title: content.title, text: textWindow(content.text, offset) };
    }
    if (native && page === 1 && !bytes.includes(0)) {
        try {
            const text = await native.readText(file.id, signal);
            if (text.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/u.test(text)) {
                return { title: 'DSH 文本读取', text: textWindow(text, offset) };
            }
        }
        catch (error) {
            if (!(error instanceof BotError) || error.code !== 'FILE_INPUT_UNAVAILABLE')
                throw error;
        }
    }
    const content = plainText(bytes, file, page);
    return { title: content.title, text: textWindow(content.text, offset) };
}
export function registerAttachmentReader(tools, access, files, native) {
    return tools.register({
        name: attachmentReadTool,
        description: '读取当前任务清单中授权附件的文字，如源代码、Word 正文和有文字层的 PDF。PDF 可指定页码，长正文按返回的 offset 继续读。',
        parameters: { type: 'object', properties: { fileId: { type: 'string' }, page: { type: 'integer', minimum: 1 },
                offset: { type: 'integer', minimum: 0 } }, required: ['fileId'], additionalProperties: false },
        output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
        async execute(args, { agent, signal }) {
            const { fileId, page = 1, offset = 0 } = object(args);
            if (typeof fileId !== 'string' || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1
                || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
                throw new BotError('FILE_READ_ARGS', '请提供附件 ID、有效页码和读取位置。');
            }
            const { task, file } = access.attachment(agent, fileId);
            const chunks = [];
            try {
                for await (const chunk of await files.open(task.message, file, signal))
                    chunks.push(Buffer.from(chunk));
            }
            catch (error) {
                signal.throwIfAborted();
                if (error instanceof BotError)
                    throw error;
                throw new BotError('FILE_READ_FAILED', '附件读取失败，请重新上传。');
            }
            const bytes = Buffer.concat(chunks);
            const content = await documentWindow(bytes, file, page, offset, signal, native);
            signal.throwIfAborted();
            if (access.attachment(agent, fileId).task.requestId !== task.requestId) {
                throw new BotError('FILE_ACCESS_DENIED', '附件任务已变化，无法返回内容。');
            }
            return `附件 ${JSON.stringify(file.name)}（${content.title}）\n${content.text}`;
        },
    }, { when: ({ agent }) => access.isAttachmentSession(agent) });
}
