import type { HostAgent } from './interactions.js';
/** DSH 文本结果工具的公共注册接口。 */
export interface TextToolRegistry {
    register(definition: {
        readonly name: string;
        readonly description: string;
        readonly parameters: Record<string, unknown>;
        readonly output: {
            readonly schema: {
                readonly type: 'string';
            };
            render(args: unknown, value: string): {
                type: 'text';
                text: string;
            }[];
        };
        execute(args: unknown, context: {
            readonly agent?: HostAgent;
            readonly signal: AbortSignal;
        }): Promise<string>;
    }, options: {
        when(context: {
            readonly agent: HostAgent;
        }): boolean;
    }): () => void;
}
