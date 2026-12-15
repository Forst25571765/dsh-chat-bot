import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { buffer } from 'node:stream/consumers'
import { BotError } from '../../core/errors.js'
import type { FileTransfer, IncomingAttachment } from '../../core/ports/files.js'
import type { IlinkApi, IlinkInboundAttachment } from './ilink.js'
import { normalizeBaseUrl } from './ilink.js'

export const DEFAULT_ILINK_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'

const cdnDomains = ['weixin.qq.com', 'qq.com', 'qpic.cn', 'gtimg.cn', 'gtimg.com']
const mediaTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif'],
  ['doc', 'application/msword'], ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['pdf', 'application/pdf'], ['txt', 'text/plain'], ['md', 'text/markdown'], ['markdown', 'text/markdown'],
  ['csv', 'text/csv'], ['json', 'application/json'], ['xml', 'application/xml'], ['html', 'text/html'],
])

/** 兼容 iLink 三种 AES-128 密钥编码：32 位十六进制、Base64(16B) 与 Base64(32位十六进制)。 */
export function parseAesKey(raw: string): Buffer {
  const trimmed = raw.trim()
  if (/^[0-9a-fA-F]{32}$/u.test(trimmed)) return Buffer.from(trimmed, 'hex')
  const decoded = Buffer.from(trimmed, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32) {
    const ascii = decoded.toString('ascii')
    if (/^[0-9a-fA-F]{32}$/u.test(ascii)) return Buffer.from(ascii, 'hex')
  }
  throw new BotError('WEIXIN_MEDIA_KEY', '微信附件解密密钥格式不合法。')
}

/** 对 CDN 密文流执行 AES-128-ECB（PKCS#7）流式解密。 */
export async function* decryptAes128EcbStream(
  source: AsyncIterable<Uint8Array>,
  key: Buffer,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  try {
    for await (const chunk of source) {
      signal.throwIfAborted()
      const plain = decipher.update(chunk)
      if (plain.length) yield plain
    }
    signal.throwIfAborted()
    const tail = decipher.final()
    if (tail.length) yield tail
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof BotError) throw error
    throw new BotError('WEIXIN_MEDIA_DECRYPT', '微信附件解密失败，请重新发送原文件。')
  }
}

function isAllowedHost(hostname: string): boolean {
  return cdnDomains.some(domain => hostname === domain || hostname.endsWith('.' + domain))
}

/** iLink 文件上传只把密文发给 CDN，Bot 令牌和上下文只交给 iLink。 */
export async function uploadFile(file: FileTransfer, toUserId: string, api: Pick<IlinkApi, 'getUploadUrl'>,
  signal: AbortSignal, cdn = DEFAULT_ILINK_CDN_BASE_URL, send = fetch) {
  const raw = await buffer(await file.open(signal))
  signal.throwIfAborted()
  const key = randomBytes(16)
  const aesKeyHex = key.toString('hex')
  const filekey = randomBytes(16).toString('hex')
  const cipher = createCipheriv('aes-128-ecb', key, null)
  const encrypted = Buffer.concat([cipher.update(raw), cipher.final()])
  const { fullUrl, param } = await api.getUploadUrl({ filekey, to_user_id: toUserId, aeskey: aesKeyHex,
    rawsize: raw.length, rawfilemd5: createHash('md5').update(raw).digest('hex'), filesize: encrypted.length }, signal)
  if (!fullUrl && !param) throw new BotError('WEIXIN_UPLOAD_URL', '微信未返回上传地址。')
  const url = resolveCdnUrl(fullUrl || normalizeBaseUrl(cdn)
    + '/upload?encrypted_query_param=' + encodeURIComponent(param!) + '&filekey=' + filekey, cdn)
  await file.validate?.(signal)
  signal.throwIfAborted()
  const response = await send(url, { method: 'POST', redirect: 'error', body: encrypted,
    headers: { 'Content-Type': 'application/octet-stream' }, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) })
  const downloadParam = response.headers.get('x-encrypted-param')
  await response.body?.cancel()
  if (response.status !== 200 || !downloadParam) throw new BotError('WEIXIN_UPLOAD', '微信文件上传失败或没有返回下载凭据。')
  return { name: file.file.name, rawSize: raw.length, downloadParam, aesKeyHex }
}

