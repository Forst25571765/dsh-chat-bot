/** 每个键独立排队；失败不会阻塞后续工作，空闲队列及时释放。 */
export declare class KeyedQueue {
    private readonly tails;
    has(key: string): boolean;
    run<T>(key: string, operation: () => Promise<T>): Promise<T>;
}
