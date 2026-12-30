export const WORK_ORDER_SERVICE_TYPES = [
  { code: 'other_service', label: '其它服务', chargeType: 'vas_other' },
  { code: 'replace_label', label: '更换标签', chargeType: 'vas_relabel' },
  { code: 'stocktake', label: '盘点', chargeType: 'vas_stocktake' },
  { code: 'inspect_sku', label: '检查SKU', chargeType: 'vas_inspect_sku' },
  { code: 'take_photo', label: '拍照', chargeType: 'vas_photo' },
  { code: 'take_video', label: '拍视频', chargeType: 'vas_video' },
  { code: 'repack_outer', label: '换产品外包装', chargeType: 'vas_repack' },
  { code: 'verify_sku', label: '核对sku', chargeType: 'vas_verify_sku' },
] as const

export type WorkOrderServiceType = (typeof WORK_ORDER_SERVICE_TYPES)[number]['code']

export const WORK_ORDER_SERVICE_LABELS: Record<WorkOrderServiceType, string> = {
  other_service: '其它服务',
  replace_label: '更换标签',
  stocktake: '盘点',
  inspect_sku: '检查SKU',
  take_photo: '拍照',
  take_video: '拍视频',
  repack_outer: '换产品外包装',
  verify_sku: '核对sku',
}

export const WORK_ORDER_CHARGE_TYPE_BY_SERVICE: Record<WorkOrderServiceType, string> = {
  other_service: 'vas_other',
  replace_label: 'vas_relabel',
  stocktake: 'vas_stocktake',
  inspect_sku: 'vas_inspect_sku',
  take_photo: 'vas_photo',
  take_video: 'vas_video',
  repack_outer: 'vas_repack',
  verify_sku: 'vas_verify_sku',
}

export const WORK_ORDER_STATUSES = [
  { code: 'pending', label: '待处理' },
  { code: 'processing', label: '处理中' },
  { code: 'completed', label: '已完成' },
  { code: 'rejected', label: '已驳回' },
  { code: 'cancelled', label: '已取消' },
] as const

export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number]['code']

export const WORK_ORDER_STATUS_LABELS: Record<WorkOrderStatus, string> = {
  pending: '待处理',
  processing: '处理中',
  completed: '已完成',
  rejected: '已驳回',
  cancelled: '已取消',
}

export const WORK_ORDER_BILLING_MODES = [
  { code: 'per_piece', label: '按件' },
  { code: 'per_sku', label: '按SKU' },
  { code: 'per_order', label: '按单' },
  { code: 'per_photo', label: '按张' },
  { code: 'per_time', label: '按次' },
  { code: 'per_duration', label: '按时长（分钟）' },
  { code: 'manual_quote', label: '人工报价' },
] as const

export type WorkOrderBillingMode = (typeof WORK_ORDER_BILLING_MODES)[number]['code']

export const WORK_ORDER_BILLING_MODE_LABELS: Record<WorkOrderBillingMode, string> = {
  per_piece: '按件',
  per_sku: '按SKU',
  per_order: '按单',
  per_photo: '按张',
  per_time: '按次',
  per_duration: '按时长（分钟）',
  manual_quote: '人工报价',
}

export const WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES: Record<WorkOrderServiceType, readonly WorkOrderBillingMode[]> = {
  other_service: ['per_piece', 'per_sku', 'per_order', 'per_time', 'manual_quote'],
  replace_label: ['per_piece', 'per_sku', 'per_order'],
  stocktake: ['per_piece', 'per_sku', 'per_order'],
  inspect_sku: ['per_piece', 'per_sku', 'per_order'],
  take_photo: ['per_photo', 'per_piece', 'per_sku', 'per_order'],
  take_video: ['per_time', 'per_duration', 'per_piece', 'per_sku', 'per_order'],
  repack_outer: ['per_piece', 'per_sku', 'per_order'],
  verify_sku: ['per_piece', 'per_sku', 'per_order'],
}

export const WORK_ORDER_LEDGER_CURRENCY = 'CNY' as const

export const WORK_ORDER_CURRENCIES = [
  { code: 'CNY', label: 'CNY（人民币 · 账本结算币种）', symbol: '¥' },
] as const

export type WorkOrderCurrency = (typeof WORK_ORDER_CURRENCIES)[number]['code']

export const WORK_ORDER_REF_TYPES = [
  { code: 'inbound', label: '入库单' },
  { code: 'outbound', label: '出库单' },
  { code: 'order', label: '订单号' },
] as const

export const WORK_ORDER_REF_TYPE_LABELS: Record<string, string> = {
  inbound: '入库单',
  outbound: '出库单',
  order: '订单号',
}

export const WORK_ORDER_STOCKTAKE_SCOPES = [
  { code: 'warehouse', label: '按仓库' },
  { code: 'location', label: '按库位' },
  { code: 'sku', label: '按SKU' },
] as const

export const WORK_ORDER_IMAGE_MAX_BYTES = 5 * 1024 * 1024 // 5MB
export const WORK_ORDER_VIDEO_MAX_BYTES = 50 * 1024 * 1024 // 50MB
export const WORK_ORDER_GENERAL_FILE_MAX_BYTES = 5 * 1024 * 1024 // 5MB

export function isWorkOrderServiceType(value: string): value is WorkOrderServiceType {
  return Object.prototype.hasOwnProperty.call(WORK_ORDER_SERVICE_LABELS, value)
}

export function isWorkOrderStatus(value: string): value is WorkOrderStatus {
  return Object.prototype.hasOwnProperty.call(WORK_ORDER_STATUS_LABELS, value)
}

export function isWorkOrderBillingMode(value: string): value is WorkOrderBillingMode {
  return Object.prototype.hasOwnProperty.call(WORK_ORDER_BILLING_MODE_LABELS, value)
}

export function workOrderServiceLabel(code?: string | null): string {
  if (!code) return '—'
  return WORK_ORDER_SERVICE_LABELS[code as WorkOrderServiceType] || code
}

export function workOrderStatusLabel(code?: string | null): string {
  if (!code) return '—'
  return WORK_ORDER_STATUS_LABELS[code as WorkOrderStatus] || code
}

export function workOrderBillingModeLabel(code?: string | null): string {
  if (!code) return '—'
  return WORK_ORDER_BILLING_MODE_LABELS[code as WorkOrderBillingMode] || code
}

export function workOrderRefTypeLabel(code?: string | null): string {
  if (!code) return ''
  return WORK_ORDER_REF_TYPE_LABELS[code] || code
}

export function workOrderCurrencySymbol(currency?: string | null): string {
  const code = String(currency || 'CNY').trim().toUpperCase()
  if (code === 'CNY') return '¥'
  if (code === 'ZAR') return 'R'
  if (code === 'USD') return '$'
  return `${code} `
}
