import type { QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { IncomingAttachment } from '../../core/ports/files.js';
export declare function qqDocuments(event: QQBotInboundMessage): IncomingAttachment[];
