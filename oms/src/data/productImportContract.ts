import { validateCustomerSku } from './skuCode.js'

export const PRODUCT_IMPORT_LIMIT = 500
export const MIN_PRODUCT_VOLUME_M3 = 0.0001
export const MIN_PRODUCT_VOLUME_CM3 = 100

export function calcProductVolumeM3(lengthCm: unknown, widthCm: unknown, heightCm: unknown): number {
  const l = Number(lengthCm)
  const w = Number(widthCm)
  const h = Number(heightCm)
  if (![l, w, h].every(v => Number.isFinite(v) && v > 0)) return 0
  return (l * w * h) / 1_000_000
}

export function validateProductVolume(lengthCm: unknown, widthCm: unknown, heightCm: unknown): string | undefined {
  const l = Number(lengthCm)
  const w = Number(widthCm)
  const h = Number(heightCm)
  if (![l, w, h].every(v => Number.isFinite(v) && v > 0)) {
    return '请填写有效的长宽高（cm），客户上传产品时必须申报尺寸'
  }
  if (l * w * h + 1e-9 < MIN_PRODUCT_VOLUME_CM3) {
    return '商品体积（长×宽×高）最少为 0.0001 立方米（即长×宽×高 ≥ 100 cm³），否则无法计算仓储费'
  }
  return undefined
}

export function validateImportedProduct(row: Record<string, unknown>): string | undefined {
  for (const [key, label] of [['customerSku', '客户SKU'], ['name', '产品名称'], ['declaredNameEn', '英文申报品名'], ['declaredNameCn', '中文申报品名'], ['unit', '单位']]) {
    if (typeof row[key] !== 'string' || !String(row[key]).trim()) return `请填写${label}`
  }
  const skuError = validateCustomerSku(String(row.customerSku))
  if (skuError) return skuError
  for (const key of ['declaredValue', 'weightKg', 'lengthCm', 'widthCm', 'heightCm']) {
    if (typeof row[key] !== 'number' || !Number.isFinite(row[key]) || Number(row[key]) <= 0) return '申报价值与重量/尺寸须为大于0的数字'
  }
  return validateProductVolume(row.lengthCm, row.widthCm, row.heightCm)
}
