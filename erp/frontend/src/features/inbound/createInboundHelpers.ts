import { displaySku } from '@erp/shared/sku-display'
import { getInboundStatusMeta } from '@/constants/index.js'

export interface InboundLine {
  sku: string
  productName: string
  spec: string
  /** 入库箱数 × 每箱数量，提交前由 syncLinePackQty 写入 expectedQty */
  cartonCount: number
  qtyPerCarton: number
  expectedQty: number
  unitPrice: number
  productId: number
  remark: string
  lengthCm: number
  widthCm: number
  heightCm: number
  weightKg: number
  maxAvailable: number
}

export interface CartonForm {
  boxCode: string
  lengthCm: number
  widthCm: number
  heightCm: number
  grossWeightKg: number
  remark: string
  items: { sku: string; qty: number }[]
}

export interface WhSku {
  sku: string
  productName: string
  spec: string
  productId: number
  available: number
  lengthCm: number
  widthCm: number
  heightCm: number
  weightKg: number
}

export interface DraftRow {
  id: string
  supplier: string
  sku: string
  qty: number
  savedAt: string
  _form: ReturnType<typeof emptyCreateInboundForm>
}

export function numDim(v: unknown): number {
  if (v == null || v === '') return 0
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export function extractProductDims(p: {
  lengthCm?: unknown
  widthCm?: unknown
  heightCm?: unknown
  weightKg?: unknown
  measuredLengthCm?: unknown
  measuredWidthCm?: unknown
  measuredHeightCm?: unknown
  measuredWeightKg?: unknown
}) {
  return {
    lengthCm: numDim(p.measuredLengthCm ?? p.lengthCm),
    widthCm: numDim(p.measuredWidthCm ?? p.widthCm),
    heightCm: numDim(p.measuredHeightCm ?? p.heightCm),
    weightKg: numDim(p.measuredWeightKg ?? p.weightKg),
  }
}

export function skuOptionLabel(s: WhSku) {
  const name = s.productName ? ` · ${s.productName}` : ''
  return `${displaySku(s)}${name} · 可发 ${s.available}`
}

export function parseInboundMeta(remark?: string) {
  const raw = remark || ''
  const warehouseNo = raw.match(/入仓:([^\s]+)/)?.[1] || ''
  const arrival = raw.match(/到货:(\d{4}-\d{2}-\d{2})/)?.[1] || ''
  const seaMatch = raw.match(/海运:(LCL|FCL)\/([0-9.]+)/i)
  const seaFreight = seaMatch && Number(seaMatch[2]) > 0
    ? { mode: seaMatch[1].toUpperCase() === 'FCL' ? 'fcl' as const : 'lcl' as const, total: Number(seaMatch[2]) }
    : null
  const userRemark = raw
    .replace(/\[.*?\]/g, '')
    .replace(/入仓:[^\s]+/g, '')
    .replace(/到货:\d{4}-\d{2}-\d{2}/g, '')
    .replace(/海运:[^\s]+/g, '')
    .replace(/承运:[^\s]+/g, '')
    .replace(/运单:[^\s]+/g, '')
    .trim()
  return { warehouseNo, arrival, userRemark: userRemark || '—', seaFreight }
}

export function emptyInboundLine(): InboundLine {
  return {
    sku: '', productName: '', spec: '', cartonCount: 1, qtyPerCarton: 1, expectedQty: 1, unitPrice: 0,
    productId: 0, remark: '', lengthCm: 0, widthCm: 0, heightCm: 0, weightKg: 0, maxAvailable: 0,
  }
}

export function emptyCreateInboundForm() {
  return {
    inboundNo: '',
    logisticsWhCode: '',
    destWarehouseCode: '',
    plannedDate: '',
    warehouseNo: '',
    remark: '',
    seaFreightMode: 'lcl' as 'lcl' | 'fcl',
    seaFreightAmounts: { lcl: '', fcl: '' },
    lines: [] as InboundLine[],
    cartons: [] as CartonForm[],
    attachments: [] as { id?: number; fileName: string }[],
  }
}

export function mapDraftRow(d: any): DraftRow {
  const form = d._form || d.formData || {}
  const lines = form.lines || []
  const skuLabel = lines.length === 1
    ? lines[0]?.sku
    : lines.length ? `${lines[0]?.sku || '—'} 等 ${lines.length} SKU` : '—'
  return {
    id: d.id || d.draftNo,
    supplier: '—',
    sku: skuLabel || '—',
    qty: lines.reduce((s: number, l: InboundLine) => s + lineTotalQty(l), 0),
    savedAt: d.savedAt ? new Date(d.savedAt).toLocaleString('zh-CN') : '—',
    _form: form,
  }
}

export function lineTotalQty(line: Pick<InboundLine, 'cartonCount' | 'qtyPerCarton' | 'expectedQty'>) {
  const cartons = Math.max(0, Number(line.cartonCount) || 0)
  const per = Math.max(0, Number(line.qtyPerCarton) || 0)
  if (cartons > 0 && per > 0) return cartons * per
  return Math.max(0, Number(line.expectedQty) || 0)
}

export function syncLinePackQty(line: InboundLine) {
  line.cartonCount = Math.max(1, Math.floor(Number(line.cartonCount) || 1))
  line.qtyPerCarton = Math.max(1, Math.floor(Number(line.qtyPerCarton) || 1))
  line.expectedQty = line.cartonCount * line.qtyPerCarton
}

export function normalizeInboundLine(line: InboundLine) {
  if (!line.cartonCount && !line.qtyPerCarton) {
    const total = Math.max(1, Number(line.expectedQty) || 1)
    line.cartonCount = 1
    line.qtyPerCarton = total
  }
  syncLinePackQty(line)
}

export function formatCubic(l: number, w: number, h: number) {
  if (!l || !w || !h) return '—'
  return `${l}×${w}×${h}`
}

export function formatMoney(n: number) {
  return `¥ ${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function inboundNumericId(row: any): number | null {
  const id = Number(row?._raw?.id ?? row?.id)
  return Number.isFinite(id) && id > 0 ? id : null
}

const RECEIVING_STARTED_STATUSES = new Set([
  'receiving',
  'pending_putaway',
  'completed',
  'confirmed',
  'exception',
  'cancelled',
])

export function inboundReceivingStarted(order: any): boolean {
  const raw = order?._raw || order
  const status = String(raw?.status || '')
  if (RECEIVING_STARTED_STATUSES.has(status)) return true
  if (raw?.receivedAt || Number(raw?.receivedCartonCount || 0) > 0) return true
  const items = raw?.items || []
  if (items.some((item: any) => Number(item.actualQty ?? 0) > 0 || Number(item.putawayQty ?? 0) > 0)) return true
  const cartons = raw?.cartons || []
  if (cartons.some((carton: any) => carton.status === 'received')) return true
  return false
}

export function inboundStatusLabel(order: any) {
  return getInboundStatusMeta(order?.displayStatus || order?.status).label
}

export function inboundSeaFreight(order: any) {
  const fromRemark = parseInboundMeta(order?.remark).seaFreight
  if (fromRemark) return fromRemark
  const items = order?.items || []
  const total = items.reduce((sum: number, item: any) => {
    const unit = Number(item.seaFreightPerUnit || 0)
    const qty = Number(item.expectedQty || 0)
    return sum + unit * qty
  }, 0)
  if (!(total > 0)) return null
  return { mode: 'lcl' as const, total: Math.round(total * 100) / 100 }
}

export function buildInboundRemark(
  form: { warehouseNo: string; plannedDate: string; seaFreightMode: 'lcl' | 'fcl'; remark: string },
  seaFreightTotal: number,
) {
  const parts: string[] = []
  if (form.warehouseNo.trim()) parts.push(`入仓:${form.warehouseNo.trim()}`)
  if (form.plannedDate) parts.push(`到货:${form.plannedDate}`)
  if (seaFreightTotal) {
    const modeLabel = form.seaFreightMode === 'fcl' ? 'FCL' : 'LCL'
    parts.push(`海运:${modeLabel}/${seaFreightTotal}`)
  }
  if (form.remark.trim()) parts.push(form.remark.trim())
  return parts.join(' ')
}

export function comparableDraft(form: Record<string, any>) {
  // The list endpoint rebuilds attachments from their separate upload records.
  const { attachments: _attachments, ...fields } = form
  return JSON.stringify(fields, (_key, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    }
    return value
  })
}

export function normalizeCarton(carton: CartonForm) {
  carton.lengthCm = Number(carton.lengthCm) || 0
  carton.widthCm = Number(carton.widthCm) || 0
  carton.heightCm = Number(carton.heightCm) || 0
  carton.grossWeightKg = Number(carton.grossWeightKg) || 0
  carton.remark = String(carton.remark || '')
  if (!carton.items?.length) {
    carton.items = [{ sku: '', qty: 1 }]
  }
}

export function cartonFromLine(line: InboundLine): CartonForm {
  const per = Math.max(1, Number(line.qtyPerCarton) || 1)
  return {
    boxCode: '',
    lengthCm: Number(line.lengthCm) || 0,
    widthCm: Number(line.widthCm) || 0,
    heightCm: Number(line.heightCm) || 0,
    grossWeightKg: Number(line.weightKg) ? Number(line.weightKg) * per : 0,
    remark: '',
    items: [{ sku: line.sku, qty: per }],
  }
}

export function buildDefaultCartonsFromLines(lines: InboundLine[]) {
  return lines.flatMap((l) => {
    const count = Math.max(1, Number(l.cartonCount) || 1)
    return Array.from({ length: count }, () => cartonFromLine(l))
  })
}

export function cartonToPayload(c: CartonForm, idx: number) {
  const lengthCm = Number(c.lengthCm) || 0
  const widthCm = Number(c.widthCm) || 0
  const heightCm = Number(c.heightCm) || 0
  const grossWeightKg = Number(c.grossWeightKg) || 0
  return {
    boxCode: c.boxCode.trim() || undefined,
    boxSeq: idx + 1,
    lengthCm: lengthCm > 0 ? lengthCm : undefined,
    widthCm: widthCm > 0 ? widthCm : undefined,
    heightCm: heightCm > 0 ? heightCm : undefined,
    grossWeightKg: grossWeightKg > 0 ? grossWeightKg : undefined,
    remark: c.remark.trim() || undefined,
    items: c.items.filter((i) => i.sku && i.qty > 0).map((i) => ({ sku: i.sku, qty: Number(i.qty) })),
  }
}

export function findCartonQuantityMismatch(
  cartonsInput: CartonForm[],
  validLines: InboundLine[],
): { sku: string; packed: number; expected: number } | null {
  const cartons = cartonsInput.filter((c) => c.items.some((i) => i.sku && i.qty > 0))
  if (!cartons.length) return null
  const expected = new Map<string, number>()
  for (const l of validLines) {
    expected.set(l.sku, (expected.get(l.sku) || 0) + lineTotalQty(l))
  }
  const packed = new Map<string, number>()
  for (const c of cartons) {
    for (const i of c.items) {
      if (!i.sku || !i.qty) continue
      packed.set(i.sku, (packed.get(i.sku) || 0) + Number(i.qty))
    }
  }
  for (const [sku, qty] of expected) {
    if ((packed.get(sku) || 0) !== qty) {
      return { sku, packed: packed.get(sku) || 0, expected: qty }
    }
  }
  return null
}
