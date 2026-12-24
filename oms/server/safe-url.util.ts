const SAFE_ATTACHMENT_URL_RE = /^(?:\/api\/|https?:\/\/|data:(?:image\/(?:png|jpeg|jpg|webp|gif)|application\/pdf|application\/octet-stream|application\/vnd\.[a-z0-9.+-]+|text\/(?:plain|csv));base64,)/i

export function isSafeAttachmentUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  if (!trimmed) return false
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false
  return SAFE_ATTACHMENT_URL_RE.test(trimmed)
}

export function sanitizeAttachmentList(raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (raw == null) return { ok: true, value: null }
  if (!Array.isArray(raw)) return { ok: false, error: '附件列表格式无效' }
  for (const item of raw) {
    if (!item || typeof item !== 'object') return { ok: false, error: '附件项格式无效' }
    const url = (item as Record<string, unknown>).url
    if (url != null && String(url).trim() !== '' && !isSafeAttachmentUrl(url)) {
      return { ok: false, error: '附件链接协议不受支持，仅允许系统附件、HTTP(S) 或图片/PDF 数据' }
    }
  }
  return { ok: true, value: raw }
}
