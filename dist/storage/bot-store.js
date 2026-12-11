import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BotError } from '../core/errors.js';
/** 一个数据库由一个 Bot 实例持有；SQLite 事务保护创建意图与请求记录。 */
export class BotStore {
    db;
    owner = randomUUID();
    closed = false;
    constructor(path) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        this.db = new DatabaseSync(path);
        try {
            chmodSync(path, 0o600);
            this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS metadata (version INTEGER NOT NULL);
        INSERT INTO metadata SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM metadata);
        CREATE TABLE IF NOT EXISTS runtime_lock (id INTEGER PRIMARY KEY CHECK (id = 1), pid INTEGER NOT NULL, owner TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bindings (key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS requests_session ON requests(session_id);
      `);
            const version = this.db.prepare('SELECT version FROM metadata').get();
            if (![1, 2, 3].includes(Number(version?.version)))
                throw new BotError('STORE_VERSION', '机器人数据版本不兼容，请检查部署版本。');
            this.db.exec('BEGIN IMMEDIATE');
            const lock = this.db.prepare('SELECT pid FROM runtime_lock WHERE id = 1').get();
            if (lock) {
                let alive = true;
                try {
                    process.kill(Number(lock.pid), 0);
                }
                catch (error) {
                    if (error.code === 'ESRCH')
                        alive = false;
                }
                if (alive)
                    throw new BotError('STORE_BUSY', '已有机器人实例使用此数据目录，请先停止该实例。');
            }
            this.db.prepare('INSERT OR REPLACE INTO runtime_lock VALUES (1, ?, ?)').run(process.pid, this.owner);
            this.db.exec(`
        CREATE TABLE IF NOT EXISTS binding_history (session_id TEXT PRIMARY KEY, key TEXT NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS resets (id TEXT PRIMARY KEY, key TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS selected_sessions (key TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS session_switches (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS interactions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS interactions_task ON interactions(task_id);
        CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, task_id TEXT, state TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS outbox_state ON outbox(state);
      `);
            if (Number(version?.version) === 1) {
                for (const row of this.db.prepare('SELECT data FROM requests').all()) {
                    const task = JSON.parse(String(row.data));
                    if (!task.reply)
                        continue;
                    this.enqueueOutbox({
                        id: task.requestId + (task.phase === 'finished' ? ':result' : ':legacy-notice'), taskId: task.requestId,
                        routeKey: task.routeKey, message: task.message, address: task.replyAddress, text: task.reply.text,
                        kind: task.phase === 'finished' ? 'result' : 'notice', state: task.reply.state,
                    });
                }
                this.db.exec('UPDATE metadata SET version = 2');
            }
            this.db.exec(`
        CREATE TABLE IF NOT EXISTS bot_identity (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS workspace_selections (scope TEXT PRIMARY KEY, workspace_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, deleted INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope, deleted);
        CREATE TABLE IF NOT EXISTS reply_contexts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
            if (Number(version?.version) < 3) {
                for (const row of this.db.prepare('SELECT data FROM requests').all()) {
                    const task = JSON.parse(String(row.data));
                    this.admitEvent({ id: task.requestId, message: task.message, kind: 'task', inputText: task.inputText });
                }
                for (const row of this.db.prepare('SELECT data FROM commands').all()) {
                    const command = JSON.parse(String(row.data));
                    this.admitEvent({ id: command.id, message: command.message, kind: 'command', commandId: command.commandId, args: command.args });
                }
                this.db.exec('UPDATE metadata SET version = 3');
            }
            let sendingCursor;
            for (;;) {
                const batch = this.outboxWithState('sending', sendingCursor);
                if (!batch.length)
                    break;
                for (const item of batch)
                    this.saveOutbox({ ...item, state: 'unknown' });
                sendingCursor = batch.at(-1).id;
            }
            for (const row of this.db.prepare('SELECT data FROM interactions').all()) {
                const interaction = JSON.parse(String(row.data));
                if (interaction.state === 'pending')
                    this.saveInteraction({ ...interaction, state: 'lost' });
            }
            this.db.exec('COMMIT');
        }
        catch (error) {
            if (this.db.isTransaction)
                this.db.exec('ROLLBACK');
            this.db.close();
            throw error;
        }
    }
    getBinding(key) {
        const row = this.db.prepare('SELECT data FROM bindings WHERE key = ?').get(key);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    bindingForSession(sessionId) {
        const row = this.db.prepare('SELECT data FROM bindings WHERE session_id = ? UNION ALL SELECT data FROM binding_history WHERE session_id = ? LIMIT 1').get(sessionId, sessionId);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    sessionHistory = {
        sessionBindings: () => {
            const rows = this.db.prepare(`
        SELECT data FROM bindings WHERE json_extract(data, '$.state') = 'ready'
        UNION ALL SELECT data FROM binding_history WHERE json_extract(data, '$.state') = 'ready'
      `).all();
            const bindings = new Map();
            for (const row of rows) {
                const binding = JSON.parse(String(row.data));
                if (!bindings.has(binding.session.sessionId))
                    bindings.set(binding.session.sessionId, binding);
            }
            return [...bindings.values()];
        },
        sessionOwner: binding => {
            const route = binding.session.route;
            if (route.chatType === 'group')
                return route.attachmentMessageId === undefined ? route.memberId : undefined;
            if (binding.ownerId)
                return binding.ownerId;
            // 旧私聊绑定没有创建者字段，只有原始回合能证明个人归属。
            const owners = this.db.prepare(`
        SELECT DISTINCT json_extract(data, '$.message.senderId') AS sender FROM requests
        WHERE session_id = ? AND json_extract(data, '$.routeKey') = ?
        LIMIT 2
      `).all(binding.session.sessionId, binding.key);
            return owners.length === 1 && typeof owners[0]?.sender === 'string' ? owners[0].sender : undefined;
        },
        selectedSession: key => {
            const row = this.db.prepare('SELECT data FROM selected_sessions WHERE key = ?').get(key);
            return row ? JSON.parse(String(row.data)) : undefined;
        },
        selectSession: (key, requestId, session) => this.transaction(() => {
            if (!this.db.prepare('INSERT OR IGNORE INTO session_switches VALUES (?)').run(requestId).changes)
                return;
            this.db.prepare(`INSERT INTO selected_sessions VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET data = excluded.data`).run(key, JSON.stringify(session));
        }),
    };
    saveBinding(binding) {
        this.transaction(() => {
            const previous = this.getBinding(binding.key);
            if (previous && previous.session.sessionId !== binding.session.sessionId)
                this.archiveBinding(previous);
            this.db.prepare(`INSERT INTO bindings VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET session_id = excluded.session_id, data = excluded.data`)
                .run(binding.key, binding.session.sessionId, JSON.stringify(binding));
        });
    }
    transaction(operation) {
        if (this.db.isTransaction)
            return operation();
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const value = operation();
            this.db.exec('COMMIT');
            return value;
        }
        catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }
    archiveBinding(binding) {
        this.db.prepare('INSERT OR IGNORE INTO binding_history VALUES (?, ?, ?)')
            .run(binding.session.sessionId, binding.key, JSON.stringify(binding));
    }
    resetBinding(key, requestId) {
        this.transaction(() => {
            if (this.db.prepare('SELECT id FROM resets WHERE id = ?').get(requestId))
                return;
            this.db.prepare('DELETE FROM selected_sessions WHERE key = ?').run(key);
            const binding = this.getBinding(key);
            if (binding) {
                this.archiveBinding(binding);
                this.saveBinding({ ...binding, state: 'reset', generation: (binding.generation ?? 1) + 1 });
            }
            this.db.prepare('INSERT INTO resets VALUES (?, ?)').run(requestId, key);
        });
    }
    bindingHistory(key) {
        return this.db.prepare('SELECT data FROM binding_history WHERE key = ?').all(key)
            .map(row => JSON.parse(String(row.data)));
    }
    getTask(requestId) {
        const row = this.db.prepare('SELECT data FROM requests WHERE id = ?').get(requestId);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    saveTask(record) {
        this.db.prepare(`INSERT INTO requests VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`)
            .run(record.requestId, record.session.sessionId, JSON.stringify(record));
    }
    pendingTasksForSession(sessionId) {
        return this.db.prepare("SELECT data FROM requests WHERE session_id = ? AND json_extract(data, '$.phase') != 'finished'").all(sessionId)
            .map(row => JSON.parse(String(row.data)));
    }
    tasksForRoute(key, recent) {
        const query = "SELECT data FROM requests WHERE json_extract(data, '$.routeKey') = ?";
        const rows = recent
            ? this.db.prepare(query + " AND json_extract(data, '$.message.senderId') = ? ORDER BY rowid DESC LIMIT ?")
                .all(key, recent.senderId, recent.limit)
            : this.db.prepare(query + ' ORDER BY rowid DESC').all(key);
        return rows.map(row => JSON.parse(String(row.data)));
    }
    attachmentTasksFor(message) {
        return this.db.prepare(`SELECT data FROM requests WHERE json_extract(data, '$.session.route.attachmentMessageId') IS NOT NULL
      AND json_extract(data, '$.message.platform') = ? AND json_extract(data, '$.message.botId') = ?
      AND json_extract(data, '$.message.chatType') = ? AND json_extract(data, '$.message.chatId') = ?
      AND coalesce(json_extract(data, '$.message.threadId'), '') = ? AND json_extract(data, '$.message.senderId') = ?
      ORDER BY rowid DESC`).all(message.platform, message.botId, message.chatType, message.chatId, message.threadId ?? '', message.senderId)
            .map(row => JSON.parse(String(row.data)));
    }
    recoverableTasks() {
        return this.db.prepare(`SELECT data FROM requests WHERE json_extract(data, '$.phase') != 'finished'
      OR NOT EXISTS (SELECT 1 FROM outbox WHERE outbox.id = requests.id || ':result')`)
            .all().map(row => JSON.parse(String(row.data)));
    }
    attachmentUses(fileId) {
        const rows = this.db.prepare(`SELECT json_extract(input.value, '$.id') AS id,
        max(json_extract(requests.data, '$.phase') != 'finished') AS active,
        max(json_extract(requests.data, '$.finishedAt')) AS finishedAt
      FROM requests, json_each(requests.data, '$.inputFiles') AS input
      WHERE (? IS NULL OR json_extract(input.value, '$.id') = ?)
      GROUP BY json_extract(input.value, '$.id')`).all(fileId ?? null, fileId ?? null);
        const uses = new Map();
        for (const row of rows) {
            if (typeof row.id !== 'string')
                continue;
            uses.set(row.id, { active: row.active === 1, finishedAt: typeof row.finishedAt === 'number' ? row.finishedAt : undefined });
        }
        return uses;
    }
    getInteraction(id) {
        const row = this.db.prepare('SELECT data FROM interactions WHERE id = ?').get(id);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    saveInteraction(value) {
        this.db.prepare('INSERT INTO interactions VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
            .run(value.id, value.taskId, JSON.stringify(value));
    }
    interactionsForTask(taskId) {
        return this.db.prepare('SELECT data FROM interactions WHERE task_id = ? ORDER BY rowid').all(taskId)
            .map(row => JSON.parse(String(row.data)));
    }
    getCommand(id) {
        const row = this.db.prepare('SELECT data FROM commands WHERE id = ?').get(id);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    saveCommand(command) {
        this.db.prepare('INSERT INTO commands VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
            .run(command.id, JSON.stringify(command));
    }
    interruptedCommands() {
        return this.db.prepare("SELECT data FROM commands WHERE json_extract(data, '$.phase') = 'pending'").all()
            .map(row => JSON.parse(String(row.data)));
    }
    enqueueOutbox(value) {
        this.db.prepare('INSERT OR IGNORE INTO outbox VALUES (?, ?, ?, ?)')
            .run(value.id, value.taskId ?? null, value.state, JSON.stringify(value));
        return this.getOutbox(value.id);
    }
    getOutbox(id) {
        const row = this.db.prepare('SELECT data FROM outbox WHERE id = ?').get(id);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    saveOutbox(value) {
        this.db.prepare('UPDATE outbox SET state = ?, data = ? WHERE id = ?').run(value.state, JSON.stringify(value), value.id);
        if (value.taskId && value.kind !== 'detail' && value.kind !== 'page') {
            const task = this.getTask(value.taskId);
            if (task && ['ready', 'sending', 'sent', 'unknown'].includes(value.state)) {
                this.saveTask({ ...task, reply: { text: value.text, state: value.state } });
            }
        }
    }
    outboxWithState(state, afterId) {
        return this.db.prepare('SELECT data FROM outbox WHERE state = ? AND rowid > COALESCE((SELECT rowid FROM outbox WHERE id = ?), 0) ORDER BY rowid LIMIT 100').all(state, afterId ?? null)
            .map(row => JSON.parse(String(row.data)));
    }
    hasPendingReplies(key) {
        return !!this.db.prepare("SELECT 1 FROM outbox WHERE state IN ('ready', 'sending') AND json_extract(data, '$.routeKey') = ? LIMIT 1").get(key);
    }
    setOutboxState(id, state) {
        const item = this.getOutbox(id);
        if (item)
            this.saveOutbox({ ...item, state });
    }
    claimOutbox(id) {
        return this.transaction(() => {
            const item = this.getOutbox(id);
            if (item?.state !== 'ready')
                return false;
            this.saveOutbox({ ...item, state: 'sending' });
            return true;
        });
    }
    getWorkspaceSelection(key) {
        const row = this.db.prepare('SELECT workspace_id FROM workspace_selections WHERE scope = ?').get(key);
        return row && String(row.workspace_id);
    }
    setWorkspaceSelection(key, workspaceId, clearSessions = []) {
        this.transaction(() => {
            this.db.prepare('INSERT OR REPLACE INTO workspace_selections VALUES (?, ?)').run(key, workspaceId);
            const clear = this.db.prepare('DELETE FROM selected_sessions WHERE key = ?');
            for (const session of clearSessions)
                clear.run(session);
        });
    }
    getEvent(id) {
        const row = this.db.prepare('SELECT data FROM events WHERE id = ?').get(id);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    admitEvent(value) {
        this.db.prepare('INSERT OR IGNORE INTO events VALUES (?, ?)').run(value.id, JSON.stringify(value));
        return this.getEvent(value.id);
    }
    getMemory(id) {
        const row = this.db.prepare('SELECT data FROM memories WHERE id = ? AND deleted = 0').get(id);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    memoriesForScopes(scopes) {
        const select = this.db.prepare('SELECT data FROM memories WHERE scope = ? AND deleted = 0 ORDER BY rowid DESC LIMIT 100');
        return [...new Set(scopes)].flatMap(scope => select.all(scope).map(row => JSON.parse(String(row.data))));
    }
    putMemory(item) {
        this.db.prepare('INSERT OR IGNORE INTO memories VALUES (?, ?, 0, ?)').run(item.id, item.scope, JSON.stringify(item));
        const saved = this.getMemory(item.id);
        if (!saved || saved.scope !== item.scope || saved.text !== item.text || saved.sourceMessageId !== item.sourceMessageId) {
            throw new BotError('MEMORY_CONFLICT', '记忆标识已用于其他内容。');
        }
        return saved;
    }
    deleteMemory(id) {
        const item = this.getMemory(id);
        if (item)
            this.db.prepare('UPDATE memories SET deleted = 1, data = ? WHERE id = ?').run(JSON.stringify({ ...item, deleted: true }), id);
    }
    putReplyContext(value) {
        const existing = this.getReplyContext(value.id);
        if (existing && (existing.platform !== value.platform || existing.accountId !== value.accountId
            || existing.chatId !== value.chatId || existing.messageId !== value.messageId)) {
            throw new BotError('REPLY_MISMATCH', '回复上下文不属于原渠道账号或聊天。');
        }
        this.db.prepare('INSERT OR IGNORE INTO reply_contexts VALUES (?, ?)').run(value.id, JSON.stringify(value));
    }
    getReplyContext(id) {
        const row = this.db.prepare('SELECT data FROM reply_contexts WHERE id = ?').get(id);
        return row ? JSON.parse(String(row.data)) : undefined;
    }
    bindBotIdentity(botId, channels) {
        this.transaction(() => {
            const row = this.db.prepare('SELECT data FROM bot_identity WHERE id = 1').get();
            const previous = row ? JSON.parse(String(row.data)) : undefined;
            if (previous && previous.botId !== botId)
                throw new BotError('BOT_MISMATCH', '数据目录已绑定其他逻辑 Bot。');
            const identities = new Map([...(previous?.channels ?? []), ...channels].map(value => [JSON.stringify([value.platform, value.accountId]), { platform: value.platform, accountId: value.accountId }]));
            this.db.prepare('INSERT OR REPLACE INTO bot_identity VALUES (1, ?)').run(JSON.stringify({ botId, channels: [...identities.values()] }));
        });
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        try {
            this.db.prepare('DELETE FROM runtime_lock WHERE owner = ?').run(this.owner);
        }
        finally {
            this.db.close();
        }
    }
}
