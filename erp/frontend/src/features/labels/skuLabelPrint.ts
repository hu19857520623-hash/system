export type SkuLabelAction = 'print' | 'exportPdf' | 'printQr' | 'exportQr'
export type SkuLabelSize = '100x100' | '100x30' | '100x60' | '50x30' | '70x30' | 'A4(3)' | 'A4(4)' | '90x30'
export type SkuLabelEncoding = 'productCode' | 'productSku' | 'customCode' | 'warehouseCode' | 'productCodeWarehouse'
export type SkuLabelInfoKey =
  | 'name' | 'nameEn' | 'customerCode' | 'productCode' | 'productSku' | 'customCode'
  | 'madeInChina' | 'date' | 'productCodeAlt' | 'separator' | 'eac' | 'description'

export interface SkuLabelItem {
  id: string
  sku: string
  name: string
  category: string
  qty: number
  template: string
  boxNo?: number | null
  productCode: string
  productSku: string
  customCode: string
  warehouseCode: string
  nameEn: string
  customerCode: string
  description: string
}

export interface SkuLabelPrintOptions {
  fontSize: number
  action: SkuLabelAction
  size: SkuLabelSize
  encodings: SkuLabelEncoding[]
  infos: SkuLabelInfoKey[]
}

export const SKU_LABEL_SIZES: SkuLabelSize[] = ['100x100', '100x30', '100x60', '50x30', '70x30', 'A4(3)', 'A4(4)', '90x30']
export const SKU_LABEL_ENCODINGS: Array<{ id: SkuLabelEncoding; label: string }> = [
  { id: 'productCode', label: '产品代码' },
  { id: 'productSku', label: '产品SKU' },
  { id: 'customCode', label: '自定义编码' },
  { id: 'warehouseCode', label: '库内编码' },
  { id: 'productCodeWarehouse', label: '产品代码+库内编码' },
]
export const SKU_LABEL_INFOS: Array<{ id: SkuLabelInfoKey; label: string }> = [
  { id: 'name', label: '产品名称' },
  { id: 'nameEn', label: '产品名称(EN)' },
  { id: 'customerCode', label: '客户编码' },
  { id: 'productCode', label: '产品代码' },
  { id: 'productSku', label: '产品SKU' },
  { id: 'customCode', label: '自定义编码' },
  { id: 'madeInChina', label: 'Made in China' },
  { id: 'date', label: '日期' },
  { id: 'productCodeAlt', label: '产品CODE' },
  { id: 'separator', label: '分隔符' },
  { id: 'eac', label: '是否显示EAC' },
  { id: 'description', label: '产品描述' },
]
export const SKU_LABEL_SIZE_LIMITS: Partial<Record<SkuLabelSize, number>> = {
  '50x30': 20,
  '70x30': 28,
  '100x30': 40,
}
export const DEFAULT_SKU_LABEL_OPTIONS: SkuLabelPrintOptions = {
  fontSize: 12,
  action: 'exportPdf',
  size: '70x30',
  encodings: ['productCode'],
  infos: [],
}

const STORAGE_PREFIX = 'sku-label-print-defaults-v2:'

export function skuLabelSizeMm(size: SkuLabelSize): { width: number; height: number; perPage: number } {
  if (size === '100x100') return { width: 100, height: 100, perPage: 1 }
  if (size === '100x30') return { width: 100, height: 30, perPage: 1 }
  if (size === '100x60') return { width: 100, height: 60, perPage: 1 }
  if (size === '50x30') return { width: 50, height: 30, perPage: 1 }
  if (size === '70x30') return { width: 70, height: 30, perPage: 1 }
  if (size === '90x30') return { width: 90, height: 30, perPage: 1 }
  if (size === 'A4(3)') return { width: 210, height: 297, perPage: 3 }
  return { width: 210, height: 297, perPage: 4 }
}

