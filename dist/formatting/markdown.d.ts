/** 按需生成标题、加粗和表格的纯文本，调用方可以在达到自己的长度限制时停止读取。 */
export declare function markdownToPlainTextChunks(source: string): Generator<string>;
export declare function markdownToPlainText(source: string): string;
