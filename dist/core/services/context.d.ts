import type { BotConfig } from '../config.js';
import type { ChatMessage } from '../contracts.js';
import type { AuthorizationService } from '../authorization.js';
import type { SessionRouter } from '../session-router.js';
import type { BackendGateway } from '../ports/backend.js';
import type { BotRepository } from '../ports/repositories.js';
import type { Log } from '../ports/logging.js';
import type { ReplyPolicyProvider } from '../ports/channel.js';
import type { FileStore } from '../ports/files.js';
export interface ServiceDependencies {
    readonly config: BotConfig;
    readonly auth: AuthorizationService;
    readonly router: SessionRouter;
    readonly gateway: BackendGateway;
    readonly store: BotRepository;
    readonly log: Log;
    readonly replies: ReplyPolicyProvider;
    readonly fileStore?: FileStore;
    commandAllowed?(message: ChatMessage, id: string): boolean;
    commandLink(id: string, args?: string): string;
}
