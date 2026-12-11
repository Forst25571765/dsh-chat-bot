import type { ChannelAccessPolicy, ChannelAdapter, ChannelIdentity, ReplyAddress, ReplyPolicy } from '../contracts.js'
export type { ChannelAdapter, ChannelIdentity, ReplyPolicy, ReplyAddress, Delivery } from '../contracts.js'

export interface ChannelBinding extends ChannelIdentity {
  readonly adapter: ChannelAdapter
  readonly authorization: ChannelAccessPolicy
}

export interface ReplyPolicyProvider {
  policy(message: { readonly platform: string; readonly botId: string }): ReplyPolicy
  available?(message: { readonly platform: string; readonly botId: string }): boolean
  recoverable?(message: { readonly platform: string; readonly botId: string }): boolean
  canReply?(address: ReplyAddress, signal: AbortSignal): boolean | Promise<boolean>
  canSendFiles?(message: { readonly platform: string; readonly botId: string }): boolean
}
