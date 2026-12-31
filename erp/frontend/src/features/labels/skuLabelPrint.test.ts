import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SKU_LABEL_OPTIONS,
  encodeSkuLabel,
  skuLabelLengthWarning,
  validateSkuLabelPrint,
  type SkuLabelItem,
} from './skuLabelPrint'

const item: SkuLabelItem = {
  id: '1',
  sku: 'FUR-BAB-COT-003',
  name: '可移动实木婴儿床',
  category: '家具',
  qty: 1,
  template: '默认',
  productCode: 'FUR-BAB-COT-003',
  productSku: 'FUR-BAB-COT-003',
  customCode: '',
  warehouseCode: '0002207EE8267',
  nameEn: '',
  customerCode: 'TKL0001',
  description: '',
}

describe('sku label print rules', () => {
  it('uses product code by default', () => {
    expect(DEFAULT_SKU_LABEL_OPTIONS.encodings).toEqual(['productCode'])
    expect(encodeSkuLabel(item, DEFAULT_SKU_LABEL_OPTIONS.encodings)).toBe('FUR-BAB-COT-003')
  })

  it('allows standard 15-char SKU on 50x30 and 70x30 labels without blocking', () => {
    expect(validateSkuLabelPrint([item], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' })).toBe('')
    expect(validateSkuLabelPrint([item], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '70x30' })).toBe('')
    expect(skuLabelLengthWarning([item], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' })).toBe('')
  })

  it('shows non-blocking warning only for extra-long 1D barcodes and allows QR codes freely', () => {
    const longItem = { ...item, productCode: 'CUST-EXTRA-LONG-SKU-123456' }
    expect(validateSkuLabelPrint([longItem], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' })).toBe('')
    expect(skuLabelLengthWarning([longItem], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' })).toContain('建议的 20 位')
    expect(skuLabelLengthWarning([longItem], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30', action: 'exportQr' })).toBe('')
  })
})
