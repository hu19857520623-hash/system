import { fetchWithAuth } from './client'
import { userFacingError } from '../utils/userFacingError'

export const WORK_ORDER_SERVICE_TYPES = [
  { code: 'other_service', label: '其它服务' },
  { code: 'replace_label', label: '更换标签' },
  { code: 'stocktake', label: '盘点' },
  { code: 'inspect_sku', label: '检查SKU' },
  { code: 'take_photo', label: '拍照' },
  { code: 'take_video', label: '拍视频' },
  { code: 'repack_outer', label: '换产品外包装' },
  { code: 'verify_sku', label: '核对sku' },
] as const

export type WorkOrderServiceType = (typeof WORK_ORDER_SERVICE_TYPES)[number]['code']

export const WORK_ORDER_STATUSES = [
  { code: 'pending', label: '待处理' },
  { code: 'processing', label: '处理中' },
  { code: 'completed', label: '已完成' },
  { code: 'rejected', label: '已驳回' },
  { code: 'cancelled', label: '已取消' },
] as const

export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number]['code']

export const WORK_ORDER_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const WORK_ORDER_VIDEO_MAX_BYTES = 50 * 1024 * 1024
export const WORK_ORDER_FILE_MAX_BYTES = 5 * 1024 * 1024

export const WORK_ORDER_REF_TYPE_LABELS: Record<string, string> = {
  inbound: '入库单',
  outbound: '出库单',
  order: '订单号',
}

export function workOrderRefTypeLabel(code?: string | null): string {
  if (!code) return ''
  return WORK_ORDER_REF_TYPE_LABELS[code] || code
}

export const WORK_ORDER_ALLOWED_FILE_EXTS = [
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt', '.zip',
] as const

export const WORK_ORDER_ALLOWED_FILE_ACCEPT = WORK_ORDER_ALLOWED_FILE_EXTS.join(',')

export function isAllowedWorkOrderFile(file: File): boolean {
  const name = String(file.name || '').toLowerCase()
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
  const mime = String(file.type || '').toLowerCase()
  return (
    (WORK_ORDER_ALLOWED_FILE_EXTS as readonly string[]).includes(ext)
    || mime.startsWith('image/')
    || mime === 'application/pdf'
  )
}

export interface WorkOrderStagedAttachment {
  token: string
  scene: 'customer_label' | 'customer_attachment'
  fileName: string
  mimeType: string
  fileSize: number
}

export const WORK_ORDER_STATUS_BADGE_CLASSES: Record<string, string> = {
  pending: 'bg-amber-100 text-amber-800',
  processing: 'bg-blue-100 text-blue-800',
  completed: 'bg-emerald-100 text-emerald-800',
  rejected: 'bg-red-100 text-red-700',
  cancelled: 'bg-slate-100 text-slate-600',
}

export function currencySymbol(currency?: string | null): string {
  const code = String(currency || 'CNY').trim().toUpperCase()
  if (code === 'CNY') return '¥'
  if (code === 'ZAR') return 'R'
  if (code === 'USD') return '$'
  return `${code} `
}

export function formatWorkOrderMoney(currency?: string | null, amount?: number | null): string {
  if (amount == null) return '—'
  return `${currencySymbol(currency)}${Number(amount).toFixed(2)}`
}

export interface WorkOrderWarehouseOption {
  warehouseCode: string
  warehouseName: string
  warehouseType?: string
}

export interface WorkOrderEstimateResult {
  templateId: number
  templateName: string
  templateVersion: number
  currency: string
  serviceType: WorkOrderServiceType
  serviceLabel: string
  billingMode: string
  billingModeLabel: string
  unitPrice: number | null
  billableQty: number
  qtySource: string
  amount: number | null
  isManualQuote: boolean
  formulaText: string
}

