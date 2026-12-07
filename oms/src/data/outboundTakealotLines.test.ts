import test from 'node:test'
import assert from 'node:assert/strict'
import {
  filterOutboundSubmitAttachments,
  mergeTakealotGeneratedLines,
  shouldSkipTakealotSkuLabelIssue,
  type TakealotOutboundLine,
} from './outboundTakealotLines'

function line(overrides: Partial<TakealotOutboundLine> & Pick<TakealotOutboundLine, 'sku'>): TakealotOutboundLine {
  return {
    id: `line-${overrides.sku}`,
    name: `商品 ${overrides.sku}`,
    qty: 1,
    declaredName: `Item ${overrides.sku}`,
    declaredValue: 10,
    note: '',
    source: 'takealot',
    needsRelabel: true,
    ...overrides,
  }
}

test('手动删除 Takealot 自动生成的 SKU 后，后续自动同步不会把该 SKU 重新弹回', () => {
  const mapped = [
    line({ id: 'takealot-710682-2', sku: 'TKL-710682-2', note: 'Takealot 9902252336368' }),
    line({ id: 'takealot-710545', sku: 'TKL-710545', qty: 3, note: 'Takealot 9900000000001' }),
  ]
  const manual990 = line({
    id: 'manual-990',
    sku: 'TKL-9902252336368',
    source: 'manual',
    needsRelabel: false,
  })
  const afterDelete = [manual990, mapped[1]]
  const dismissed = new Set(['TKL-710682-2'])

  const synced = mergeTakealotGeneratedLines(afterDelete, mapped, dismissed)
  assert.deepEqual(synced.map(item => item.sku), ['TKL-9902252336368', 'TKL-710545'])
  assert.equal(synced, afterDelete, '内容未变化时保持引用稳定，避免无谓重渲染')
})

test('用户删除自动生成的 SKU 并改用不换标 990 SKU 时，跳过该条码的换标标签缺失阻塞', () => {
  const manual990 = line({
    id: 'manual-990',
    sku: 'TKL-9902252336368',
    source: 'manual',
    needsRelabel: false,
  })
  const otherRelabel = line({
    id: 'takealot-710545',
    sku: 'TKL-710545',
    needsRelabel: true,
  })
  const skip = shouldSkipTakealotSkuLabelIssue({
    barcode: '9902252336368',
    resolvedSku: 'TKL-710682-2',
    lines: [manual990, otherRelabel],
    dismissedSkus: new Set(['TKL-710682-2']),
    anyNeedsRelabel: true,
    displaySkuForLine: sku => sku.replace(/^TKL-/, ''),
  })
  assert.equal(skip, true)

  // 如果手动添加的 990 行勾选了需换标，仍按需换标校验
  const requireWhenChecked = shouldSkipTakealotSkuLabelIssue({
    barcode: '9902252336368',
    resolvedSku: 'TKL-710682-2',
    lines: [{ ...manual990, needsRelabel: true }, otherRelabel],
    dismissedSkus: new Set(['TKL-710682-2']),
    anyNeedsRelabel: true,
    displaySkuForLine: sku => sku.replace(/^TKL-/, ''),
  })
  assert.equal(requireWhenChecked, false)
})

test('点击清除后所有 Takealot SKU 均保持已清除，不会在自动同步时弹回', () => {
  const mapped = [
    line({ id: 'takealot-A', sku: 'SKU-A' }),
    line({ id: 'takealot-B', sku: 'SKU-B' }),
  ]
  const synced = mergeTakealotGeneratedLines([], mapped, new Set(['SKU-A', 'SKU-B']))
  assert.deepEqual(synced, [])
})

test('用户通过选择器重新加回此前删除的 SKU 时保留用户数量和换标设置', () => {
  const mapped = [line({ id: 'takealot-A', sku: 'SKU-A', qty: 1, needsRelabel: true })]
  const readded = [line({ id: 'picker-A', sku: 'SKU-A', qty: 5, source: 'manual', needsRelabel: false })]
  const synced = mergeTakealotGeneratedLines(readded, mapped, new Set(['SKU-A']))
  assert.equal(synced.length, 1)
  assert.equal(synced[0].qty, 5)
  assert.equal(synced[0].needsRelabel, false)
  assert.equal(synced[0].source, 'manual')
})

test('提交出库时仅保留已匹配且需换标 SKU 的裁切标签，自动过滤未匹配或已删 SKU 标签', () => {
  const attachments = [
    { fileName: 'outer.pdf', labelRole: 'sourceDocument' },
    { fileName: 'labels-source.pdf', labelRole: 'sourceDocument' },
    { fileName: 'sku-a-1.pdf', labelRole: 'unitCrop', sku: 'AFU0028-710545' },
    { fileName: 'removed-sku-1.pdf', labelRole: 'unitCrop', sku: 'AFU0028-710682-2' },
    { fileName: 'no-relabel-sku-1.pdf', labelRole: 'unitCrop', sku: 'AFU0028-9902252336368' },
    { fileName: 'unbound-1.pdf', labelRole: 'unitCrop' },
  ]
  const lines = [
    line({ sku: 'AFU0028-710545', needsRelabel: true }),
    line({ sku: 'AFU0028-9902252336368', needsRelabel: false }),
    line({ sku: 'AFU0028-NO-LABEL', needsRelabel: true }),
  ]

  const kept = filterOutboundSubmitAttachments(attachments, lines, true)
  assert.deepEqual(
    kept.map(item => item.fileName),
    ['outer.pdf', 'labels-source.pdf', 'sku-a-1.pdf'],
  )
})
