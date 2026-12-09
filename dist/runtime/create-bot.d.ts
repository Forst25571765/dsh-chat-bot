import { BotRuntime } from '../core/bot.js';
import { BotApplication } from '../core/application.js';
import { AuthorizationService } from '../core/authorization.js';
import { ChannelRegistry } from '../core/channels.js';
import { SessionRouter } from '../core/session-router.js';
import { type Log } from '../core/ports/logging.js';
import type { BotConfig } from '../core/config.js';
import type { ChannelAdapter } from '../core/contracts.js';
import type { ChannelBinding } from '../core/ports/channel.js';
import type { BotRepository, ReplyContextRepository } from '../core/ports/repositories.js';
import type { DshGateway } from '../core/ports/backend.js';
import type { CommandDefinition } from '../core/commands/registry.js';
import type { CommandContext } from '../core/commands/types.js';
import type { FileIngress, FileStore } from '../core/ports/files.js';
import { type DshFileBridge } from '../host/dsh-files.js';
export type { DshFileBridge } from '../host/dsh-files.js';
import { type HostSessionController, type HostWorkspaceRegistry } from '../host/dsh-host-gateway.js';
import { type HostControlContext } from '../host/interactions.js';
import { type WeixinConfig, type WeixinClient } from '../channels/weixin/index.js';
import type { ChannelDeployment } from './config.js';
export interface CreateBotOptions {
    readonly config: BotConfig;
    readonly store: BotRepository;
    readonly gateway: DshGateway;
    readonly channels: readonly ChannelBinding[];
    readonly log: Log;
    readonly commands?: readonly CommandDefinition<CommandContext>[];
    readonly fileStore?: FileStore;
}
export declare function createBot(options: CreateBotOptions): {
    application: BotApplication;
    runtime: BotRuntime;
    channels: ChannelRegistry;
    auth: AuthorizationService;
    router: SessionRouter;
    commands: import("../core/commands/registry.js").CommandRegistry<CommandContext>;
    run(signal: AbortSignal): Promise<void>;
};
export type DshBotHost = HostControlContext & {
    readonly sessionController: HostSessionController;
    readonly workspaceRegistry: HostWorkspaceRegistry;
    readonly root?: object;
    get?(name: string): unknown;
};
export type WeixinClientFactory = (config: WeixinConfig) => WeixinClient | Promise<WeixinClient>;
export type ChannelFactory = (config: ChannelDeployment, context: {
    readonly contexts: ReplyContextRepository;
    readonly files: FileIngress;
    readonly log: Log;
    readonly env: NodeJS.ProcessEnv;
}) => ChannelAdapter | Promise<ChannelAdapter>;
export declare function startDshBot(config: BotConfig, deployments: readonly ChannelDeployment[], host: DshBotHost, signal: AbortSignal, log: Log, options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly weixinClientFactory?: WeixinClientFactory;
    readonly factories?: Readonly<Record<string, ChannelFactory>>;
    readonly commands?: readonly CommandDefinition<CommandContext>[];
    readonly fileStore?: FileStore;
    readonly dshFiles?: DshFileBridge;
}): Promise<void>;
