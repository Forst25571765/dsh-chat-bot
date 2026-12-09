import { BotError, publicError } from './errors.js';
import { KeyedQueue } from './queue.js';
import { requestIdFor } from './session-router.js';
import { SessionService } from './services/session.js';
import { TaskService } from './services/task.js';
import { InteractionService } from './services/interaction.js';
import { MemoryService } from './services/memory.js';
import { DeliveryService } from './services/delivery.js';
import { RecoveryService } from './services/recovery.js';
import { FileService } from './services/files.js';
import { sameFileRefs } from './ports/files.js';
function sameMessage(left, right) {
    return requestIdFor(left) === requestIdFor(right) && left.senderId === right.senderId && left.text === right.text
        && left.quotedReplyId === right.quotedReplyId && sameFileRefs(left.attachments, right.attachments);
}
function defaultAttachmentQuestion(files) {
    const images = files.filter(file => file.mediaType.startsWith('image/')).length;
    if (!images)
        return '请阅读随消息上传的文档，用中文简要总结每份文档的要点。';
    const question = '请用一到三句中文简述每张图片，指出可辨认的关键文字或报错。';
    return images === files.length ? question : question + '请一并简要概括所附文档的要点。';
}
/** 业务入口仅协调核心服务，平台规则和具体宿主由接口注入。 */
export class BotApplication {
    options;
    handler;
    services;
    delivery;
    recovery;
    controls = new KeyedQueue();
    constructor(options) {
        this.options = options;
        options.store.bindBotIdentity(options.auth.botId, options.auth.identities());
        options.router.setModeResolver(message => options.auth.modeFor(message));
        const dependencies = { ...options, commandLink: (id, args) => options.commands.render(id, args),
            commandAllowed: (message, id) => this.commandAllowed(message, id) };
        const files = new FileService(options.config, options.auth, options.fileStore, options.router);
        this.delivery = new DeliveryService(dependencies, files, options.commands);
        this.services = this.createServices(options.auth, files);
        this.recovery = new RecoveryService(dependencies, this.delivery);
        this.handler = (message, signal, context) => this.handle(message, signal, context);
        for (const command of options.store.interruptedCommands()) {
            options.store.enqueueOutbox({ id: command.id, routeKey: command.routeKey, message: command.message,
                address: command.replyAddress, kind: 'command', state: 'ready', text: '上次控制请求在处理中断，请查询任务状态后重新发送命令。' });
            options.store.saveCommand({ ...command, phase: 'done' });
        }
    }
    commandAllowed(message, id) {
        const command = this.options.commands.get(id);
        return Boolean(command && this.options.auth.commandAllowed(message, command));
    }
    createServices(auth, files = new FileService(this.options.config, auth, this.options.fileStore, this.options.router)) {
        const dependencies = { ...this.options, auth, commandLink: (id, args) => this.options.commands.render(id, args),
            commandAllowed: (message, id) => this.commandAllowed(message, id) };
        const memory = new MemoryService(dependencies);
        return { memory, files, sessions: new SessionService(dependencies), tasks: new TaskService(dependencies, this.delivery, memory, files),
            interactions: new InteractionService(dependencies) };
    }
    isControlMessage(message) {
        const event = this.options.store.getEvent(requestIdFor(message));
        if (event?.kind === 'task')
            return false;
        const parsed = this.parseMessage(message);
        if (event?.kind === 'expand' || (!event && parsed.kind === 'expand'))
            return true;
        const command = event?.commandId ? this.options.commands.get(event.commandId) : parsed.kind === 'command' ? parsed.command : undefined;
        return (event?.kind === 'command' || parsed.kind === 'command') && command?.execution !== 'serial';
    }
    parseMessage(message) {
        const { commands, store } = this.options;
        const parsed = commands.parse(message.text);
        if (parsed.kind === 'text' && this.delivery.details.reader(message)?.expand === message.text.trim())
            return { kind: 'expand' };
        if (parsed.kind !== 'text' || !['确认', '取消'].includes(message.text.trim()) || message.platform !== 'qq'
            || message.chatType !== 'direct' || message.attachments?.length)
            return parsed;
        const event = store.getEvent(requestIdFor(message));
        const args = event ? (event.commandId === 'interaction.input' ? event.args : undefined) : this.services.interactions.workspaceEditReply(message);
        const command = commands.get('interaction.input');
        return args && command ? { kind: 'command', command, name: command.name, args } : parsed;
    }
    async handle(message, signal, context) {
        if (signal.aborted)
            return;
        const { auth, store, commands } = this.options;
        try {
            auth.authorize(message, context?.source);
            const address = context?.replyAddress;
            if (address && (address.platform !== message.platform || address.botId !== message.botId || address.chatType !== message.chatType
                || address.chatId !== message.chatId || !address.messageId))
                throw new BotError('REPLY_MISMATCH', '回复地址不属于当前渠道账号或聊天。');
            const id = requestIdFor(message);
            const parsed = this.parseMessage(message);
            const incoming = context?.incomingFiles;
            if (parsed.kind === 'command' && (message.attachments?.length || incoming?.length))
                throw new BotError('FILE_COMMAND', '系统命令暂不接收附件，请将文件作为普通任务发送。');
            if (incoming?.length && parsed.kind !== 'expand') {
                auth.require(message, 'chat.submit', context?.source);
                if (!this.options.gateway.fileSupport?.input)
                    throw new BotError('FILE_INPUT_UNAVAILABLE', '当前 DSH 未接入附件读取。');
                const previous = store.getEvent(id);
                if (previous) {
                    if (previous.kind !== 'task' || previous.message.senderId !== message.senderId || previous.message.text !== message.text
                        || previous.message.attachments?.length !== incoming.length)
                        throw new BotError('EVENT_CONFLICT', '消息标识与原附件请求不一致。');
                    message = { ...message, attachments: previous.message.attachments };
                }
                else {
                    const timeout = AbortSignal.timeout(this.options.config.timeoutMs);
                    try {
                        const attachments = await this.services.files.receiveBatch(message, incoming, AbortSignal.any([signal, timeout]));
                        message = { ...message, attachments };
                    }
                    catch (error) {
                        if (timeout.aborted)
                            throw new BotError('FILE_TIMEOUT', '附件接收超时，请重新发送原附件。');
                        throw error;
                    }
                }
            }
            const previousTask = store.getTask(id);
            const previousCommand = store.getCommand(id);
            if (previousTask && parsed.kind === 'command' && !sameMessage(previousTask.message, message))
                return '该消息标识已用于任务，已拒绝重新解释为控制命令。';
            if (previousCommand && parsed.kind === 'text' && !sameMessage(previousCommand.message, message))
                return '该消息标识已用于控制命令，已拒绝重新解释为任务。';
            const proposed = parsed.kind === 'expand' ? { id, message, kind: 'expand' }
                : parsed.kind === 'text' ? { id, message, kind: 'task',
                    inputText: incoming?.length && !parsed.text.trim() ? defaultAttachmentQuestion(incoming) : parsed.text }
                    : { id, message, kind: 'command', commandId: parsed.command?.id ?? 'unknown:' + parsed.name, args: parsed.args };
            const event = store.admitEvent({ ...proposed, workspaceId: this.options.router.currentWorkspace(message) });
            if (!sameMessage(event.message, message))
                throw new BotError('EVENT_CONFLICT', '消息标识与原请求不一致，已拒绝处理。');
            if (event.workspaceId && this.options.router.workspaceFor(message) !== event.workspaceId) {
                throw new BotError('WORKSPACE_SCOPE', '原消息的工作区已不在当前授权范围内。');
            }
            if (event.kind === 'task')
                return await this.services.tasks.execute(message, signal, context, event.inputText ?? message.text);
            if (event.kind === 'expand') {
                return await this.controls.run(this.options.router.keyFor(message), async () => this.delivery.packet(await this.delivery.details.expand(message, address, signal)));
            }
            const command = commands.get(event.commandId ?? (parsed.kind === 'command' ? parsed.command?.id ?? '' : ''));
            const execute = () => this.executeCommand(event, signal, context);
            return command?.execution === 'serial' ? await execute() : await this.controls.run(this.options.router.keyFor(message), execute);
        }
        catch (error) {
            return signal.aborted ? undefined : publicError(error);
        }
    }
    async executeCommand(event, signal, context) {
        const { message, id } = event;
        const { auth, store, router, commands } = this.options;
        const key = router.keyFor(message);
        if (store.getTask(id))
            throw new BotError('COMMAND_CONFLICT', '该消息标识已用于任务，已拒绝重新解释为控制命令。');
        const existing = store.getCommand(id);
        if (existing && (!sameMessage(existing.message, message) || existing.routeKey !== key))
            throw new BotError('COMMAND_CONFLICT', '命令标识与原请求不一致。');
        const command = commands.get(event.commandId ?? '');
        if (!command)
            auth.requireAdministrator(message);
        const commandAuth = command ? auth.forCommand(message, command, context?.source) : auth;
        if (existing?.phase === 'done') {
            const item = store.getOutbox(id);
            return item && this.delivery.packet(item);
        }
        let record = existing ?? { id, routeKey: key, message, replyAddress: context?.replyAddress,
            phase: 'pending', commandId: event.commandId, args: event.args };
        store.saveCommand(record);
        let result;
        let permissions = [];
        try {
            if (!command)
                throw new BotError('COMMAND_UNKNOWN', '该命令未注册或已停用，请查看可用命令。');
            result = await command.execute({
                message, signal, context, requestId: id, args: record.args ?? '', pinnedTaskId: record.taskId, services: this.createServices(commandAuth),
                pinTask(taskId) {
                    if (record.taskId && record.taskId !== taskId)
                        throw new BotError('COMMAND_CONFLICT', '控制请求原先定位到其他任务。');
                    record = { ...record, taskId };
                    store.saveCommand(record);
                },
                help: () => commands.help((_required, candidate) => auth.commandAllowed(message, candidate)),
            });
            permissions = [...command.permissions ?? [], ...(typeof result === 'string' ? [] : result.permissions ?? [])];
        }
        catch (error) {
            result = error instanceof BotError && error.code === 'USAGE' && command
                ? `用法：${commands.render(command.id)}${command.usage ? ' ' + command.usage : ''}\n${publicError(error)}` : publicError(error);
        }
        const text = typeof result === 'string' ? result : result.text;
        const files = typeof result === 'string' ? undefined : result.files;
        const item = store.enqueueOutbox({ id, routeKey: key, message, address: context?.replyAddress ?? record.replyAddress,
            taskId: record.taskId, files, detail: typeof result === 'string' ? undefined : result.detail,
            text: this.delivery.format(text, store.getBinding(key)?.session.sessionId ?? '原会话', message), kind: 'command', state: 'ready', permissions });
        store.saveCommand({ ...record, permissions, phase: 'done' });
        return this.delivery.packet(item);
    }
    recoverOnce(channel, signal) { return this.recovery.recoverOnce(channel, signal); }
    startRecovery(channel, signal) { return this.recovery.startRecovery(channel, signal); }
}
