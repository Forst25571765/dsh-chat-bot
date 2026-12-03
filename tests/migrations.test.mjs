import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { BotStore } from '../dist/storage/bot-store.js'
import { resolveBotStorePath } from '../dist/storage/location.js'
import { requestIdFor, routeFor, routeKey } from '../dist/core/session-router.js'
import { DshConversation } from '../dist/handlers/dsh.js'
import { SessionRouter } from '../dist/core/session-router.js'

test('旧 v2 绑定、任务、命令和发送状态升级后原样保留，历史事件仍能去重', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-migration-'))
  const filename = join(directory, 'state.sqlite')
  const config = { workspaceId: 'w', groupSessionMode: 'shared', dataDir: directory, allowedUserIds: ['alice'], allowedGroupIds: [], timeoutMs: 1000 }
  const message = { platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice', senderId: 'alice', messageId: 'm1', text: 'hello' }
  const route = routeFor(message, config)
  const session = { route, sessionId: 'dsh-qq-existing', presetId: 'minimal' }
  const key = routeKey(route)
  const id = requestIdFor(message)
  const task = { requestId: id, routeKey: key, session, message, phase: 'finished', afterSeq: 0,
    outcome: { task: { workspaceId: 'w', sessionId: session.sessionId, runId: id }, state: 'completed', text: 'old answer' }, reply: { text: 'old answer', state: 'sent' } }
  const old = new DatabaseSync(filename)
  old.exec('CREATE TABLE metadata(version INTEGER NOT NULL); INSERT INTO metadata VALUES(2); CREATE TABLE bindings(key TEXT PRIMARY KEY,session_id TEXT NOT NULL UNIQUE,data TEXT NOT NULL); CREATE TABLE requests(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,data TEXT NOT NULL); CREATE TABLE outbox(id TEXT PRIMARY KEY,task_id TEXT,state TEXT NOT NULL,data TEXT NOT NULL); CREATE TABLE commands(id TEXT PRIMARY KEY,data TEXT NOT NULL)')
  old.prepare('INSERT INTO bindings VALUES(?,?,?)').run(key, session.sessionId, JSON.stringify({ key, session, state: 'ready' }))
  old.prepare('INSERT INTO requests VALUES(?,?,?)').run(id, session.sessionId, JSON.stringify(task))
  old.prepare('INSERT INTO outbox VALUES(?,?,?,?)').run(id + ':result', id, 'sent', JSON.stringify({ id: id + ':result', taskId: id, routeKey: key, message, kind: 'result', text: 'old answer', state: 'sent' }))
  const commandMessage = { ...message, messageId: 'stop', text: '/stop' }
  const commandId = requestIdFor(commandMessage)
  old.prepare('INSERT INTO commands VALUES(?,?)').run(commandId, JSON.stringify({ id: commandId, routeKey: key, message: commandMessage, taskId: id, phase: 'pending' }))
  old.close()
  const store = new BotStore(filename)
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  assert.equal(store.getBinding(key).session.sessionId, session.sessionId)
  assert.equal(store.getTask(id).requestId, id)
  assert.equal(store.getEvent(id).kind, 'task')
  assert.equal(store.getEvent(commandId).kind, 'command')
  assert.equal(store.getOutbox(id + ':result').state, 'sent')
  let submits = 0
  const gateway = { createSession: async () => { throw new Error('must not recreate') }, submitTask: async () => { submits++; throw new Error('must not submit') } }
  const bot = new DshConversation({ botId: 'app', config, store, gateway, router: new SessionRouter(config, store, gateway), log: console })
  assert.equal(store.getCommand(commandId).phase, 'done')
  return bot.handler(message, new AbortController().signal).then(result => { assert.equal(result, undefined); assert.equal(submits, 0) })
})

test('逻辑 Bot 关联原 QQ 数据文件，增加微信不另建数据库，也不串用其他逻辑 Bot', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-location-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const oldPath = join(directory, createHash('sha256').update('app').digest('hex') + '.sqlite')
  let store = new BotStore(oldPath); store.close()
  const qq = { platform: 'qq', accountId: 'app' }
  assert.equal(resolveBotStorePath(directory, 'default', [qq]), oldPath)
  assert.equal(resolveBotStorePath(directory, 'default', [{ platform: 'weixin', accountId: 'wx' }]), oldPath)
  store = new BotStore(oldPath)
  store.bindBotIdentity('default', [qq]); store.bindBotIdentity('default', [{ platform: 'weixin', accountId: 'wx' }])
  assert.throws(() => store.bindBotIdentity('other', [qq]), /其他逻辑/)
  store.close()
})

test('超过一批的发送中记录全部转为未知，不遗留可被误发的中间状态', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bot-sending-'))
  const filename = join(directory, 'state.sqlite')
  let store = new BotStore(filename)
  const message = { platform: 'qq', botId: 'app', chatType: 'direct', chatId: 'alice', senderId: 'alice', messageId: 'm', text: 'hello' }
  for (let index = 0; index < 205; index++) store.enqueueOutbox({ id: 'out-' + index, routeKey: 'route', message, text: 'answer', kind: 'result', state: 'sending' })
  store.close(); store = new BotStore(filename)
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  assert.equal(store.outboxWithState('sending').length, 0)
  let cursor; let count = 0
  for (;;) { const batch = store.outboxWithState('unknown', cursor); if (!batch.length) break; count += batch.length; cursor = batch.at(-1).id }
  assert.equal(count, 205)
})
