export const echo = (message, _signal, context) => context?.incomingFiles?.length
    ? '收到附件。请在 DSH 插件模式下阅读文档，或在机器人私聊中发送图片提问。' : `收到：${message.text}`;
