import test from 'node:test'
import assert from 'node:assert/strict'
import { enforceOutboundRelabelLabels } from './outbound-relabel-guard.util.js'

test('未上传 SKU 标签文件时默认不换标并允许提交', () => {
  const result = enforceOutboundRelabelLabels(
    [{ sku: 'SKU-A', qty: 3 }, { sku: 'SKU-B', qty: 2 }],
    [{ fileType: 'deliveryList', labelRole: 'sourceDocument' }],
  )
  assert.equal(result.error, null)
  assert.deepEqual(result.items.map(i => i.needsRelabel), [false, false])
})

test('勾选需换标但未上传 SKU 标签文件时强拦截', () => {
  const result = enforceOutboundRelabelLabels(
    [{ sku: 'SKU-A', qty: 3, needsRelabel: true }],
    [{ fileType: 'deliveryList', labelRole: 'sourceDocument' }],
  )
  assert.ok(result.error && result.error.includes('尚未上传 SKU 标签文件'))
})

test('上传了标签文件但某 SKU 少传或漏传标签时强拦截', () => {
  const result = enforceOutboundRelabelLabels(
    [
      { sku: 'SKU-A', qty: 3, needsRelabel: true },
      { sku: 'SKU-B', qty: 2, needsRelabel: false },
    ],
    [
      { fileType: 'skuLabel', labelRole: 'sourceDocument' },
      { fileType: 'skuLabel', labelRole: 'unitCrop', sku: 'SKU-A' },
      { fileType: 'skuLabel', labelRole: 'unitCrop', sku: 'SKU-A' },
    ],
  )
  assert.ok(result.error && result.error.includes('少传 1 张'))
})

test('上传了完整数量标签且与需换标件数一致时放行', () => {
  const result = enforceOutboundRelabelLabels(
    [
      { sku: 'SKU-A', qty: 2, needsRelabel: true },
      { sku: 'SKU-B', qty: 5, needsRelabel: false },
    ],
    [
      { fileType: 'skuLabel', labelRole: 'sourceDocument' },
      { fileType: 'skuLabel', labelRole: 'unitCrop', sku: 'SKU-A' },
      { fileType: 'skuLabel', labelRole: 'unitCrop', sku: 'SKU-A' },
    ],
  )
  assert.equal(result.error, null)
  assert.deepEqual(result.items.map(i => i.needsRelabel), [true, false])
})