export function encodeSkuLabel(item: SkuLabelItem, encodings: SkuLabelEncoding[]): string {
  const parts: string[] = []
  for (const encoding of encodings) {
    if (encoding === 'productCode' && item.productCode) parts.push(item.productCode)
    if (encoding === 'productSku' && item.productSku) parts.push(item.productSku)
    if (encoding === 'customCode' && item.customCode) parts.push(item.customCode)
    if (encoding === 'warehouseCode' && item.warehouseCode) parts.push(item.warehouseCode)
    if (encoding === 'productCodeWarehouse') {
      const combined = [item.productCode, item.warehouseCode].filter(Boolean).join(' ')
      if (combined) parts.push(combined)
    }
  }
  return [...new Set(parts)].join(' ')
}

export function skuLabelInfoLines(item: SkuLabelItem, infos: SkuLabelInfoKey[], dateText: string): string[] {
  const lines: string[] = []
  for (const info of infos) {
    if (info === 'name' && item.name) lines.push(item.name)
    if (info === 'nameEn' && item.nameEn) lines.push(item.nameEn)
    if (info === 'customerCode' && item.customerCode) lines.push(item.customerCode)
    if (info === 'productCode' && item.productCode) lines.push(item.productCode)
    if (info === 'productSku' && item.productSku) lines.push(item.productSku)
    if (info === 'customCode' && item.customCode) lines.push(item.customCode)
    if (info === 'madeInChina') lines.push('Made in China')
    if (info === 'date') lines.push(dateText)
    if (info === 'productCodeAlt' && item.productCode) lines.push(item.productCode)
    if (info === 'separator') lines.push('----------')
    if (info === 'eac') lines.push('EAC')
    if (info === 'description' && item.description) lines.push(item.description)
  }
  return lines
}

export function skuLabelLengthWarning(items: SkuLabelItem[], options: SkuLabelPrintOptions): string {
  if (options.action === 'printQr' || options.action === 'exportQr') return ''
  const limit = SKU_LABEL_SIZE_LIMITS[options.size]
  if (!limit) return ''
  for (const item of items) {
    const code = encodeSkuLabel(item, options.encodings)
    const parts = code.split(/\s+/).filter(Boolean)
    if (parts.some(part => part.length > limit)) {
      return `提示：SKU ${item.sku} 编码较长（超过 ${options.size} 建议的 ${limit} 位），条码会较密，建议选用更大尺寸或改用二维码打印（仍可直接导出）`
    }
  }
  return ''
}

export function validateSkuLabelPrint(items: SkuLabelItem[], options: SkuLabelPrintOptions): string {
  if (!items.length) return '请先选择要下载标签的 SKU'
  if (!options.action) return '请选择一种操作类型'
  if (!options.size) return '请选择一种打印尺寸'
  if (!options.encodings.length) return '请至少选择一种打印编码'
  if (!Number.isInteger(options.fontSize) || options.fontSize < 12 || options.fontSize > 50) {
    return '字体大小只能输入 12 到 50 的整数'
  }
  for (const item of items) {
    if (!Number.isInteger(item.qty) || item.qty <= 0) return `SKU ${item.sku} 的数量必须为正整数`
    const code = encodeSkuLabel(item, options.encodings)
    if (!code) return `SKU ${item.sku} 缺少所选打印编码`
  }
  return ''
}

export function skuLabelFileName(now = new Date()) {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `SKU标签_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.pdf`
}

export function loadSkuLabelDefaults(userKey: string): SkuLabelPrintOptions {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + (userKey || 'anonymous'))
    if (!raw) return { ...DEFAULT_SKU_LABEL_OPTIONS, encodings: [...DEFAULT_SKU_LABEL_OPTIONS.encodings], infos: [] }
    const parsed = JSON.parse(raw) as Partial<SkuLabelPrintOptions>
    return {
      fontSize: Number.isInteger(parsed.fontSize) ? Number(parsed.fontSize) : 12,
      action: parsed.action && ['print', 'exportPdf', 'printQr', 'exportQr'].includes(parsed.action) ? parsed.action : 'exportPdf',
      size: parsed.size && SKU_LABEL_SIZES.includes(parsed.size) ? parsed.size : '70x30',
      encodings: Array.isArray(parsed.encodings) && parsed.encodings.length ? parsed.encodings : ['productCode'],
      infos: [],
    }
  } catch {
    return { ...DEFAULT_SKU_LABEL_OPTIONS, encodings: [...DEFAULT_SKU_LABEL_OPTIONS.encodings], infos: [] }
  }
}

