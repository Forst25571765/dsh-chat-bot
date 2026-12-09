import test from 'node:test'
import assert from 'node:assert/strict'
import { markdownToPlainText } from 'dsh-chat-bot/formatting'

test('公共转换函数返回完整文字，调用方可以自行决定长度', () => {
  const body = '🙂'.repeat(1900)
  assert.equal(markdownToPlainText(`## **报告**\n\n${body}`), `报告\n\n${body}`)
})

test('Windows 换行的表格可展开，空列和多出的数据保留位置', () => {
  const source = ['| A | | C |', '|---|---|---|', '| a | | **c** |', '| a | b | c | extra |'].join('\r\n')
  assert.equal(markdownToPlainText(source), 'A：a\n第 2 列：\nC：c\n\nA：a\n第 2 列：b\nC：c\n第 4 列：extra')
})

test('标题下划线、无外侧竖线的表格和单元格里的转义竖线', () => {
  const source = ['**启动方式**', '=======', '', '**模式** | 命令', '--- | ---', '回声 | `a\\|b`'].join('\n')
  assert.equal(markdownToPlainText(source), '启动方式\n\n模式：回声\n命令：`a|b`')
})