export interface WorkOrderSummary {
  id: number
  workOrderNo: string
  customerId: number
  customerCode: string
  customerName: string
  warehouseCode: string
  warehouseName: string
  serviceType: WorkOrderServiceType
  serviceLabel: string
  status: WorkOrderStatus
  statusLabel: string
  refType: string | null
  refNo: string | null
  primarySku: string | null
  boxNo: string | null
  relatedObject: string
  applyQty: number
  actualQty: number | null
  assigneeId: number | null
  assigneeName: string | null
  estimatedCurrency: string
  estimatedAmount: number | null
  estimatedIsManualQuote: boolean
  finalCurrency: string | null
  finalAmount: number | null
  templateVersion: number | null
  attachmentCount: number
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export interface WorkOrderAttachment {
  id: number
  scene: string
  fileName: string
  mimeType: string
  fileSize: number
  uploadedBySide: 'oms' | 'erp'
  uploadedByName: string | null
  createdAt: string
}

export interface WorkOrderFee {
  id: number
  workOrderNo: string
  serviceType: string
  serviceLabel: string
  templateId: number | null
  templateName: string | null
  templateVersion: number | null
  billingMode: string
  billingModeLabel: string
  currency: string
  unitPrice: number | null
  billableQty: number
  qtySource: string
  amount: number
  isManualQuote: boolean
  billingChargeId: number | null
  chargeNo: string | null
  remark: string
  createdAt: string
}

export interface WorkOrderLog {
  id: number
  operatorSide: 'oms' | 'erp'
  operatorName: string
  action: string
  actionLabel: string
  fromStatus: string | null
  fromStatusLabel: string
  toStatus: string | null
  toStatusLabel: string
  remark: string
  createdAt: string
}

export interface WorkOrderDetail extends WorkOrderSummary {
  readOnly: boolean
  servicePayload: Record<string, unknown>
  customerRemark: string
  resultSummary: string
  checkResult: string
  diffRemark: string
  rejectReason: string
  estimatedPricingSnapshot: WorkOrderEstimateResult | null
  templateId: number | null
  templateName: string | null
  cancelledAt: string | null
  createdByOmsUser: string | null
  items: {
    id: number
    sku: string | null
    productName: string | null
    locationCode: string | null
    boxNo: string | null
    applyQty: number
    actualQty: number | null
    remark: string
  }[]
  attachments: WorkOrderAttachment[]
  fees: WorkOrderFee[]
  logs: WorkOrderLog[]
}

async function parseJsonOrThrow<T>(res: Response): Promise<T> {
  const text = await res.text().catch(() => '')
  let json: unknown = null
  if (text) {
    try { json = JSON.parse(text) } catch { json = text }
  }
  if (!res.ok) {
    const rawMsg =
      typeof json === 'object' && json && 'error' in json
        ? String((json as { error: unknown }).error)
        : typeof json === 'object' && json && 'message' in json
          ? String((json as { message: unknown }).message)
          : text || res.statusText
    throw new Error(userFacingError(rawMsg || '请求失败'))
  }
  return json as T
}

export async function getWorkOrderOptions(customerCode?: string) {
  const qs = customerCode ? `?customerCode=${encodeURIComponent(customerCode)}` : ''
  const res = await fetchWithAuth(`/api/work-orders/options${qs}`)
  return parseJsonOrThrow<{
    warehouses: WorkOrderWarehouseOption[]
    serviceTypes: typeof WORK_ORDER_SERVICE_TYPES
    statuses: typeof WORK_ORDER_STATUSES
  }>(res)
}

export async function estimateWorkOrder(body: {
  customerCode?: string
  warehouseCode: string
  serviceType: string
  applyQty?: number
  skuCount?: number
  durationMinutes?: number
}) {
  const res = await fetchWithAuth('/api/work-orders/estimate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseJsonOrThrow<WorkOrderEstimateResult>(res)
}

export async function listWorkOrders(params: {
  customerCode?: string
  workOrderNo?: string
  serviceType?: string
  status?: string
  warehouseCode?: string
  refOrSku?: string
  dateFrom?: string
  dateTo?: string
  page?: number
  pageSize?: number
}) {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      sp.set(k, String(v).trim())
    }
  }
  const qs = sp.toString()
  const res = await fetchWithAuth(`/api/work-orders${qs ? `?${qs}` : ''}`)
  return parseJsonOrThrow<{
    items: WorkOrderSummary[]
    total: number
    page: number
    pageSize: number
  }>(res)
}

export async function createWorkOrder(body: Record<string, unknown>) {
  const res = await fetchWithAuth('/api/work-orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseJsonOrThrow<WorkOrderDetail>(res)
}

export async function getWorkOrderDetail(workOrderNo: string, customerCode?: string) {
  const qs = customerCode ? `?customerCode=${encodeURIComponent(customerCode)}` : ''
  const res = await fetchWithAuth(`/api/work-orders/${encodeURIComponent(workOrderNo)}${qs}`)
  return parseJsonOrThrow<WorkOrderDetail>(res)
}

export async function cancelWorkOrder(workOrderNo: string, body: { customerCode?: string; remark?: string }) {
  const res = await fetchWithAuth(`/api/work-orders/${encodeURIComponent(workOrderNo)}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseJsonOrThrow<WorkOrderDetail>(res)
}

export async function uploadWorkOrderTempAttachment(
  scene: 'customer_label' | 'customer_attachment',
  file: File,
  customerCode?: string,
) {
  const sp = new URLSearchParams({ scene })
  if (customerCode) sp.set('customerCode', customerCode)
  const fd = new FormData()
  fd.append('file', file)
  const res = await fetchWithAuth(
    `/api/work-orders/temp-attachments?${sp.toString()}`,
    { method: 'POST', body: fd },
  )
  return parseJsonOrThrow<WorkOrderStagedAttachment>(res)
}

export async function uploadWorkOrderAttachment(
  workOrderNo: string,
  scene: 'customer_label' | 'customer_attachment',
  file: File,
  customerCode?: string,
) {
  const sp = new URLSearchParams({ scene })
  if (customerCode) sp.set('customerCode', customerCode)
  const fd = new FormData()
  fd.append('file', file)
  const res = await fetchWithAuth(
    `/api/work-orders/${encodeURIComponent(workOrderNo)}/attachments?${sp.toString()}`,
    { method: 'POST', body: fd },
  )
  return parseJsonOrThrow<WorkOrderAttachment>(res)
}

export async function fetchWorkOrderAttachmentBlob(
  workOrderNo: string,
  attachmentId: number,
  options: { customerCode?: string; download?: boolean } = {},
) {
  const sp = new URLSearchParams()
  if (options.customerCode) sp.set('customerCode', options.customerCode)
  if (options.download) sp.set('download', '1')
  const qs = sp.toString()
  const res = await fetchWithAuth(
    `/api/work-orders/${encodeURIComponent(workOrderNo)}/attachments/${attachmentId}${qs ? `?${qs}` : ''}`,
  )
  if (!res.ok) {
    await parseJsonOrThrow(res)
  }
  return res.blob()
}