export function saveSkuLabelDefaults(userKey: string, options: SkuLabelPrintOptions) {
  localStorage.setItem(STORAGE_PREFIX + (userKey || 'anonymous'), JSON.stringify({
    fontSize: options.fontSize,
    action: options.action,
    size: options.size,
    encodings: options.encodings,
    infos: [],
  }))
}

export function expandSkuLabelJobs(items: SkuLabelItem[], options: SkuLabelPrintOptions, dateText: string) {
  const jobs: Array<{ code: string; lines: string[]; qr: boolean }> = []
  const qr = options.action === 'printQr' || options.action === 'exportQr'
  for (const item of items) {
    const code = encodeSkuLabel(item, options.encodings)
    const lines = skuLabelInfoLines(item, options.infos, dateText)
    for (let i = 0; i < item.qty; i += 1) jobs.push({ code, lines, qr })
  }
  return jobs
}

export function recordToSkuLabelItem(row: Record<string, any>, index = 0): SkuLabelItem {
  const sku = String(row.customerSku || row.sku || row.internalSku || '').trim()
  const warehouseCode = String(row.barcode || row.ean || row.sku || sku).trim()
  return {
    id: String(row.id ?? `${sku}-${index}`),
    sku,
    name: String(row.name || row.productName || ''),
    category: String(row.category || ''),
    qty: 1,
    template: '默认',
    boxNo: Number(row.boxNo) > 0 ? Number(row.boxNo) : null,
    productCode: String(row.customerSku || sku),
    productSku: sku,
    customCode: String(row.customCode || ''),
    warehouseCode,
    nameEn: String(row.declaredNameEn || row.nameEn || ''),
    customerCode: String(row.customerCode || ''),
    description: String(row.spec || row.description || ''),
  }
}

export function inboundRecordToSkuLabelItems(row: Record<string, any>): SkuLabelItem[] {
  const raw = row._raw || row
  const cartons = Array.isArray(raw.cartons) ? raw.cartons : Array.isArray(row.cartons) ? row.cartons : []
  if (cartons.length) {
    return cartons.flatMap((carton: Record<string, any>, cartonIndex: number) => {
      const boxNo = Number(carton.boxSeq || carton.boxNo) || cartonIndex + 1
      const cartonItems = Array.isArray(carton.items) ? carton.items : []
      return cartonItems.map((item: Record<string, any>, index: number) => {
        const matched = (Array.isArray(raw.items) ? raw.items : []).find((line: Record<string, any>) => line.sku === item.sku) || item
        return recordToSkuLabelItem({
          ...matched,
          ...item,
          id: `${raw.id || row.id || 'inbound'}-${boxNo}-${item.sku || index}`,
          boxNo,
          customerCode: raw.omsCustomerCode || raw.customerCode || row.customerCode,
        }, index)
      })
    })
  }
  const items = Array.isArray(raw.items) ? raw.items : Array.isArray(row.items) ? row.items : []
  if (!items.length) {
    const sku = String(row.sku || raw.sku || '').trim()
    return sku ? [recordToSkuLabelItem({ ...row, ...raw, sku })] : []
  }
  return items.map((item: Record<string, any>, index: number) => recordToSkuLabelItem({
    ...item,
    id: `${raw.id || row.id || 'inbound'}-${item.boxNo || 0}-${item.sku || index}`,
    customerCode: raw.omsCustomerCode || raw.customerCode || row.customerCode,
  }, index))
}
