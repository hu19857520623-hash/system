import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SKU_LABEL_OPTIONS,
  encodeSkuLabel,
  skuLabelLengthWarning,
  validateSkuLabelPrint,
  type SkuLabelItem,
} from './skuLabelPrint.ts'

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

test('default encoding uses product code only', () => {
  assert.deepEqual(DEFAULT_SKU_LABEL_OPTIONS.encodings, ['productCode'])
  assert.equal(encodeSkuLabel(item, DEFAULT_SKU_LABEL_OPTIONS.encodings), 'FUR-BAB-COT-003')
})

test('standard 15-char SKU passes 50x30 and 70x30 validation without blocking', () => {
  assert.equal(validateSkuLabelPrint([item], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' }), '')
  assert.equal(validateSkuLabelPrint([item], DEFAULT_SKU_LABEL_OPTIONS), '')
  assert.equal(skuLabelLengthWarning([item], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' }), '')
})

test('extra-long 1D barcode emits non-blocking warning and QR code emits no length warning', () => {
  const longItem = { ...item, productCode: 'CUST-EXTRA-LONG-SKU-123456' }
  assert.equal(validateSkuLabelPrint([longItem], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' }), '')
  assert.match(skuLabelLengthWarning([longItem], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30' }), /建议的 20 位/)
  assert.equal(skuLabelLengthWarning([longItem], { ...DEFAULT_SKU_LABEL_OPTIONS, size: '50x30', action: 'exportQr' }), '')
})

test('quantity and font size must stay in range', () => {
  assert.match(validateSkuLabelPrint([{ ...item, qty: 0, warehouseCode: 'A1' }], DEFAULT_SKU_LABEL_OPTIONS), /正整数/)
  assert.match(validateSkuLabelPrint([{ ...item, warehouseCode: 'A1' }], { ...DEFAULT_SKU_LABEL_OPTIONS, fontSize: 11 }), /12 到 50/)
})
