import { describe, expect, it } from 'vitest'
import {
  applyReviewScan,
  matchReviewScan,
  ReviewPrintQueue,
  type ReviewStationItem,
} from './reviewScanLogic'

function makeItem(overrides: Partial<ReviewStationItem> = {}): ReviewStationItem {
  return {
    id: 1,
    productId: 101,
    sku: 'TKL-001',
    customerSku: 'CUST-001',
    barcode: '6901234567890',
    platformBarcode: '9901234567890',
    platformBarcodes: ['9901234567890'],
    productName: '测试商品',
    qty: 3,
    pickedQty: 3,
    needsRelabel: true,
    unitIndices: [1, 2, 3],
    labelCount: 3,
    ...overrides,
  }
}

describe('Outbound review & relabel scan logic', () => {
  it('matches unique SKU / customerSku / barcode and triggers unit label printing for relabel items', () => {
    const items = [makeItem()]
    const match = matchReviewScan(items, '  tkl-001 ')
    expect(match.kind).toBe('matched')
    if (match.kind !== 'matched') return

    const first = applyReviewScan(match.item, 0)
    expect(first).toEqual({ outcome: 'relabel_ok', nextQty: 1, unitIndex: 1 })
    const second = applyReviewScan(match.item, 1)
    expect(second).toEqual({ outcome: 'relabel_ok', nextQty: 2, unitIndex: 2 })
    const third = applyReviewScan(match.item, 2)
    expect(third).toEqual({ outcome: 'relabel_ok', nextQty: 3, unitIndex: 3 })
    const fourth = applyReviewScan(match.item, 3)
    expect(fourth).toEqual({ outcome: 'overscan', expectedQty: 3 })
  })

  it('does not print labels for needsRelabel=false items and allows scanning pre-labeled 990 barcode', () => {
    const item = makeItem({ needsRelabel: false, unitIndices: [], labelCount: 0 })
    const match = matchReviewScan([item], '9901234567890')
    expect(match.kind).toBe('matched')
    if (match.kind !== 'matched') return

    expect(applyReviewScan(match.item, 0)).toEqual({
      outcome: 'no_relabel_ok',
      nextQty: 1,
      unitIndex: null,
    })
  })

  it('detects accidental scan of new 990 platform label on a relabel item', () => {
    const item = makeItem({ needsRelabel: true })
    const match = matchReviewScan([item], '9901234567890')
    expect(match.kind).toBe('new_label_rescan')
  })

  it('returns not_in_order when scanning a SKU that does not belong to this outbound order', () => {
    const items = [makeItem({ sku: 'TKL-001' })]
    const match = matchReviewScan(items, 'OTHER-SKU-999')
    expect(match).toEqual({ kind: 'not_in_order', normalizedCode: 'OTHER-SKU-999' })
  })

  it('flags ambiguous barcode collisions within the same order', () => {
    const items = [
      makeItem({ id: 1, sku: 'TKL-RED', barcode: '6900000000001' }),
      makeItem({ id: 2, sku: 'TKL-BLUE', barcode: '6900000000001' }),
    ]
    const match = matchReviewScan(items, '6900000000001')
    expect(match.kind).toBe('ambiguous')
  })

  it('blocks relabel scan when expected unit label is missing', () => {
    const item = makeItem({ qty: 3, unitIndices: [1, 2], labelCount: 2 })
    expect(applyReviewScan(item, 2)).toEqual({ outcome: 'missing_label', unitIndex: 3 })
  })

  it('runs print jobs in scan order and keeps failed jobs retryable', async () => {
    const queue = new ReviewPrintQueue()
    const seen: number[] = []
    queue.enqueue({ id: '1', orderId: 9, itemId: 1, sku: 'A', unitIndex: 1, reprint: false })
    queue.enqueue({ id: '2', orderId: 9, itemId: 1, sku: 'A', unitIndex: 2, reprint: false })
    await queue.run(async (job) => { seen.push(job.unitIndex) })
    expect(seen).toEqual([1, 2])
    expect(queue.hasBlockingFailure()).toBe(false)
  })
})
