import { renderPickListHtml } from '@erp/shared/outbound-pick-list'
import { OutboundQueryHelper } from './outbound-query.helper'
import { OutboundService } from './outbound.service'

describe('拣货清单', () => {
  const order = { outboundNo: 'OB-1', warehouseCode: 'WH-1', items: [{ sku: 'SKU-1', productName: '商品', qty: 5, suggestedLocations: [{ locationCode: 'A01', pickQty: 2 }, { locationCode: 'B02', pickQty: 3 }] }] }
  it('逐库位显示取货数量，提供实拣和勾选位置，且不显示未分配', () => {
    const html = renderPickListHtml([order], '2026/11/16')
    expect(html).toContain('A01'); expect(html).toContain('B02')
    expect(html).toContain('拿 <b>2</b> 件'); expect(html).toContain('拿 <b>3</b> 件')
    expect(html).toContain('<th>实拣</th>'); expect(html).toContain('class="checkbox"')
    expect(html).toContain('<svg class="barcode"')
    expect(html).toContain('aria-label="OB-1"')
    expect(html).not.toContain('未分配')
    expect(html).toContain('if(!window.opener)')
  })
  it('历史清单使用实际分配，不显示已取消分配', () => {
    const html = renderPickListHtml([{ ...order, items: [{ ...order.items[0], pickAllocations: [{ locationCode: 'ACTUAL', qty: 5 }, { locationCode: 'OLD', qty: 5, status: 'cancelled' }] }] }])
    expect(html).toContain('ACTUAL'); expect(html).not.toContain('OLD'); expect(html).not.toContain('A01')
  })
  it('显示缺货并转义客户输入', () => {
    const html = renderPickListHtml([{ ...order, customerName: '<script>alert(1)</script>', items: [{ sku: '<img>', qty: 2 }] }])
    expect(html).toContain('缺 2 件库位库存'); expect(html).toContain('&lt;img&gt;')
    expect(html).not.toContain('<script>alert(1)')
  })
  it('下载使用同一明细及模板', async () => {
    const service = Object.create(OutboundService.prototype) as OutboundService
    jest.spyOn(service, 'detail').mockResolvedValue(order as any)
    const file = await service.buildPickListHtml(1)
    expect(file.content.toString()).toContain('B02')
    expect(file.mimeType).toContain('text/html')
  })
  it('批量获取拣货明细时按勾选顺序对共享库位做虚拟顺序扣减，避免多单超额推荐同一库位', async () => {
    const prisma = {
      outboundOrder: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1n, outboundNo: 'OB-1', warehouseCode: 'WH-1', status: 'pending_pick', items: [{ id: 10n, productId: 1n, sku: 'SKU-X', qty: 5, pickedQty: 0, pickAllocations: [] }], attachments: [] },
          { id: 2n, outboundNo: 'OB-2', warehouseCode: 'WH-1', status: 'pending_pick', items: [{ id: 20n, productId: 1n, sku: 'SKU-X', qty: 5, pickedQty: 0, pickAllocations: [] }], attachments: [] },
          { id: 3n, outboundNo: 'OB-3', warehouseCode: 'WH-1', status: 'picking', items: [{ id: 30n, productId: 1n, sku: 'SKU-X', qty: 8, pickedQty: 0, pickAllocations: [] }], attachments: [] },
        ]),
      },
      inventoryLocation: {
        findMany: jest.fn().mockResolvedValue([
          { warehouseCode: 'WH-1', sku: 'SKU-X', locationCode: 'A01', qty: 6 },
          { warehouseCode: 'WH-1', sku: 'SKU-X', locationCode: 'B02', qty: 10 },
        ]),
      },
    } as any
    const helper = new OutboundQueryHelper(prisma, {} as any, {} as any, {} as any, {
      enrichOrders: async (rows) => rows.map((r) => ({
        id: Number(r.id),
        outboundNo: r.outboundNo,
        warehouseCode: r.warehouseCode,
        status: r.status,
        items: r.items,
      })),
    })

    // 故意按 [2, 1, 3, 2] 传入，验证保持勾选顺序 + 去重 + 顺序扣减
    const res = await helper.batchPickDetails([2, 1, 3, 2])
    expect(res.items.map((o: any) => o.outboundNo)).toEqual(['OB-2', 'OB-1', 'OB-3'])
    // OB-2 先拿 A01 5 件（剩 1）
    expect(res.items[0].items[0].suggestedLocations).toEqual([
      { locationCode: 'A01', pickQty: 5, available: 6 },
    ])
    expect(res.items[0].items[0].locationUncovered).toBe(0)
    // OB-1 接着拿 A01 剩的 1 件 + B02 4 件（B02 剩 6）
    expect(res.items[1].items[0].suggestedLocations).toEqual([
      { locationCode: 'A01', pickQty: 1, available: 1 },
      { locationCode: 'B02', pickQty: 4, available: 10 },
    ])
    expect(res.items[1].items[0].locationUncovered).toBe(0)
    // OB-3 需要 8 件，仅剩 B02 6 件，缺口 2 件
    expect(res.items[2].items[0].suggestedLocations).toEqual([
      { locationCode: 'B02', pickQty: 6, available: 6 },
    ])
    expect(res.items[2].items[0].locationUncovered).toBe(2)
  })
})
