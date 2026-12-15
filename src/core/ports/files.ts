import type { ChatMessage } from '../contracts.js'

/** 文件权限需显式配置，不随基础聊天权限授予。 */
export const filePermissions = Object.freeze(['file.read', 'file.write', 'file.send', 'file.delete'] as const)

/** 通用消息只携带托管文件 ID，不携带下载 URL、凭据或本机路径。 */
export interface FileRef { readonly id: string }

export interface FileDescriptor extends FileRef {
  readonly name: string
  readonly mediaType: string
  readonly sizeBytes: number
}

export interface FileScope {
  readonly botId: string
  readonly workspaceId: string
  readonly platform: string
  readonly accountId: string
  readonly chatType: 'direct' | 'group'
  readonly chatId: string
  readonly threadId?: string
  readonly ownerId: string
}

export type FileOrigin =
  | { readonly kind: 'incoming'; readonly messageId: string }
  | { readonly kind: 'generated'; readonly requestId: string }

export interface StoredFile extends FileDescriptor {
  readonly scope: FileScope
  readonly origin: FileOrigin
  readonly createdAt: number
  readonly expiresAt?: number
}

export interface IncomingFile {
  /** 平台附件的稳定标识，用于重复接收时复用同一个托管 ID。 */
  readonly sourceId: string
  readonly name: string
  readonly mediaType: string
  readonly sizeBytes?: number
}

/** 入站投递持有的临时读取能力，只在消息通过鉴权并进入队列后使用。 */
export interface IncomingAttachment extends IncomingFile {
  open(signal: AbortSignal): AsyncIterable<Uint8Array>
}

export interface FileWriteRequest extends IncomingFile {
  readonly idempotencyKey: string
  readonly scope: FileScope
  readonly origin: FileOrigin
  readonly content: AsyncIterable<Uint8Array>
}

/** 实现负责私有持久化、实际格式及长度校验和失败时清理；put 必须按幂等键去重。
 * get 返回可信元数据，open 只打开托管 ID；不得把调用者输入直接当 URL 或路径。
 * 同一 ID 的内容、文件描述及归属不可变；失效信息可以更新。
 * 文件及元数据须跨重启保存，失效/删除后 get 返回 undefined 或过期记录。
 */
export interface FileStore {
  get(id: string, signal: AbortSignal): Promise<StoredFile | undefined>
  put(request: FileWriteRequest, signal: AbortSignal): Promise<StoredFile>
  open(id: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>
  delete(id: string, signal: AbortSignal): Promise<void>
}

/** 平台先构造消息身份，再交给此入口；content 应按需读取，授权前不下载。 */
export interface FileIngress {
  receive(message: ChatMessage, file: IncomingFile, content: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<FileRef>
}

/** 仅在通过当前授权后创建，字节流不进入任务、outbox 或模型提示。 */
export interface FileTransfer {
  readonly file: FileDescriptor
  /** 渠道分步上传、发送时，在每次向平台发送文件前重新核验。 */
  validate?(signal: AbortSignal): Promise<void>
  open(signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>
}

export interface FilePolicy {
  readonly maxFiles?: number
  readonly maxFileBytes?: number
  readonly maxTotalBytes?: number
  readonly allowedMediaTypes?: readonly string[]
}

export interface BackendFileSupport {
  readonly input: boolean
  readonly output: boolean
  readonly acceptedMediaTypes?: readonly string[]
  readonly readOnDemand?: true
}

export function sameFileRefs(left: readonly FileRef[] = [], right: readonly FileRef[] = []): boolean {
  return left.length === right.length && left.every((file, index) => file.id === right[index]?.id)
}
