import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { ControlledHost, deferred } from './controlled-host.mjs'
import { BotStore } from '../../dist/storage/bot-store.js'
import { DshHostGateway } from '../../dist/host/dsh-host-gateway.js'
import { HostInteractions } from '../../dist/host/interactions.js'
import { createBot } from '../../dist/runtime/create-bot.js'
import { HostAccess } from '../../dist/host/access.js'

export async function until(predicate, timeout = 1500) {
  const end = Date.now() + timeout
  while (!predicate()) { if (Date.now() > end) throw new Error('等待测试条件超时'); await delay(2) }
}

export class FakeChannel {
  constructor(platform, accountId) {
    this.identity = { platform, accountId }
    this.replyPolicy = { ttlMs: 10_000, format: text => text }
    this.started = deferred()
    this.pending = new Set()
    this.sent = []
    this.privateCredential = 'never-serialize-platform-credential'
  }
  async listen(receive, signal, ready) {
    this.receive = receive; this.signal = signal; this.notify = ready
    ready?.(); this.started.resolve()
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    await Promise.allSettled(this.pending)
  }
  publish(overrides = {}, incoming = {}) {
    const message = { platform: this.identity.platform, botId: this.identity.accountId,
      chatType: 'direct', chatId: 'alice', senderId: 'alice', messageId: 'm1', text: '你好', ...overrides }
    const replyAddress = { platform: message.platform, botId: message.botId, chatType: message.chatType,
      chatId: message.chatId, messageId: message.messageId, receivedAt: Date.now() }
    const operation = this.receive({ ...incoming, message, replyAddress, reply: async text => this.sent.push({ messageId: message.messageId, chatId: message.chatId, text }) })
    this.pending.add(operation)
    void operation.then(() => this.pending.delete(operation), () => this.pending.delete(operation))
    return operation
  }
  restore(address) {
    if (address.platform !== this.identity.platform || address.botId !== this.identity.accountId) throw new Error('wrong channel')
    return async text => { this.sent.push({ messageId: address.messageId, chatId: address.chatId, text }) }
  }
}

export async function setupBot(t, options = {}) {
  const directory = options.directory ?? mkdtempSync(join(tmpdir(), 'dsh-core-runtime-'))
  const store = new BotStore(join(directory, 'state.sqlite'))
  const controller = new AbortController()
  const host = options.host ?? new ControlledHost()
  let bot
  const bridge = new HostInteractions(host, store, controller.signal, options.config?.interactionTimeoutMs ?? 1000,
    task => Boolean(bot?.auth.allowed(task.message, ['chat.submit']) && bot.auth.isAdministrator(task.message)
      && bot.auth.canContinue(task.message, task.session)),
    task => bot?.application.commandAllowed(task.message, 'interaction.input') === true)
  const integration = { host, interactions: bridge, ownerDeliveries: options.ownerDeliveries }
  const gateway = new DshHostGateway(host, host.workspaces, store, integration, options.dshFiles)
  const qq = new FakeChannel('qq', 'qq-app')
  const weixin = options.weixinAdapter?.(store) ?? new FakeChannel('weixin', 'wx-app')
  const policies = options.policies ?? [qq, weixin].map(channel => ({ ...channel.identity,
    ownerUserId: 'alice', allowedUserIds: ['alice', 'bob'], allowedGroupIds: ['group'], adminUserIds: [] }))
  const bindings = options.onlyWeixin ? [{ ...weixin.identity, adapter: weixin, authorization: policies.find(policy => policy.platform === 'weixin') }]
    : [{ ...qq.identity, adapter: qq, authorization: policies.find(policy => policy.platform === 'qq') },
      { ...weixin.identity, adapter: weixin, authorization: policies.find(policy => policy.platform === 'weixin') }]
  const config = { id: 'test-bot', workspaceId: 'w1', groupSessionMode: 'shared', dataDir: directory,
    timeoutMs: 1000, recoveryIntervalMs: 100, interactionTimeoutMs: 1000, ...options.config }
  const logs = []
  bot = createBot({ config, store, gateway, channels: bindings, commands: options.commands, fileStore: options.fileStore,
    log: { info() {}, warn: value => logs.push(value), error: value => logs.push(value) } })
  const access = integration.access = new HostAccess(host, store, bot.auth)
  const running = bot.run(controller.signal)
  await Promise.all(bindings.map(({ adapter, platform, accountId }) => adapter.started?.promise
    ?? until(() => bot.channels.available({ platform, botId: accountId }))))
  let closed = false
  const shutdown = async () => {
    if (closed) return
    closed = true
    controller.abort()
    await running
    access.close()
    bridge.close()
    store.close()
  }
  t.after(async () => {
    await shutdown()
    if (!options.directory) rmSync(directory, { recursive: true, force: true })
  })
  return { bot, config, store, host, bridge, gateway, controller, qq, weixin, policies, directory, logs, shutdown }
}
