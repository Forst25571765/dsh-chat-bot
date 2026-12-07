import { BotError } from '../core/errors.js';
export function textWindow(text, offset) {
    let position = 0;
    let excerpt = '';
    for (const character of text) {
        if (position >= offset + 4000)
            return `${excerpt}\n\n本次已达到返回长度上限，可继续读取 offset=${position}。`;
        if (position >= offset)
            excerpt += character;
        position++;
    }
    if (position <= offset && offset > 0)
        throw new BotError('FILE_OFFSET', '读取位置已超过正文。');
    return excerpt;
}
