import { describe, expect, it } from 'vitest'
import { DEFAULT_SKU_LABEL_OPTIONS, encodeSkuLabel, validateSkuLabelPrint, type SkuLabelItem } from './skuLabelPrint'

const item: SkuLabelItem = {
  id: '1',
  sku: '9902297558367',
  name: '迈从v9pro黑',
  category: '汽车氙汽灯工具包',
  qty: 1,
  template: '默认',
  productCode: 'AEUD001',
  productSku: 'AEUD001',
  customCode: '',
  warehouseCode: '0002207EE8267',
  nameEn: '',
  customerCode: 'TKL0001',
  description: '',
}

describe('sku label print rules', () => {
  it('uses product code by default', () => {
    expect(DEFAULT_SKU_LABEL_OPTIONS.encodings).toEqual(['productCode'])
    expect(encodeSkuLabel(item, DEFAULT_SKU_LABEL_OPTIONS.encodings)).toBe('AEUD001')
  })
  it('rejects a single code longer than the selected size limit', () => {
    expect(validateSkuLabelPrint([{ ...item, productCode: '1234567890123456' }], DEFAULT_SKU_LABEL_OPTIONS)).toContain('超过 70x30 允许的 15 位')
  })
})
