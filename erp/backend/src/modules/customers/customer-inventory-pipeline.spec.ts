import { CustomersService } from './customers.service'

describe('客户库存同步的在途和待上架数量', () => {
  function fixture(statuses: string[], stocked = false) {
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      inboundOrder: { findMany: jest.fn().mockResolvedValue(statuses.map(status => ({
        warehouseCode: 'WMS-JHB-01', status,
        items: [{ productId: 7n, sku: 'TKL9001-A', expectedQty: 3, actualQty: status === 'pending_putaway' ? 3 : null, putawayQty: status === 'pending_putaway' ? 1 : 0 }],
      }))) },
      product: { findMany: jest.fn().mockResolvedValue([{ id: 7n, sku: 'TKL9001-A', productName: '测试商品' }]) },
      inventory: { findMany: jest.fn().mockResolvedValue(stocked ? [{ productId: 7n, availableQty: 2, lockedQty: 0, totalQty: 2 }] : []) },
      returnOrder: { findMany: jest.fn().mockResolvedValue([]) },
    }
    prisma.$transaction = jest.fn(fn => fn(prisma))
    const service = new CustomersService(prisma as any, null as any)
    jest.spyOn(service, 'findByCodeForOms').mockResolvedValue({ id: 1, customerCode: 'TKL9001', customerName: '测试客户' } as any)
    jest.spyOn(service as any, 'listSkuInventory').mockResolvedValue([])
    return { prisma, service }
  }

  it('只有在途、尚未首次入库的商品也进入客户库存视图，可用量保持零', async () => {
    const { prisma, service } = fixture(['pending_receipt'])
    const result = await service.inventoryViewForOms('TKL9001')
    expect(result.items).toEqual([expect.objectContaining({ stockSource: 'owned', warehouseAvailable: 0, warehouseTotal: 0, inTransitQty: 3, pendingShelvingQty: 0 })])
    const where = prisma.inboundOrder.findMany.mock.calls[0][0].where
    expect(where).toMatchObject({ omsCustomerCode: 'TKL9001', warehouseCode: 'WMS-JHB-01' })
    expect(where.status.in).not.toEqual(expect.arrayContaining(['draft', 'oms_draft', 'cancelled']))
    expect(prisma.$transaction.mock.calls[0][1]).toMatchObject({ isolationLevel: 'RepeatableRead' })
  })

  it('同SKU已入库、在途及部分上架合并成一条记录，三个数量分开计算', async () => {
    const { service } = fixture(['completed', 'pending_receipt', 'pending_putaway'], true)
    const result = await service.inventoryViewForOms('TKL9001')
    expect(result.total).toBe(1)
    expect(result.items[0]).toMatchObject({ warehouseAvailable: 2, warehouseTotal: 2, inTransitQty: 3, pendingShelvingQty: 2 })
  })

  it('客户注册私有SKU即使没有首次入库记录，返库后的实物库存也不会被遗漏', async () => {
    const { prisma, service } = fixture([], true)
    prisma.$queryRaw.mockResolvedValue([{ sku: 'TKL9001-A' }])
    const result = await service.inventoryViewForOms('TKL9001')
    expect(result.total).toBe(1)
    expect(result.items[0]).toMatchObject({ sku: 'TKL9001-A', stockSource: 'owned', warehouseAvailable: 2, inTransitQty: 0, pendingShelvingQty: 0 })
  })

  it('客户入库单引用货盘商品时，只同步客户在途，不复制货盘现货', async () => {
    const { prisma, service } = fixture(['pending_receipt'], true)
    prisma.inboundOrder.findMany.mockResolvedValue([{ warehouseCode: 'WMS-JHB-01', status: 'pending_receipt', items: [{ productId: 7n, sku: 'FUR-LVR-SID-011', expectedQty: 40 }] }])
    prisma.product.findMany.mockResolvedValue([{ id: 7n, sku: 'FUR-LVR-SID-011', productName: '床头柜', remark: null }])
    jest.mocked((service as any).listSkuInventory).mockResolvedValue([{ sku: 'FUR-LVR-SID-011', quantity: 4 }])

    const result = await service.inventoryViewForOms('TKL9001')

    expect(result.items).toMatchObject([
      { stockSource: 'catalog', quantity: 4, warehouseAvailable: 2 },
      { stockSource: 'owned', warehouseAvailable: 0, warehouseLocked: 0, warehouseTotal: 0, inTransitQty: 40 },
    ])
  })

  it('退件上架后的自有 SKU 进入可用库存，货盘持有能对上实物 SKU 的可用量', async () => {
    const { prisma, service } = fixture([], true)
    prisma.returnOrder.findMany.mockResolvedValue([{ items: [{ sku: 'TKL9001-A' }] }])
    prisma.product.findMany.mockResolvedValue([
      { id: 7n, sku: 'TKL9001-A', productName: '自有', remark: '[OMS:TKL9001]' },
      { id: 8n, sku: 'A', productName: '货盘', remark: null },
    ])
    prisma.inventory.findMany.mockResolvedValue([
      { productId: 7n, availableQty: 3, lockedQty: 0, totalQty: 3 },
      { productId: 8n, availableQty: 6, lockedQty: 1, totalQty: 7 },
    ])
    jest.mocked((service as any).listSkuInventory).mockResolvedValue([{ sku: 'TKL-A', quantity: 6, productName: '货盘' }])
    const result = await service.inventoryViewForOms('TKL9001')
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'TKL-A', stockSource: 'catalog', warehouseAvailable: 6, warehouseTotal: 7 }),
      expect.objectContaining({ sku: 'TKL9001-A', stockSource: 'owned', warehouseAvailable: 3 }),
    ]))
  })
})
