import { setTimeout as delay } from 'node:timers/promises';
import { BotError } from '../errors.js';
import { errorLabel } from '../ports/logging.js';
import { taskRef } from './task-ref.js';
export class RecoveryService {
    options;
    delivery;
    recovery;
    constructor(options, delivery) {
        this.options = options;
        this.delivery = delivery;
    }
    async recoverOnce(channel, signal) {
        const { store, router, gateway, log } = this.options;
        for (const task of store.recoverableTasks()) {
            signal.throwIfAborted();
            if (!this.options.auth.allowed(task.message) || router.taskKeyFor(task.message, task.session) !== task.routeKey)
                continue;
            try {
                const snapshot = await gateway.getTask(taskRef(task), signal);
                if (snapshot.state !== 'queued' && snapshot.state !== 'running')
                    this.delivery.enqueue(task, snapshot);
            }
            catch (error) {
                if (!signal.aborted)
                    log.warn('DSH 任务恢复暂未完成：' + errorLabel(error));
            }
        }
        let cursor;
        for (;;) {
            const batch = store.outboxWithState('ready', cursor);
            if (!batch.length)
                break;
            cursor = batch.at(-1).id;
            for (const item of batch) {
                if (signal.aborted)
                    return;
                if (!await this.delivery.canSend(item, true, signal))
                    continue;
                if (!channel.restore || !item.address) {
                    store.setOutboxState(item.id, 'blocked');
                    continue;
                }
                const packet = this.delivery.packet(item);
                if (!packet || await packet.sending(signal) === false)
                    continue;
                if (signal.aborted) {
                    await packet.uncertain();
                    return;
                }
                try {
                    const files = item.files?.length ? await packet.fileTransfers(signal) : [];
                    const receipt = item.text.trim() ? await channel.restore(item.address)(item.text) : undefined;
                    if (files.length) {
                        if (!channel.sendFiles)
                            throw new BotError('FILE_OUTPUT_UNAVAILABLE', '原渠道尚未接入文件发送。');
                        await channel.sendFiles(item.address, files, signal);
                    }
                    await packet.sent(receipt);
                }
                catch (error) {
                    await packet.uncertain();
                    log.warn('渠道恢复发送结果待核实：' + errorLabel(error));
                }
            }
        }
    }
    startRecovery(channel, signal) {
        return this.recovery ??= (async () => {
            while (!signal.aborted) {
                try {
                    await this.recoverOnce(channel, signal);
                }
                catch (error) {
                    if (!signal.aborted)
                        this.options.log.warn('机器人恢复暂未完成：' + errorLabel(error));
                }
                try {
                    await delay(this.options.config.recoveryIntervalMs ?? 5_000, undefined, { signal });
                }
                catch {
                    if (!signal.aborted)
                        throw new BotError('RECOVERY_TIMER', '恢复定时器异常。');
                }
            }
        })();
    }
}
