export const PICKING_UNIT_FEE = 2.5
export const PACK_UNIT_FEE = 1.5
export const OUTBOUND_SHIP_BASE = 35
export const RELABEL_UNIT_FEE = 1.2
export const INBOUND_LABEL_UNIT_FEE = 0.3

export const OUTBOUND_STATUSES = [
  'pending_pick',
  'picking',
  'pending_relabel',
  'picked',
  'reviewing',
  'packed',
  'shipped',
  'delivered',
  'partial_delivered',
  'delivery_failed',
  'exception',
  'cancelled',
] as const

export const OUTBOUND_STATUS_LABELS: Record<string, string> = {
  pending_pick: '待拣货',
  picking: '拣货中',
  pending_relabel: '待验货',
  picked: '待验货',
  reviewing: '验货中',
  packed: '待发货',
  shipped: '已发货',
  delivered: '已完成',
  partial_delivered: '部分签收',
  delivery_failed: '派送失败',
  exception: '异常',
  cancelled: '已取消',
}

export function outboundDisplayStatusLabel(order: {
  status: string
  reviewedAt?: Date | string | null
}): string {
  if (order.status === 'reviewing' && order.reviewedAt) return '已验货待装箱'
  return OUTBOUND_STATUS_LABELS[order.status] || order.status
}

export const POST_SHIP_STATUSES = ['shipped', 'delivered', 'partial_delivered', 'delivery_failed'] as const
export type PostShipStatus = (typeof POST_SHIP_STATUSES)[number]

export const DELIVERY_OUTCOMES = ['delivered', 'partial_delivered', 'delivery_failed'] as const
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number]

export function parseDeliveryOutcome(value?: string | null): DeliveryOutcome | null {
  const raw = String(value || 'delivered').trim()
  return (DELIVERY_OUTCOMES as readonly string[]).includes(raw) ? (raw as DeliveryOutcome) : null
}

export function isPostShipStatus(status: string): boolean {
  return (POST_SHIP_STATUSES as readonly string[]).includes(status)
}

export function canApplyDeliveryOutcome(currentStatus: string, outcome: DeliveryOutcome): boolean {
  if (currentStatus === outcome) return false
  if (currentStatus === 'shipped') return true
  if (currentStatus === 'partial_delivered') return outcome === 'delivered' || outcome === 'delivery_failed'
  if (currentStatus === 'delivery_failed') return outcome === 'delivered' || outcome === 'partial_delivered'
  return false
}

/** 箱货类型：独立字段 cargo_type 的展示文案 */
export const CARGO_TYPE_LABELS: Record<string, string> = {
  takealot_inbound: 'Takealot入仓',
  fba_transfer: 'FBA转运',
  cpt_pickup: 'CPT自提',
  dropship_sku: '一件代发SKU',
  relabel_outbound: '需换标出库',
}

export function resolveCargoType(input: {
  destType?: string | null
  needsRelabel?: boolean
  platform?: string | null
  outboundType?: string | null
}): string {
  if (input.needsRelabel) return 'relabel_outbound'
  if (input.outboundType === 'takealot' || input.platform === 'Takealot') return 'takealot_inbound'
  if (input.destType === 'fba') return 'fba_transfer'
  if (input.destType === 'cpt') return 'cpt_pickup'
  return 'dropship_sku'
}

export function cargoTypeLabel(code?: string | null): string {
  if (!code) return '—'
  return CARGO_TYPE_LABELS[code] || code
}

export const APPOINTMENT_LABELS: Record<string, string> = {
  none: '未预约',
  pending: '待预约',
  scheduled: '已预约',
  completed: '预约完成',
}

export const PICKING_PROBLEM_LABELS: Record<string, string> = {
  stock_short: '库存短缺',
  damaged: '货品破损',
  wrong_sku: 'SKU 不符',
  barcode_issue: '条码异常',
  label_missing: '标签缺失',
  other: '其他问题',
}

export const ORDER_EXCEPTION_LABELS: Record<string, string> = {
  delivery_failure: '配送失败',
  missed_booking: '错过预约',
  customer_cancelled: '客户取消',
  platform_cancelled: '平台取消',
  document_missing: '文件缺失',
  system_sync: '系统同步异常',
  other: '其他异常',
}

export const PICK_SOURCES = ['pda', 'pick_list'] as const
export type PickSource = (typeof PICK_SOURCES)[number]

export const REVIEW_SOURCES = ['pda', 'pick_list'] as const
export type ReviewSource = (typeof REVIEW_SOURCES)[number]

export const PICK_SOURCE_LABELS: Record<string, string> = {
  pda: 'PDA拣货(预留)',
  pick_list: '网页拣货',
}

export const REVIEW_SOURCE_LABELS: Record<string, string> = {
  pda: 'PDA复核(预留)',
  pick_list: '网页复核',
}

export function parseWorkDate(value?: string | null): Date | null {
  const raw = value?.trim()
  if (!raw) return null
  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw)
  if (dtMatch) {
    const date = new Date(
      Number(dtMatch[1]),
      Number(dtMatch[2]) - 1,
      Number(dtMatch[3]),
      Number(dtMatch[4]),
      Number(dtMatch[5]),
      Number(dtMatch[6] || 0),
    )
    return Number.isNaN(date.getTime()) ? null : date
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(date.getTime()) ? null : date
}

export function formatWorkDate(d: Date | null | undefined): string {
  if (!d) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const h = d.getHours()
  const min = d.getMinutes()
  if (h !== 0 || min !== 0) {
    return `${y}-${m}-${day} ${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
  }
  return `${y}-${m}-${day}`
}

export function normalizeScanCode(value?: string | null): string {
  return (value || '').trim().toUpperCase()
}

export function barcodeMatchesProduct(scan: string, product: { sku: string; barcode?: string | null }): boolean {
  const code = normalizeScanCode(scan)
  if (!code) return false
  if (normalizeScanCode(product.sku) === code) return true
  if (product.barcode && normalizeScanCode(product.barcode) === code) return true
  return false
}

export function summarizeSkus(items: Array<{ sku: string }>): string {
  if (!items.length) return '—'
  return items.length === 1 ? items[0].sku : `${items[0].sku} 等 ${items.length} SKU`
}

export function summarizeRemark(remark: string | null | undefined): string {
  const value = remark?.trim()
  if (!value) return ''
  return value.length > 40 ? `${value.slice(0, 40)}…` : value
}

export function normalizeWorkstation(value?: string | null): string | null {
  const station = String(value ?? '').trim()
  if (!station) return null
  return station.slice(0, 30)
}

export function formatPickerStationLabel(name: string, workstation?: string | null): string {
  const display = String(name || '').trim() || '—'
  const station = normalizeWorkstation(workstation)
  return station ? `${station} · ${display}` : display
}

export function outboundPickBlockedReason(order: {
  status: string
  pickerId?: bigint | number | null
}): string | null {
  if (!['pending_pick', 'picking'].includes(order.status)) return '当前状态不可拣货'
  return null
}

export function pdaPickerMismatchReason(
  pickerId: bigint | number | null | undefined,
  operatorId?: number,
): string | null {
  const assigned = Number(pickerId || 0)
  if (!assigned) return null
  if (!operatorId || assigned !== Number(operatorId)) {
    return '该出库单已分配给其他拣货员，不能扫描'
  }
  return null
}

export function pickScanNextQty(current: number, target: number, mode: 'piece' | 'carton'): number {
  if (target <= 0) return 0
  if (mode === 'carton') return target
  return Math.min(target, Math.max(0, current) + 1)
}
