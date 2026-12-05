import test from 'node:test'
import assert from 'node:assert/strict'
import { validateCustomerSku } from './skuCode.ts'

test('accepts an OMS customer SKU of at most 15 characters', () => {
  assert.equal(validateCustomerSku('ABCDEFGHIJKLMNO'), null)
})

test('rejects blank and 16-character OMS customer SKUs', () => {
  assert.equal(validateCustomerSku('   '), '请填写 SKU')
  assert.equal(validateCustomerSku('ABCDEFGHIJKLMNOP'), '客户 SKU 最多 15 位')
})
