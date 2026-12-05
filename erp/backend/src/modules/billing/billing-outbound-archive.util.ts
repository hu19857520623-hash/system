import { ConflictException } from '@nestjs/common'
import type { Prisma } from '@prisma/client'

export const OUTBOUND_BILLING_ARCHIVE = {
  module: 'billing',
  action: 'outbound_billing_archive',
  targetType: 'outbound_order',
} as const

const shippedStatuses = new Set(['shipped', 'delivered', 'partial_delivered', 'delivery_failed', 'exception'])

type ArchiveDb = Pick<Prisma.TransactionClient, 'operationLog'>
type ArchiveRow = { targetId: string | null; detail: Prisma.JsonValue }
type ArchiveDetail = {
  version: 1
  outboundId: string
  customerId: string
  status: string
  createdAt: string
  shippedAt: string
  preDeductCents: number
}

export function isShippedForBilling(order: { status: string; shippedAt: Date | null }) {
  return Boolean(order.shippedAt) && shippedStatuses.has(order.status)
}

export function outboundBillingArchiveData(order: {
  id: bigint; customerId: bigint; outboundNo: string; status: string; createdAt: Date; shippedAt: Date
}, preDeductCents: number) {
  const detail: ArchiveDetail = {
    version: 1,
    outboundId: String(order.id),
    customerId: String(order.customerId),
    status: order.status,
    createdAt: order.createdAt.toISOString(),
    shippedAt: order.shippedAt.toISOString(),
    preDeductCents,
  }
  parseArchive({ targetId: order.outboundNo, detail })
  return { ...OUTBOUND_BILLING_ARCHIVE, targetId: order.outboundNo, detail }
}

function parseArchive(row: ArchiveRow) {
  const detail = row.detail as Partial<ArchiveDetail> | null
  const invalid = () => new ConflictException('出库账务归档无法核对，请核对归档与原支付凭据')
  if (!row.targetId || detail?.version !== 1 || typeof detail.outboundId !== 'string' ||
      !/^[1-9]\d{0,18}$/.test(detail.outboundId) || typeof detail.customerId !== 'string' ||
      !/^[1-9]\d{0,18}$/.test(detail.customerId) || typeof detail.status !== 'string' ||
      typeof detail.createdAt !== 'string' || typeof detail.shippedAt !== 'string' ||
      typeof detail.preDeductCents !== 'number' || !Number.isSafeInteger(detail.preDeductCents) || detail.preDeductCents < 0) {
    throw invalid()
  }
  const createdAt = new Date(detail.createdAt), shippedAt = new Date(detail.shippedAt)
  if (!Number.isFinite(createdAt.getTime()) || !Number.isFinite(shippedAt.getTime()) || !isShippedForBilling({ status: detail.status, shippedAt })) {
    throw invalid()
  }
  return {
    id: BigInt(detail.outboundId),
    customerId: BigInt(detail.customerId),
    outboundNo: row.targetId,
    status: detail.status,
    createdAt,
    shippedAt,
    preDeductCents: detail.preDeductCents,
  }
}

export async function archivedBillingOutbounds(db: ArchiveDb, customerId: bigint, refs: string[], live: { id: bigint; outboundNo: string }[]) {
  if (!refs.length) return []
  const rows = await db.operationLog.findMany({
    where: { ...OUTBOUND_BILLING_ARCHIVE, targetId: { in: refs } },
    select: { targetId: true, detail: true },
  })
  const archived = rows.map(parseArchive)
  if (new Set(archived.map(order => order.outboundNo)).size !== archived.length) {
    throw new ConflictException('同一出库单存在多份账务归档，请先核对')
  }
  if (archived.some(order => order.customerId !== customerId)) {
    throw new ConflictException('出库费用与账务归档的客户不一致，请先核对')
  }
  const liveIds = new Map(live.map(order => [order.outboundNo, order.id]))
  if (archived.some(order => liveIds.has(order.outboundNo) && liveIds.get(order.outboundNo) !== order.id)) {
    throw new ConflictException('出库单号与账务归档冲突，请先核对')
  }
  return archived.filter(order => !liveIds.has(order.outboundNo))
}

export async function archivedBillingOutboundById(db: ArchiveDb, id: bigint) {
  const rows = await db.operationLog.findMany({
    where: { ...OUTBOUND_BILLING_ARCHIVE, detail: { path: '$.outboundId', equals: String(id) } },
    select: { targetId: true, detail: true },
    take: 2,
  })
  if (rows.length > 1) throw new ConflictException('同一出库单存在多份账务归档，请先核对')
  return rows[0] ? parseArchive(rows[0]) : null
}
