import { BadRequestException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { catalogBaseSkuFromInternal } from '../../common/catalog-customer.util'
import { PaginationDto } from '../../common/dto/pagination.dto'

export type OutboundListQuery = PaginationDto & {
  keyword?: string
  status?: string
  warehouseCode?: string
  customerId?: string
  destType?: string
  /** OMS 履约目的仓 id：jhb1 / jhb3 / cpt1 … */
  destWarehouse?: string
  sku?: string
  createdFrom?: string
  createdTo?: string
  appointmentFrom?: string
  appointmentTo?: string
  logisticsProduct?: string
  carrier?: string
  pickerId?: string
  needsRelabel?: string
  isProblem?: string
  batchNo?: string
  platform?: string
  appointmentStatus?: string
  problemType?: string
  exceptionType?: string
}

export const REVIEW_STATUSES = ['picked', 'reviewing']
export const RELABEL_NOT_CONFIRMED = { needsRelabel: true, relabelConfirmedAt: null }

export function outboundWorkStatus(order: { status: string; needsRelabel?: boolean; relabelConfirmedAt?: Date | null }) {
  if (REVIEW_STATUSES.includes(order.status) && order.needsRelabel && !order.relabelConfirmedAt) {
    return 'pending_relabel'
  }
  return order.status
}

export function outboundWorkStatusFilter(status: string): Prisma.OutboundOrderWhereInput {
  // Older releases stored orders awaiting relabel as picked or reviewing.
  if (status === 'pending_relabel') {
    return { OR: [
      { status },
      { status: { in: REVIEW_STATUSES }, ...RELABEL_NOT_CONFIRMED },
    ] }
  }
  if (REVIEW_STATUSES.includes(status)) {
    return { status, OR: [{ needsRelabel: false }, { relabelConfirmedAt: { not: null } }] }
  }
  return { status }
}

export type OutboundRecipientPayload = {
  name: string
  province?: string
  city: string
  postalCode: string
  phone: string
  address1: string
  address2?: string
  email?: string
}

export function normalizeRecipient(value: unknown): OutboundRecipientPayload | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const recipient = {
    name: String(raw.name || '').trim(),
    province: String(raw.province || '').trim() || undefined,
    city: String(raw.city || '').trim(),
    postalCode: String(raw.postalCode || '').trim(),
    phone: String(raw.phone || '').trim(),
    address1: String(raw.address1 || '').trim(),
    address2: String(raw.address2 || '').trim() || undefined,
    email: String(raw.email || '').trim() || undefined,
  }
  if (!recipient.name || !recipient.city || !recipient.postalCode || !recipient.phone || !recipient.address1) {
    throw new BadRequestException('一件代发缺少完整收件人姓名、城市、邮编、电话或地址')
  }
  return recipient
}

export function parseRecipient(raw: string | null | undefined): OutboundRecipientPayload | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as OutboundRecipientPayload
  } catch {
    return null
  }
}

export function idempotencyPayload(value: {
  customerCode: string
  warehouseCode?: string
  stockSource?: string
  items?: { sku: string; qty: number }[]
  preDeductTotal?: number
  recipient?: OutboundRecipientPayload | null
}) {
  const quantities=new Map<string,number>()
  for(const item of value.items||[]) {
    const sku=value.stockSource==='owned'?String(item.sku).trim():catalogBaseSkuFromInternal(String(item.sku).trim())
    quantities.set(sku,(quantities.get(sku)||0)+Math.floor(Number(item.qty)||0))
  }
  return JSON.stringify({
    customerCode: value.customerCode.trim(),
    warehouseCode: String(value.warehouseCode || 'WMS-JHB-01').trim(),
    stockSource: value.stockSource === 'owned' ? 'owned' : 'catalog',
    items: [...quantities].map(([sku,qty])=>({sku,qty})).sort((a,b)=>a.sku.localeCompare(b.sku)),
    preDeductTotal: Math.round((Number(value.preDeductTotal) || 0) * 100) / 100,
    recipient: value.recipient ? normalizeRecipient(value.recipient) : null,
  })
}

export function fmtOutboundTime(d: Date | null | undefined) {
  if (!d) return ''
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}
