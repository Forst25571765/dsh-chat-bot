import { parentPort, workerData } from 'node:worker_threads';
import WordExtractor from 'word-extractor';
import { BotError } from '../core/errors.js';
import { textWindow } from './attachment-text.js';
const { bytes, offset } = workerData;
try {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buffer.length >= 4 && buffer.readUInt32BE(0) === 0xd0cf11e0) {
        // 旧版 Word 从文件头读取扇区大小和数量，先核对这些值能否落在文件内。
        const shift = buffer.length >= 512 ? buffer.readUInt16LE(30) : 0;
        const sectors = Math.floor(buffer.length / (2 ** shift));
        if (![9, 12].includes(shift) || buffer.readUInt16LE(32) !== 6
            || [44, 64, 72].some(field => buffer.readUInt32LE(field) > sectors))
            throw new Error('invalid compound file');
    }
    const document = await new WordExtractor().extract(buffer);
    const body = document.getBody().trim();
    if (!body)
        throw new BotError('FILE_NO_TEXT', 'Word 文档没有可读取的正文。');
    parentPort.postMessage({ text: textWindow(body, offset) });
}
catch (error) {
    const problem = error instanceof BotError ? error : new BotError('FILE_WORD', '无法读取 Word 正文，请检查文档是否损坏或受密码保护。');
    parentPort.postMessage({ code: problem.code, message: problem.message });
}
