import test from 'node:test'
import assert from 'node:assert/strict'
import { qqReplyPolicy } from '../dist/channels/qq/reply.js'
import { requestIdFor } from '../dist/core/session-router.js'
import { message, setup } from './support/controlled-host.mjs'

const report = [
  '## **验收结果**', '', '正文里的 **重点** 和 __结论__。', '',
  '| 验收项 | 结论 | 依据 |', '| :--- | :---: | ---: |',
  '| 私聊切换 | **支持** | `/ws use` |', '| 群聊切换 | 暂无 | A \\| B |',
].join('\n')
const readable = [
  '验收结果', '', '正文里的 重点 和 结论。', '',
  '验收项：私聊切换', '结论：支持', '依据：`/ws use`', '',
  '验收项：群聊切换', '结论：暂无', '依据：A | B',
].join('\n')

test('私聊投递和 /result 展开同一份表格，DSH 保存原文', async t => {
  const context = setup(t)
  context.host.onTurn = async () => ({ text: report })
  const input = message()
  const [reply] = await context.deliver([input])
  assert.equal(reply.text, readable)
  assert.equal(context.store.getTask(requestIdFor(input)).outcome.text, report)
  const [result] = await context.deliver([message({ messageId: 'again', text: '/result' })])
  assert.equal(result.text.slice(result.text.indexOf('\n') + 1), readable)
})

test('旧版已发送的结果可用 /result 重新排版，保留旧回执', async t => {
  const context = setup(t)
  const input = message()
  const requestId = requestIdFor(input)
  context.host.onTurn = async () => ({ text: report })
  // 模拟升级前已经投递、仍在发件箱中保有原文的回复。
  const session = await context.router.getOrCreate(input, AbortSignal.timeout(1000))
  const task = await context.gateway.submitTask({ session, message: input, requestId }, AbortSignal.timeout(1000))
  await context.gateway.waitForTask(task, AbortSignal.timeout(1000))
  const record = context.store.getTask(requestId)
  const id = requestId + ':result'
  context.store.enqueueOutbox({ id, taskId: requestId, routeKey: record.routeKey, message: input, kind: 'result', text: report, state: 'sent' })
  context.restart()
  const [result] = await context.deliver([message({ messageId: 'again', text: '/result' })])
  assert.equal(result.text.slice(result.text.indexOf('\n') + 1), readable)
  assert.equal(context.store.getOutbox(id).text, report)
})

test('代码示例、行内代码、数学和普通竖线保留原文', async t => {
  const context = setup(t)
  const literal = [
    '```markdown', '## **示例**', '| A | B |', '|---|---|', '| a | b |', '```', '',
    '    ## **缩进代码**', '', '行内 `**粗体**`、foo__bar__baz、x ** 2 和 $x^2$。',
    'echo A | B', String.raw`\# literal`,
  ].join('\n')
  context.host.onTurn = async () => ({ text: '### 文档 ###\n\n' + literal })
  const [reply] = await context.deliver([message()])
  assert.equal(reply.text, '文档\n\n' + literal)
})

test('普通命令和群聊中的文字保持原样', async t => {
  const diff = '- ## **旧标题**\n+ ## **新标题**\n+ | A | B |'
  assert.equal(qqReplyPolicy().format(diff, 'session'), diff)
  const context = setup(t)
  context.host.onTurn = async () => ({ text: report })
  const [reply] = await context.deliver([message({ chatType: 'group', chatId: 'group' })])
  assert.equal(reply.text, report)
})

test('整条回答只有排版符时仍可送到 QQ', () => {
  assert.equal(qqReplyPolicy().format('###', '会话', { kind: 'answer', chatType: 'direct' }), '###')
})

test('大表格在 QQ 先显示规模，详细摘要保留表头和示例行', async t => {
  const context = setup(t)
  const header = '长列名'.repeat(9)
  const raw = [`| ${header} | 值 |`, '|---|---|', ...Array(96).fill('| 🙂 | 1 |')].join('\n')
  context.host.onTurn = async () => ({ text: raw })
  const [reply] = await context.deliver([message()])
  assert.match(reply.text, /表格共 96 行[\s\S]*展开.*详细摘要/)
  const id = requestIdFor(message())
  const detail = context.store.getOutbox(id + ':result').detail
  assert.ok(detail.includes(header + '：🙂，值：1'))
  assert.ok([...detail].length < 400)
  assert.equal(context.store.getTask(id).outcome.text, raw)
})
