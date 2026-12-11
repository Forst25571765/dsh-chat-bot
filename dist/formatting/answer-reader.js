import { parseMarkdown, render, rowCells } from './markdown.js';
const literalRequest = /逐字|原样|(?:完整|全部)(?:的)?(?:代码|配置|脚本|命令|原文|日志)|(?:贴出|输出|给我|显示)(?:完整)?(?:原文|全文)|verbatim|(?:full|exact) (?:code|config|text|diff)/iu;
const codeStart = /^(?:#!|[\[{]\s*(?:\n|")|(?:import|export|const|let|var|function|class|def|fn|#include)\s+\S|(?:console\.(?:log|warn|error)|print|printf)\s*\(|(?:echo|npm|pnpm|pip|git)\s+\S)/u;
const diffBody = /^(?:diff --git |@@ -\d|--- (?:a\/|\/dev\/null)|- [^\n]*\n\+ )/mu;
const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
function roleOf(label) {
    const title = label.replace(/^[\s\p{P}\p{S}\d一二三四五六七八九十]+/u, '');
    if (/^(?:(?:核心|主要|最终|总体)?(?:结论|总结|要点|发现|根因|诊断|结果)|(?:summary|conclusions?|findings?|root cause|tl;?dr)\b)/iu.test(title))
        return 'finding';
    if (/^(?:依据|证据|原因|验证|关键细节|日志|测量|实测|(?:evidence|reason|observations?|measurements?)\b)/iu.test(title))
        return 'evidence';
    if (/^(?:限制|局限|前提|风险|注意|例外|仅限|只测|(?:limitations?|risks?|caveats?)\b)/iu.test(title))
        return 'limit';
    if (/^(?:建议|下一步|修复|处理方法|(?:recommendations?|next steps?|fix)\b)/iu.test(title))
        return 'action';
}
function literalBlocks(source, tree, detailSize) {
    const diff = diffBody.exec(source);
    let bareDiff = Boolean(diff);
    let codeLength = 0;
    tree.iterate({ enter(node) {
            if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
                codeLength += node.to - node.from;
                if (diff && node.from <= diff.index && diff.index < node.to)
                    bareDiff = false;
                return false;
            }
            if (node.name === 'Paragraph' || node.name === 'Table' || node.name.includes('Heading'))
                return false;
        } });
    return bareDiff || (source.length > detailSize && codeLength > source.length / 2);
}
function prefix(chunks, budget) {
    const chars = [];
    for (const chunk of chunks)
        for (const char of chunk) {
            if (chars.length === budget)
                return { text: chars.join(''), complete: false };
            chars.push(char);
        }
    return { text: chars.join(''), complete: true };
}
function inlineCodeRanges(text) {
    const ranges = [];
    if (!text.includes('`'))
        return ranges;
    parseMarkdown(text).iterate({ enter(node) {
            if (node.name === 'InlineCode')
                ranges.push({ from: node.from, to: node.to });
        } });
    return ranges;
}
function* completeSentences(text) {
    let masked = '';
    let offset = 0;
    for (const { from, to } of inlineCodeRanges(text)) {
        masked += text.slice(offset, from) + 'x'.repeat(to - from);
        offset = to;
    }
    masked += text.slice(offset);
    for (const { index, segment } of sentences.segment(masked))
        yield text.slice(index, index + segment.length);
}
function excerptPrefix(text, budget) {
    const clipped = prefix([text], budget).text;
    const cut = inlineCodeRanges(text).find(({ from, to }) => from < clipped.length && to > clipped.length);
    return cut ? clipped.slice(0, cut.from).trimEnd() : clipped;
}
function tableEvidence(label, cell, budget) {
    if (!/依据|证据|说明|备注|来源|evidence|notes?|source/iu.test(label) || cell.length <= budget)
        return cell;
    // 保留原表的出处，给其他行的结果留出空间。长说明只取完整句。
    const citation = /\[[^\]\n]+\]\(([^()\s]+)\)/u.exec(cell)?.[1];
    if (citation && [...citation].length <= budget)
        return citation;
    for (const segment of completeSentences(cell)) {
        if ([...segment].length <= budget)
            return segment.trim();
    }
    return '';
}
function collectFacts(source, tree, options) {
    const budget = options.detailSize;
    const facts = { finding: [], evidence: [], limit: [], action: [], table: [], intro: [], requested: [], context: [] };
    const headings = [];
    function add(role, text) {
        const shelf = facts[role];
        if (shelf.length < 12 && text.length <= budget * 2 && [...text].length <= budget && !shelf.includes(text))
            shelf.push(text);
    }
    function readTable(table) {
        const header = table.getChild('TableHeader');
        const labels = rowCells(source, header);
        let count = 0;
        for (let row = header.nextSibling; row; row = row.nextSibling) {
            if (row.name !== 'TableRow')
                continue;
            count++;
            if (facts.evidence.length < 12) {
                const cells = rowCells(source, row);
                const fields = cells.map((cell, i) => {
                    const label = labels[i] || `第 ${i + 1} 列`;
                    const value = tableEvidence(label, cell, Math.ceil(budget / 4));
                    return value ? label + '：' + value : '';
                }).filter(Boolean);
                if (fields.length)
                    add('evidence', fields.join('，'));
            }
        }
        if (count)
            add('table', `表格共 ${count} 行，列为${labels.join('、')}。`);
    }
    tree.iterate({ enter(node) {
            if (node.name === 'Table') {
                readTable(node.node);
                return false;
            }
            if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'Blockquote')
                return false;
            if (node.name.includes('Heading')) {
                const depth = Number(node.name.at(-1));
                const title = Array.from(render(source, node.node)).join('').trim();
                headings.length = Math.min(headings.length, depth - 1);
                headings[depth - 1] = { title, role: roleOf(title) ?? headings.at(-1)?.role ?? 'context' };
                return false;
            }
            if (node.name !== 'Paragraph')
                return;
            let section = headings.at(-1);
            const opening = node.node.parent?.name === 'Document' && node.from === tree.topNode.firstChild?.from;
            const paragraph = Array.from(render(source, node.node)).join('');
            for (const line of paragraph.split(/\r?\n/u)) {
                if (/[:：]\s*$/u.test(line) && roleOf(line)) {
                    section = { title: line.trim().slice(0, -1), role: roleOf(line) };
                    continue;
                }
                for (const segment of completeSentences(line)) {
                    const sentence = segment.trim();
                    if (!/[\p{L}\p{N}]/u.test(sentence) || /(?:如下|如下所示|如下所述)[:：]$/u.test(sentence))
                        continue;
                    const explicit = roleOf(sentence);
                    const label = !explicit && section?.title && section.title.length <= 36 ? section.title + '：' : '';
                    const topic = /^([^:：\n]{2,24})[:：]/u.exec(sentence)?.[1];
                    const requested = topic && options.question?.includes(topic);
                    const fallback = opening && !facts.intro.length ? 'intro' : 'context';
                    add(explicit ?? (requested ? 'requested' : section?.role ?? fallback), label + sentence);
                }
            }
            return false;
        } });
    return facts;
}
function summarize(facts, fallback, options) {
    const { finding, evidence, limit, action, table, intro, requested, context } = facts;
    const ranked = [...finding, ...intro, ...requested, ...table, ...evidence, ...limit, ...action, ...context];
    const lead = ranked.find(point => [...point].length <= options.summarySize);
    const brief = lead ?? excerptPrefix(ranked[0] ?? fallback(), options.summarySize);
    // 先为依据、适用条件和下一步各留一个位置，再补第二条证据。
    const supporting = [evidence[0], limit[0], action[0], requested[0], ...evidence, ...finding, ...requested, ...limit, ...action];
    const points = supporting.some(point => point && point !== lead) ? supporting : [...supporting, ...intro, ...context, ...table];
    const selected = lead ? [lead] : [];
    for (const point of points) {
        if (!point || selected.includes(point))
            continue;
        if ([...selected.concat(point).join('\n')].length <= options.detailSize)
            selected.push(point);
        if (selected.length === 5)
            break;
    }
    let detail = selected.join('\n');
    if (!detail || detail === brief)
        detail = points.find(point => point && point !== brief) ?? '';
    return { kind: lead ? 'summary' : 'excerpt', text: brief, ...(detail && detail !== brief ? { detail } : {}) };
}
/** 通用的两层摘要。两层都从整份回答选取信息，正文原样留在宿主。 */
export function readLongAnswer(source, options) {
    const { summarySize, detailSize, question = '' } = options;
    if (![summarySize, detailSize].every(n => Number.isSafeInteger(n) && n > 0) || summarySize > detailSize) {
        throw new RangeError('摘要长度须为正整数，详细摘要的长度须至少等于短摘要。');
    }
    if (literalRequest.test(question) || codeStart.test(source.trimStart()))
        return { kind: 'original', text: source };
    const tree = parseMarkdown(source);
    if (literalBlocks(source, tree, detailSize))
        return { kind: 'original', text: source };
    const visible = prefix(render(source, tree.topNode), detailSize);
    if (visible.complete)
        return visible.text.trim() ? { kind: 'text', text: visible.text } : { kind: 'original', text: source };
    const view = summarize(collectFacts(source, tree, options), () => Array.from(render(source, tree.topNode)).join(''), options);
    return view.text.trim() ? view : { kind: 'original', text: source };
}
