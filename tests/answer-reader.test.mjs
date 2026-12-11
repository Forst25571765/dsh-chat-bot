import assert from 'node:assert/strict'
import test from 'node:test'
import { readLongAnswer } from 'dsh-chat-bot/formatting'

const options = { summarySize: 100, detailSize: 300 }

test('短摘要给结论，详细摘要在一条中补入原回答的依据、限制和建议', () => {
  const source = ['## 背景', '这是重复的背景材料。'.repeat(55), '## 结论', '本次延迟来自重试。',
    '## 依据', '日志里记录了 12 次重试。', '## 限制', '只测了私聊样本。', '## 下一步', '先检查退避配置再复测。'].join('\n\n')
  const answer = readLongAnswer(source, options)
  assert.equal(answer.kind, 'summary')
  assert.match(answer.text, /本次延迟来自重试/)
  assert.doesNotMatch(answer.text, /12 次|背景材料/)
  for (const fact of ['本次延迟来自重试', '12 次重试', '只测了私聊样本', '检查退避配置']) assert.ok(answer.detail.includes(fact))
  assert.doesNotMatch(answer.detail, /背景材料|下一页/)
  assert.ok([...answer.text].length <= options.summarySize && [...answer.detail].length <= options.detailSize)
})

test('简短回答直接返回，多个围栏、差异和明确索取的原文可以逐字复制', () => {
  assert.equal(readLongAnswer('## 答复\n\n可以。', options).text, '答复\n\n可以。')
  const code = '下面是完整示例。\r\n\r\n```ts\r\n' + 'const text = "## **原文🙂**"\r\n'.repeat(32) + '```'
  const diff = '变更如下：\ndiff --git a/a b/a\n@@ -1 +1 @@\n' + '- ## **旧标题**\n+ ## **新标题**\n'.repeat(26)
  const exact = '## **题目**\n\n' + '要逐字核对。'.repeat(90)
  for (const [source, question] of [[code, '给个例子'], [diff, '改动是什么？'], [exact, '请逐字贴出原文']]) {
    const result = readLongAnswer(source, { ...options, question })
    assert.equal(result.kind, 'original')
    assert.equal(result.text, source)
    assert.equal(result.detail, undefined)
  }
})

test('摘要保留行内代码的完整运算符和条件', () => {
  const source = ['## 背景', '记录文件版本。'.repeat(60), '## 结论',
    '文件版本变化时，`current !== expected` 会阻止写入。', '## 依据', '同一版本才能提交。'].join('\n\n')
  const result = readLongAnswer(source, options)
  assert.match(result.text, /`current !== expected` 会阻止写入/u)
  assert.match(result.detail, /`current !== expected`/u)
  const short = readLongAnswer(source, { summarySize: 15, detailSize: 50 })
  assert.doesNotMatch(short.text, /`current(?! !== expected`)/u)
})

test('表格中的数据保留行列关系，一条重复结论没有多余的展开入口', () => {
  const table = '| 渠道 | 结果 | 数量 |\n|---|---|---|\n| 私聊 | 通过 | 23 |\n| 群聊 | 未测 | 0 |'
  const report = ['```sh\necho "**字面值**"\n```', '## 背景', '我们先核对一次。'.repeat(48),
    '## 结论', '本次只验证了私聊。', table, '## 建议', '补测群聊。'].join('\n\n')
  const result = readLongAnswer(report, options)
  assert.match(result.text, /本次只验证了私聊/)
  assert.match(result.detail, /私聊[^\n]*23/)
  assert.match(result.detail, /群聊[^\n]*未测[^\n]*0/)
  assert.doesNotMatch(result.detail, /echo/)
  const onePoint = readLongAnswer('结论：本次全部通过。'.repeat(50), options)
  assert.equal(onePoint.detail, undefined)
})

test('验收表的长依据不会挤掉另一项结论，详细摘要保留对应的源码位置', () => {
  const repo = ['| 项目 | 结论 | 依据 |', '|---|---|---|',
    '| 私聊改名 | 支持（仅管理员） | 命令见 [session.ts](src/commands/session.ts#L31)，' + '此处有较长的实现说明。'.repeat(45) + ' |',
    '| 群聊切换 | 不支持 | 权限判断见 [authorization.ts](src/core/authorization.ts#L73)，' + '此处有另一段很长的说明。'.repeat(35) + ' |',
    '', '结论：两项中一项通过。'].join('\n')
  const answer = readLongAnswer(repo, options)
  assert.match(answer.text, /一项通过/)
  assert.match(answer.detail, /私聊改名[^\n]*仅管理员[^\n]*src\/commands\/session.ts#L31/)
  assert.match(answer.detail, /群聊切换[^\n]*不支持[^\n]*src\/core\/authorization.ts#L73/)
  const startup = '两个启动入口分别用于联调和正式运行。\n\n' + repo.split('\n\n')[0]
  assert.match(readLongAnswer(startup, options).text, /两个启动入口/)
})
