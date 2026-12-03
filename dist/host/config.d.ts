/** 旧配置入口保持兼容；环境读取统一由装配层负责。 */
export { readDshBotConfig } from '../runtime/config.js';
export type { LegacyBotConfig as DshBotConfig } from '../core/config.js';
