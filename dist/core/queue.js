/** 每个键独立排队；失败不会阻塞后续工作，空闲队列及时释放。 */
export class KeyedQueue {
    tails = new Map();
    has(key) { return this.tails.has(key); }
    run(key, operation) {
        const previous = this.tails.get(key) ?? Promise.resolve();
        const running = previous.catch(() => undefined).then(operation);
        this.tails.set(key, running);
        void running.finally(() => {
            if (this.tails.get(key) === running)
                this.tails.delete(key);
        }).catch(() => undefined);
        return running;
    }
}
