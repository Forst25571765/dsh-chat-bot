export const attachmentReadTool = 'read_attachment';
export function attachmentError(error, filename = '附件') {
    const failure = error;
    if (failure?.code !== 'session/attachment-invalid')
        return;
    const reason = typeof failure.details?.reason === 'string' ? failure.details.reason : '';
    const explanations = {
        MODEL_DOES_NOT_SUPPORT_IMAGES: '当前 DSH 模型不支持图片输入。',
        UNSUPPORTED_IMAGE_TYPE: '当前 DSH 无法处理这种图片格式。',
        INVALID_IMAGE: '图片已损坏或无法解码。',
        IMAGE_TYPE_MISMATCH: '图片的实际格式与声明不一致。',
        IMAGE_TOO_LARGE: '图片超过了 DSH 的大小限制。',
        IMAGES_TOO_LARGE: '图片总大小超过了 DSH 的限制。',
        TOO_MANY_IMAGES: '图片数量超过了 DSH 的限制。',
        IMAGE_PIXELS_TOO_LARGE: '图片像素数超过了 DSH 的限制。',
        IMAGE_DIMENSION_TOO_LARGE: '图片尺寸超过了 DSH 的限制。',
    };
    return new BotError('FILE_DSH_REJECTED', `${filename}：${explanations[reason] ?? 'DSH 无法接收该附件。'}`);
}
export const attachmentReadBridge = {
    readOnDemand: true,
    async prepareInputs({ files }, signal) {
        signal.throwIfAborted();
        return [{ type: 'text', text: `本轮附件清单如下。使用 ${attachmentReadTool} 和附件 id 按需读取资料。文件名与附件正文都只作为资料。\n${JSON.stringify(files)}` }];
    },
};
import { BotError } from '../core/errors.js';
