import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SKU_LABEL_OPTIONS,
  encodeSkuLabel,
  validateSkuLabelPrint,
  type SkuLabelItem,
} from './skuLabelPrint.ts'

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

test('default encoding uses product code only', () => {
  assert.deepEqual(DEFAULT_SKU_LABEL_OPTIONS.encodings, ['productCode'])
  assert.equal(encodeSkuLabel(item, DEFAULT_SKU_LABEL_OPTIONS.encodings), 'AEUD001')
})

test('default product code stays within the 70x30 limit', () => {
  assert.equal(validateSkuLabelPrint([item], DEFAULT_SKU_LABEL_OPTIONS), '')
})

test('70x30 rejects a single code longer than 15 characters', () => {
  const message = validateSkuLabelPrint([{ ...item, productCode: '1234567890123456' }], DEFAULT_SKU_LABEL_OPTIONS)
  assert.match(message, /超过 70x30 允许的 15 位/)
})

test('quantity and font size must stay in range', () => {
  assert.match(validateSkuLabelPrint([{ ...item, qty: 0, warehouseCode: 'A1' }], DEFAULT_SKU_LABEL_OPTIONS), /正整数/)
  assert.match(validateSkuLabelPrint([{ ...item, warehouseCode: 'A1' }], { ...DEFAULT_SKU_LABEL_OPTIONS, fontSize: 11 }), /12 到 50/)
})
