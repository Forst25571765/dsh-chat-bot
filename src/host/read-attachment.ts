import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BotError } from '../core/errors.js'
import type { FileService } from '../core/services/files.js'
import type { HostAccess } from './access.js'
import { attachmentReadTool } from './dsh-files.js'
import { object } from './dsh-host-gateway.js'
import type { HostAgent } from './interactions.js'

const charactersPerRead = 4000

export interface AttachmentToolRegistry {
  register(definition: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
    readonly output: { readonly schema: { readonly type: 'string' };
      render(args: unknown, value: string): { type: 'text'; text: string }[] }
    execute(args: unknown, context: { readonly agent?: HostAgent; readonly signal: AbortSignal }): Promise<string>
  }, options: { when(context: { readonly agent: HostAgent }): boolean }): () => void
}

function textWindow(text: string, offset: number): string {
  let position = 0
  let excerpt = ''
  for (const character of text) {
    if (position >= offset + charactersPerRead) return `${excerpt}\n\n本次已达到返回长度上限，可继续读取 offset=${position}。`
    if (position >= offset) excerpt += character
    position++
  }
  if (position <= offset && offset > 0) throw new BotError('FILE_OFFSET', '读取位置已超过正文。')
  return excerpt
}

async function pdfPage(bytes: Buffer, pageNumber: number, signal: AbortSignal) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  signal.throwIfAborted()
  const assets = fileURLToPath(new URL('../../', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))).split(sep).join('/')
  const loading = getDocument({ data: Uint8Array.from(bytes), stopAtErrors: true,
    cMapUrl: `${assets}cmaps/`, standardFontDataUrl: `${assets}standard_fonts/` })
  let disposal: Promise<void> | undefined
  const close = () => disposal ??= loading.destroy()
  const abort = () => { void close().catch(() => undefined) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const document = await loading.promise
    signal.throwIfAborted()
    if (pageNumber > document.numPages) throw new BotError('FILE_PAGE', `该 PDF 共 ${document.numPages} 页，请指定有效页码。`)
    const page = await document.getPage(pageNumber)
    const { items } = await page.getTextContent()
    signal.throwIfAborted()
    const text = items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('').trim()
    if (!text) throw new BotError('FILE_NO_TEXT', `PDF 第 ${pageNumber} 页未提取到文字，扫描页需要文字识别。`)
    return { text, title: `第 ${pageNumber} / ${document.numPages} 页` }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof BotError) throw error
    if (error instanceof Error && error.name === 'PasswordException') throw new BotError('FILE_ENCRYPTED', 'PDF 需要密码，请上传已解锁的版本。')
    throw new BotError('FILE_INVALID', '无法解析该 PDF，请检查文件后重新上传。')
  } finally {
    signal.removeEventListener('abort', abort)
    await close().catch(() => undefined)
  }
}

function plainText(bytes: Buffer, page: number) {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new BotError('FILE_INPUT_UNAVAILABLE', '当前附件工具只能读取 UTF-8 文本和有文字层的 PDF。') }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
    throw new BotError('FILE_INPUT_UNAVAILABLE', '当前附件工具只能读取 UTF-8 文本和有文字层的 PDF。')
  }
  if (page !== 1) throw new BotError('FILE_PAGE', '文本附件没有页码，请使用 offset 继续读取。')
  if (!text.trim()) throw new BotError('FILE_NO_TEXT', '附件没有可读取的文字。')
  return { text, title: 'UTF-8 文本' }
}

export function registerAttachmentReader(tools: AttachmentToolRegistry, access: HostAccess, files: Pick<FileService, 'open'>,
  native?: { readText(id: string, signal: AbortSignal): Promise<string> }): () => void {
  return tools.register({
    name: attachmentReadTool,
    description: '只读当前任务的一个授权附件。使用附件清单里的 fileId。PDF 可指定页码，长内容按返回的 offset 继续读。',
    parameters: { type: 'object', properties: { fileId: { type: 'string' }, page: { type: 'integer', minimum: 1 },
      offset: { type: 'integer', minimum: 0 } }, required: ['fileId'], additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(args, { agent, signal }) {
      const { fileId, page = 1, offset = 0 } = object(args)
      if (typeof fileId !== 'string' || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1
        || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        throw new BotError('FILE_READ_ARGS', '请提供附件 ID、有效页码和读取位置。')
      }
      const { task, file } = access.attachment(agent, fileId)
      const chunks: Buffer[] = []
      try {
        for await (const chunk of await files.open(task.message, file, signal)) chunks.push(Buffer.from(chunk))
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof BotError) throw error
        throw new BotError('FILE_READ_FAILED', '附件读取失败，请重新上传。')
      }
      const bytes = Buffer.concat(chunks)
      const pdf = bytes.subarray(0, 1024).includes('%PDF-') || file.mediaType === 'application/pdf'
      let content
      if (pdf) content = await pdfPage(bytes, page, signal)
      else if (native) {
        if (page !== 1) throw new BotError('FILE_PAGE', '文本附件没有页码，请使用 offset 继续读取。')
        const text = await native.readText(fileId, signal)
        if (!text.trim()) throw new BotError('FILE_NO_TEXT', '附件没有可读取的文字。')
        content = { text, title: 'DSH 文本读取' }
      } else content = plainText(bytes, page)
      signal.throwIfAborted()
      if (access.attachment(agent, fileId).task.requestId !== task.requestId) {
        throw new BotError('FILE_ACCESS_DENIED', '附件任务已变化，无法返回内容。')
      }
      return `附件 ${JSON.stringify(file.name)}（${content.title}）\n${textWindow(content.text, offset)}`
    },
  }, { when: ({ agent }) => access.isAttachmentSession(agent) })
}