function resolveCdnUrl(value: string, cdnBaseURL: string, base?: URL): URL {
  const configuredBase = new URL(normalizeBaseUrl(cdnBaseURL))
  let url: URL
  try { url = new URL(value, base) }
  catch { throw new BotError('WEIXIN_MEDIA_URL', '微信附件下载地址不合法。') }
  if (url.username || url.password || (url.origin !== configuredBase.origin
    && (url.protocol !== 'https:' || url.port || !isAllowedHost(url.hostname)))) {
    throw new BotError('WEIXIN_MEDIA_URL', '微信附件地址不受信任。')
  }
  return url
}

export function resolveCdnDownloadUrl(
  media: { readonly fullUrl?: string; readonly encryptQueryParam?: string },
  cdnBaseURL = DEFAULT_ILINK_CDN_BASE_URL,
  base?: URL,
): URL {
  const full = media.fullUrl?.trim()
  if (full) return resolveCdnUrl(full, cdnBaseURL, base)
  const param = media.encryptQueryParam?.trim()
  if (param) {
    return resolveCdnUrl(`${normalizeBaseUrl(cdnBaseURL)}/download?encrypted_query_param=${encodeURIComponent(param)}`, cdnBaseURL)
  }
  throw new BotError('WEIXIN_MEDIA_URL', '微信附件缺少下载地址。')
}

export async function* downloadWeixinMedia(
  media: { readonly fullUrl?: string; readonly encryptQueryParam?: string; readonly aesKey?: string },
  options: { readonly cdnBaseURL?: string; readonly fetch?: typeof fetch; readonly signal: AbortSignal },
): AsyncGenerator<Uint8Array> {
  const key = media.aesKey ? parseAesKey(media.aesKey) : undefined
  const send = options.fetch ?? fetch
  const cdnBaseURL = options.cdnBaseURL ?? DEFAULT_ILINK_CDN_BASE_URL
  let url = resolveCdnDownloadUrl(media, cdnBaseURL)
  let body: ReadableStream<Uint8Array> | undefined
  try {
    for (let redirects = 0; redirects <= 3; redirects++) {
      const response = await send(url, {
        signal: options.signal, redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
      })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel()
        const location = response.headers.get('location') ?? ''
        url = resolveCdnDownloadUrl({ fullUrl: location }, cdnBaseURL, url)
        continue
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new BotError('WEIXIN_MEDIA_DOWNLOAD', '微信附件下载失败或链接已过期，请重新发送原文件。')
      }
      body = response.body
      break
    }
  } catch (error) {
    options.signal.throwIfAborted()
    if (error instanceof BotError) throw error
    throw new BotError('WEIXIN_MEDIA_DOWNLOAD', '微信附件下载失败或链接已过期，请重新发送原文件。')
  }
  if (!body) throw new BotError('WEIXIN_MEDIA_DOWNLOAD', '微信附件下载重定向次数过多。')
  try {
    if (key) {
      yield* decryptAes128EcbStream(body, key, options.signal)
    } else {
      for await (const chunk of body) {
        options.signal.throwIfAborted()
        yield chunk
      }
    }
  } catch (error) {
    await body.cancel().catch(() => undefined)
    options.signal.throwIfAborted()
    if (error instanceof BotError) throw error
    throw new BotError('WEIXIN_MEDIA_DOWNLOAD', '微信附件读取失败，请重新发送原文件。')
  }
}

function sanitizeFileName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[/\\\u0000-\u001f\u007f]/gu, '_').trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  const chars = Array.from(cleaned)
  return chars.length > 200 ? chars.slice(0, 200).join('') : cleaned
}

function inferMediaType(kind: 'image' | 'file', fileName: string): string {
  const extension = /\.([^.]+)$/u.exec(fileName)?.[1]?.toLowerCase()
  const matched = extension ? mediaTypes.get(extension) : undefined
  if (kind === 'image') return matched?.startsWith('image/') ? matched : 'image/jpeg'
  return matched ?? 'application/octet-stream'
}

/** 转为延迟下载并解密的入站附件，鉴权前不请求 CDN；不填 sizeBytes 以免密文/明文长度差异误判。 */
export function toIncomingAttachments(
  attachments: readonly IlinkInboundAttachment[],
  options: { readonly cdnBaseURL?: string; readonly fetch?: typeof fetch } = {},
): IncomingAttachment[] {
  return attachments.map((item, index) => {
    const fallback = item.kind === 'image' ? `image-${index + 1}.jpg` : `file-${index + 1}.bin`
    const name = sanitizeFileName(item.fileName, fallback)
    const mediaType = inferMediaType(item.kind, name)
    return {
      sourceId: item.sourceId,
      name,
      mediaType,
      open: signal => downloadWeixinMedia(item, { cdnBaseURL: options.cdnBaseURL, fetch: options.fetch, signal }),
    }
  })
}
