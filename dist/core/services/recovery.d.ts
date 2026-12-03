import type { ChannelAdapter } from '../contracts.js';
import type { ServiceDependencies } from './context.js';
import type { DeliveryService } from './delivery.js';
export declare class RecoveryService {
    private readonly options;
    private readonly delivery;
    private recovery?;
    constructor(options: ServiceDependencies, delivery: DeliveryService);
    recoverOnce(channel: ChannelAdapter, signal: AbortSignal): Promise<void>;
    startRecovery(channel: ChannelAdapter, signal: AbortSignal): Promise<void>;
}
