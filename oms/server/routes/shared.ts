import type express from 'express'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import { type AuthenticatedRequest } from '../auth.js'
import { ErpApiError } from '../erpClient.js'
import { OutboundAttachmentContentError } from '../outbound-attachment-content.util.js'

export const WEBHOOK_SECRET = String(process.env.OMS_WEBHOOK_SECRET || '').trim()

const SENSITIVE_ERROR_KEY = /(authorization|cookie|password|passwordHash|secret|token)/i
const BCRYPT_VALUE = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g
const JWT_VALUE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g

export function redactErrorString(value: string) {
  let redacted = value.replace(BCRYPT_VALUE, '[REDACTED]').replace(JWT_VALUE, '[REDACTED]')
  for (const secret of [
    process.env.OMS_INTERNAL_TOKEN,
    process.env.OMS_JWT_SECRET,
    process.env.OMS_WEBHOOK_SECRET,
  ]) {
    if (secret) redacted = redacted.split(secret).join('[REDACTED]')
  }
  return redacted
}

export function sanitizeErrorPayload(value: unknown): unknown {
  if (typeof value === 'string') return redactErrorString(value)
  if (Array.isArray(value)) return value.map(sanitizeErrorPayload)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    SENSITIVE_ERROR_KEY.test(key) ? '[REDACTED]' : sanitizeErrorPayload(nested),
  ]))
}

export function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function validWebhookSignature(rawBody: Buffer, signature: string): boolean {
  if (!WEBHOOK_SECRET) return false
  if (!signature.startsWith('sha256=')) return false
  const received = Buffer.from(signature.slice('sha256='.length), 'hex')
  const expected = Buffer.from(createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex'), 'hex')
  return received.length === expected.length && timingSafeEqual(received, expected)
}

export function authenticatedCustomerCode(req: express.Request, supplied: unknown) {
  const auth = (req as AuthenticatedRequest).auth
  return auth?.role === 'sys_admin'
    ? String(supplied || '').trim()
    : auth?.customerCode || ''
}

export function sendErpError(res: express.Response, e: unknown) {
  if (e instanceof OutboundAttachmentContentError) return res.status(400).json({ error: e.message })
  if (e instanceof ErpApiError) {
    return res.status(e.status >= 400 && e.status < 600 ? e.status : 502).json({
      error: e.message,
      erp: e.body ?? null,
    })
  }
  console.error(e)
  return res.status(500).json({ error: String(e) })
}

export function mapAnnouncementType(raw?: string): string {
  const t = String(raw || '').toLowerCase()
  if (t.includes('重要') || t === 'important') return 'important'
  if (t.includes('系统') || t === 'system') return 'system'
  return 'notice'
}

export function sanitizeOmsInboundType(type?: string | null) {
  if (type === '中转入库' || type === '退货入库' || type === '自发头程') return type
  return '自发头程'
}

export function isErpPalletInboundRecord(row: {
  inboundType?: string | null
  stockSource?: string | null
  source?: string | null
}) {
  const pallet = row.inboundType === '货盘入库' || row.stockSource === 'catalog'
  if (!pallet) return false
  return /ERP/i.test(String(row.source || ''))
}

export type OmsAsnRequestItem = {
  sku: string
  qty: number
  productName?: string
  boxNo?: number
  lengthCm?: number
  widthCm?: number
  heightCm?: number
}

export function mapOmsAsnRequest(body: {
  inboundNo?: string
  clientRequestId?: string
  expectedVersion?: string
  customerCode?: string
  warehouseCode?: string
  trackingNo?: string
  remark?: string
  source?: string
  inboundType?: string
  deliveryMethod?: string
  stockSource?: string
  referenceNo?: string
  eta?: string
  contact?: string
  contactPhone?: string
  items?: OmsAsnRequestItem[]
  attachments?: { fileName: string; contentBase64?: string; fileType?: string; url?: string }[]
}, customerCode: string) {
  const attachments = (body.attachments || []).map(a => {
    let contentBase64 = a.contentBase64
    if (!contentBase64 && a.url?.startsWith('data:')) {
      contentBase64 = a.url.split(',')[1] || ''
    }
    return {
      fileType: a.fileType || 'other',
      fileName: a.fileName,
      contentBase64: contentBase64 || '',
    }
  }).filter(a => a.fileName && a.contentBase64)

  return {
    inboundNo: body.inboundNo,
    clientRequestId: body.clientRequestId,
    expectedVersion: body.expectedVersion,
    customerCode,
    warehouseCode: body.warehouseCode || 'WMS-JHB-01',
    trackingNo: body.trackingNo,
    remark: body.remark,
    source: body.source || '客户自发',
    inboundType: sanitizeOmsInboundType(body.inboundType),
    deliveryMethod: body.deliveryMethod,
    stockSource: 'owned',
    referenceNo: body.referenceNo,
    eta: body.eta,
    contact: body.contact,
    contactPhone: body.contactPhone,
    items: body.items || [],
    attachments,
  }
}

export async function filterDeletedSnapshotRows<T extends Record<string, unknown>>(
  prisma: PrismaClient,
  entityType: string,
  rows: T[],
): Promise<T[]> {
  // Older open tabs keep sending full snapshots; a tombstone prevents deleted
  // records from being recreated while preserving other rows in each update.
  if (!Array.isArray(rows) || rows.length === 0) return rows
  const deleted = await prisma.$queryRaw<Array<{ entity_id: string }>>(Prisma.sql`
    SELECT entity_id FROM oms_snapshot_tombstone
    WHERE entity_type = ${entityType}
      AND entity_id IN (${Prisma.join(rows.map(row => String(row.id)))})
  `)
  if (deleted.length === 0) return rows
  const ids = new Set(deleted.map(row => row.entity_id))
  return rows.filter(row => !ids.has(String(row.id)))
}
