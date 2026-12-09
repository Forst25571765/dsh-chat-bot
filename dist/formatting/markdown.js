import { parser, Table } from '@lezer/markdown';
const markdown = parser.configure(Table);
export function rowCells(source, row) {
    const cells = [];
    let value = '';
    for (let part = row.firstChild; part; part = part.nextSibling) {
        if (part.name === 'TableCell') {
            value = Array.from(render(source, part)).join('').trim().replace(/\\\|/g, '|');
        }
        else if (part.name === 'TableDelimiter' && part.prevSibling) {
            cells.push(value);
            value = '';
        }
    }
    if (row.lastChild?.name === 'TableCell')
        cells.push(value);
    return cells;
}
function* renderTable(source, table) {
    const header = table.getChild('TableHeader');
    const labels = rowCells(source, header);
    let hasRows = false;
    for (let row = header.nextSibling; row; row = row.nextSibling) {
        if (row.name !== 'TableRow')
            continue;
        if (hasRows)
            yield '\n\n';
        hasRows = true;
        const cells = rowCells(source, row);
        for (let index = 0; index < Math.max(labels.length, cells.length); index++) {
            if (index)
                yield '\n';
            yield labels[index] || `第 ${index + 1} 列`;
            yield '：';
            yield cells[index] ?? '';
        }
    }
    if (!hasRows)
        yield labels.join('、');
}
// 从原文切片，代码、链接、转义符等没有显示规则的内容可以逐字复制。
export function* render(source, node) {
    if (node.name === 'Table') {
        yield* renderTable(source, node);
        return;
    }
    let from = node.from;
    let to = node.to;
    if (node.name === 'StrongEmphasis') {
        from = node.firstChild.to;
        to = node.lastChild.from;
    }
    else if (node.name.startsWith('ATXHeading')) {
        const [opening, closing] = node.getChildren('HeaderMark');
        from = opening.to;
        to = closing?.from ?? to;
        while (from < to && /[ \t]/.test(source[from]))
            from++;
        while (to > from && /[ \t\r]/.test(source[to - 1]))
            to--;
    }
    else if (node.name.startsWith('SetextHeading')) {
        to = source.lastIndexOf('\n', node.getChild('HeaderMark').from - 1);
        if (source[to - 1] === '\r')
            to--;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.from < from || child.to > to)
            continue;
        if (from < child.from)
            yield source.slice(from, child.from);
        yield* render(source, child);
        from = child.to;
    }
    if (from < to)
        yield source.slice(from, to);
}
export function parseMarkdown(source) {
    // Lezer 按 LF 分行，并要求对齐行末尾的竖线紧挨换行。等宽调整让节点仍指向原文。
    const input = source.replace(/\r(?=\n)/g, ' ').replace(/^([\t >:|\-]*)\|([\t ]+)$/gm, '$1$2|');
    return markdown.parse(input);
}
/** 按需生成标题、加粗和表格的纯文本，调用方可以在达到自己的长度限制时停止读取。 */
export function* markdownToPlainTextChunks(source) {
    yield* render(source, parseMarkdown(source).topNode);
}
export function markdownToPlainText(source) {
    return Array.from(markdownToPlainTextChunks(source)).join('');
}
