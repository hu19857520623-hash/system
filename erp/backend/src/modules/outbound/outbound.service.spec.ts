import { BadRequestException, NotFoundException } from '@nestjs/common'
import { OutboundService } from './outbound.service'

const PDF_BASE64 = Buffer.from('%PDF-cropped-label').toString('base64')

function buildService() {
  const prisma: any = {
    customer: { findUnique: jest.fn() },
    outboundOrder: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    outboundAttachment: {
      create: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
  }
  const files: any = {
    write: jest.fn().mockReturnValue({
      relativePath: 'outbound-attachments/stored.pdf',
      fullPath: 'unused',
    }),
    read: jest.fn().mockReturnValue(Buffer.from('%PDF-stored')),
    exists: jest.fn().mockReturnValue(true),
  }
  const service = new OutboundService(
    prisma,
    {} as any,
    {} as any,
    {} as any,
    files,
    { log: jest.fn() } as any,
  )
  return { service, prisma, files }
}

describe('OMS 出库明细 SKU 查询', () => {
  it('超过 100 张时标记有更多记录，只返回最近 100 张', async () => {
    const { service, prisma } = buildService()
    prisma.customer.findUnique.mockResolvedValue({ id: 1n })
    prisma.outboundOrder.findMany.mockResolvedValue(Array.from({ length: 101 }, (_, index) => ({
      id: BigInt(101 - index), outboundNo: `DO-${101 - index}`, status: 'shipped', attachments: [],
      items: [{ sku: 'SKU-A', pickedQty: 1, qty: 1 }],
    })))
    const result = await service.listSkuOutboundsForOms('TKL9001', 'SKU-A')
    expect(prisma.outboundOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 101, orderBy: { id: 'desc' } }))
    expect(result).toMatchObject({ total: 100, hasMore: true })
    expect(result.items).toHaveLength(100)
    expect(result.items[99].outboundNo).toBe('DO-2')
  })

  it('同一出库单重复 SKU 的数量合并，其它 SKU 数量不计入', async () => {
    const { service, prisma } = buildService()
    prisma.customer.findUnique.mockResolvedValue({ id: 1n })
    prisma.outboundOrder.findMany.mockResolvedValue([{
      id: 9n, outboundNo: 'DO-9', status: 'shipped', attachments: [],
      items: [
        { sku: 'SKU-A', pickedQty: 2, qty: 3 },
        { sku: 'SKU-A', pickedQty: 0, qty: 4 },
        { sku: 'SKU-B', pickedQty: 0, qty: 20 },
      ],
    }])
    await expect(service.listSkuOutboundsForOms('TKL9001', 'SKU-A')).resolves.toMatchObject({
      items: [{ outboundNo: 'DO-9', sku: 'SKU-A', qty: 6 }], total: 1,
    })
  })
})

describe('OutboundService cropped label storage', () => {
  it('persists OMS attachment metadata and hides file paths in mapped responses', async () => {
    const { service } = buildService()
    const tx = {
      outboundAttachment: { create: jest.fn().mockResolvedValue({}) },
    }
    const contentHash = 'b'.repeat(64)

    await (service as any).persistAttachments(tx, 9n, [
      {
        fileType: 'sku_label',
        fileName: 'label.pdf',
        contentBase64: PDF_BASE64,
        sku: 'SKU-A',
        platformBarcode: '990000001',
        unitIndex: 2,
        sourcePage: 3,
        sourceRow: 1,
        sourceColumn: 0,
        labelRole: 'unit',
        contentHash,
      },
    ])

    expect(tx.outboundAttachment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        outboundId: 9n,
        fileType: 'skuLabel',
        sku: 'SKU-A',
        platformBarcode: '990000001',
        unitIndex: 2,
        sourcePage: 3,
        sourceRow: 1,
        sourceColumn: 0,
        labelRole: 'unit',
        contentHash,
      }),
    })

    const [mapped] = (service as any).mapAttachments([
      {
        id: 10n,
        fileType: 'skuLabel',
        fileName: 'label.pdf',
        filePath: 'secret/path.pdf',
        sku: 'SKU-A',
        platformBarcode: '990000001',
        unitIndex: 2,
        sourcePage: 3,
        sourceRow: 1,
        sourceColumn: 0,
        labelRole: 'unit',
        contentHash,
        createdAt: new Date('2026-08-13T00:00:00Z'),
      },
    ])
    expect(mapped).toMatchObject({
      id: 10,
      sku: 'SKU-A',
      unitIndex: 2,
      contentHash,
      downloadable: true,
    })
    expect(mapped).not.toHaveProperty('filePath')
  })

  it('marks attachments without local files as not downloadable', () => {
    const { service, files } = buildService()
    files.exists.mockReturnValueOnce(false)
    const [mapped] = (service as any).mapAttachments([
      {
        id: 11n,
        fileType: 'deliveryList',
        fileName: 'note.pdf',
        filePath: 'outbound-attachments/missing.pdf',
        createdAt: new Date('2026-08-13T00:00:00Z'),
      },
    ])
    expect(mapped.downloadable).toBe(false)
  })

  it('allows OMS requests when SKU labels do not match and drops unmatched cropped labels', async () => {
    const { service, prisma } = buildService()
    prisma.product = {
      findUnique: jest.fn()
        .mockResolvedValueOnce({ id: 11n, sku: 'SKU-A', productName: '商品A' })
        .mockResolvedValueOnce({ id: 12n, sku: 'SKU-B', productName: '商品B' }),
    }
    prisma.$queryRaw = jest.fn().mockResolvedValue([])
    prisma.$transaction = jest.fn(async (work: any) => work(prisma))
    prisma.customer.findUnique.mockResolvedValue({ id: 1n, customerCode: 'CUST-1', customerName: '客户1', status: 1, balance: 1000 })
    prisma.outboundOrder.findUnique.mockResolvedValue(null)
    const createSpy = jest.spyOn(service, 'create').mockResolvedValue({
      id: 99n,
      outboundNo: 'OUT-99',
      items: [],
      attachments: [],
    } as any)
    jest.spyOn(service as any, 'mapOutboundForOms').mockReturnValue({ id: 99, outboundNo: 'OUT-99' })

    await service.createFromOms({
      customerCode: 'CUST-1',
      stockSource: 'owned',
      outboundNo: 'OUT-99',
      items: [
        { sku: 'SKU-A', qty: 2, needsRelabel: true },
        { sku: 'SKU-B', qty: 1, needsRelabel: true },
      ],
      attachments: [
        {
          fileType: 'skuLabel',
          fileName: 'sku-a-1.pdf',
          contentBase64: PDF_BASE64,
          sku: 'SKU-A',
          unitIndex: 1,
          labelRole: 'unitCrop',
        },
        {
          fileType: 'skuLabel',
          fileName: 'removed-sku-1.pdf',
          contentBase64: PDF_BASE64,
          sku: 'AFU0028-710682-2',
          unitIndex: 1,
          labelRole: 'unitCrop',
        },
        {
          fileType: 'skuLabel',
          fileName: 'source-labels.pdf',
          contentBase64: PDF_BASE64,
          labelRole: 'sourceDocument',
        },
      ],
    })

    expect(createSpy).toHaveBeenCalledTimes(1)
    const createdArg = createSpy.mock.calls[0][0]
    expect(createdArg.attachments?.map((att: any) => att.fileName)).toEqual([
      'sku-a-1.pdf',
      'source-labels.pdf',
    ])
  })

  it('persists TFS courier reference and parcelCount across createFromOms and mapOutboundForOms', async () => {
    const { service, prisma } = buildService()
    prisma.product = {
      findUnique: jest.fn().mockResolvedValue({ id: 11n, sku: 'SKU-A', productName: '商品A' }),
    }
    prisma.$queryRaw = jest.fn().mockResolvedValue([])
    prisma.$transaction = jest.fn(async (work: any) => work(prisma))
    prisma.customer.findUnique.mockResolvedValue({ id: 1n, customerCode: 'CUST-1', customerName: '客户1', status: 1, balance: 1000 })
    let storedRow: any = null
    prisma.outboundOrder.findUnique
      .mockResolvedValueOnce(null)
      .mockImplementation(async () => storedRow)
    const createSpy = jest.spyOn(service, 'create').mockImplementation(async (dto: any) => {
      storedRow = {
        id: 100n,
        outboundNo: dto.outboundNo,
        status: 'pending',
        platform: dto.platform,
        fbaNo: dto.fbaNo,
        takealotBookingRef: dto.takealotBookingRef,
        remark: dto.remark,
        items: [],
        attachments: [],
      }
      return storedRow
    })

    const mapped = await service.createFromOms({
      customerCode: 'CUST-1',
      stockSource: 'owned',
      outboundNo: 'OUT-TFS-1',
      platform: 'TFS',
      fbaNo: '197453511',
      takealotBookingRef: 'GZ7LKM',
      parcelCount: 2,
      remark: 'LT订单',
      items: [{ sku: 'SKU-A', qty: 2, needsRelabel: false }],
    })

    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(createSpy.mock.calls[0][0].takealotBookingRef).toBe('GZ7LKM')
    expect(mapped.takealotBookingRef).toBe('GZ7LKM')
    expect(mapped.parcelCount).toBe(2)
    expect(mapped.remark).toBe('LT订单')
  })

  it('scopes unit-label lookup to both outbound and SKU', async () => {
    const { service, prisma, files } = buildService()
    prisma.outboundOrder.findUnique.mockResolvedValue({
      id: 7n,
      outboundNo: 'OUT-7',
      items: [{ id: 1n, sku: 'SKU-A' }],
    })
    const records = [
      {
        id: 20n,
        outboundId: 8n,
        fileType: 'skuLabel',
        sku: 'SKU-A',
        unitIndex: 1,
        filePath: 'other-outbound.pdf',
      },
    ]
    prisma.outboundAttachment.findFirst.mockImplementation(({ where }: any) =>
      records.find((record) =>
        record.outboundId === where.outboundId
        && record.fileType === where.fileType
        && record.sku === where.sku
        && record.unitIndex === where.unitIndex,
      ) || null,
    )

    await expect(service.downloadUnitLabel(7, 'SKU-B', 1)).rejects.toThrow(BadRequestException)
    await expect(service.downloadUnitLabel(7, 'SKU-A', 1)).rejects.toThrow(NotFoundException)
    expect(prisma.outboundAttachment.findFirst).toHaveBeenLastCalledWith({
      where: {
        outboundId: 7n,
        fileType: 'skuLabel',
        sku: 'SKU-A',
        unitIndex: 1,
      },
      orderBy: { id: 'asc' },
    })

    records.push({ ...records[0], id: 21n, outboundId: 7n, filePath: 'right-outbound.pdf' })
    const result = await service.downloadUnitLabel(7, 'SKU-A', 1)
    expect(result.fileName).toBe('OUT-7_SKU-A_unit-1.pdf')
    expect(files.read).toHaveBeenCalledWith('right-outbound.pdf')

    await expect(service.downloadUnitLabel(7, 'SKU-A', 0)).rejects.toThrow('单件标签序号必须是大于等于 1 的整数')
  })

  it('keeps label merge failures in Chinese without the library message', async () => {
    const { service, prisma, files } = buildService()
    prisma.outboundOrder.findUnique.mockResolvedValue({
      id: 7n,
      outboundNo: 'OUT-7',
      items: [{ id: 1n, sku: 'SKU-A' }],
    })
    prisma.outboundAttachment.findMany.mockResolvedValue([
      { id: 1n, fileType: 'skuLabel', sku: 'SKU-A', unitIndex: 1, labelRole: 'unit', filePath: 'broken.pdf' },
    ])
    files.read.mockReturnValue(Buffer.from('not-a-pdf'))

    await expect(service.downloadSkuLabels(7, 'SKU-A')).rejects.toThrow('标签 PDF 合并失败，请重新生成标签后再试')
  })

  it('rejects an outbound draft that has no customer code', async () => {
    const { service, prisma } = buildService()

    await expect(service.createFromOms({
      customerCode: '   ',
      items: [{ sku: 'SKU-A', qty: 1 }],
      attachments: [{
        fileType: 'skuLabel',
        fileName: 'label.pdf',
        contentBase64: PDF_BASE64,
        sku: 'SKU-A',
        unitIndex: 1,
      }],
    } as any)).rejects.toThrow('缺少客户编码')
    expect(prisma.customer.findUnique).not.toHaveBeenCalled()
  })

  it('rejects an invalid appointment date in Chinese and does not save it', async () => {
    const { service, prisma } = buildService()
    prisma.outboundOrder.findUnique.mockResolvedValue({ id: 7n, status: 'pending_pick', outboundNo: 'OUT-7' })
    await expect(service.setAppointment(7, { appointmentDate: '11/11/2026' })).rejects.toThrow(
      '预约送仓日期无效，请按年-月-日填写，例如 2026-11-11',
    )
    expect(prisma.outboundOrder.update).not.toHaveBeenCalled()
  })
})

describe('OutboundService POD status', () => {
  it('does not report uploaded from a POD code when no downloadable POD attachment exists', async () => {
    const { service, prisma } = buildService()
    prisma.outboundAttachment.findFirst.mockResolvedValue(null)

    await expect((service as any).resolvePodStatus({
      id: 52n,
      status: 'delivered',
      podCode: 'POD-TKL005-FIT-260928',
    })).resolves.toBe('pending')
  })

  it('reports uploaded only when a POD attachment is stored', async () => {
    const { service, prisma } = buildService()
    prisma.outboundAttachment.findFirst.mockResolvedValue({ id: 27n, fileType: 'pod' })

    await expect((service as any).resolvePodStatus({
      id: 52n,
      status: 'delivered',
      podCode: 'POD-TKL005-FIT-260928',
    })).resolves.toBe('uploaded')
  })
})

describe('OutboundService.createFromOms transaction', () => {
  const now = new Date('2026-08-18T00:00:00Z')
  const freshOrder = {
    id: 9n,
    outboundNo: 'OUT-OMS-1',
    customerId: 1n,
    warehouseCode: 'WMS-JHB-01',
    status: 'pending_pick',
    trackingNo: null,
    carrier: null,
    logisticsProduct: null,
    platform: null,
    remark: null,
    fbaNo: null,
    fbaWarehouse: null,
    sellerStoreName: null,
    takealotSellerId: null,
    takealotBookingRef: null,
    recipientJson: null,
    shipmentDueDate: null,
    appointmentDate: null,
    shippedAt: null,
    deliveredAt: null,
    podCode: null,
    createdAt: now,
    updatedAt: now,
    items: [{ sku: 'SKU-A', productName: 'Widget', qty: 2, productId: 2n }],
    attachments: [],
  }

  it('locks warehouse stock, holdings, balance and charges in one transaction', async () => {
    const billing = { recordOutboundCharges: jest.fn().mockResolvedValue([]) }
    const prisma: any = {
      customer: { findUnique: jest.fn() },
      outboundOrder: { findUnique: jest.fn() },
      product: { findUnique: jest.fn() },
      customerSkuInventory: { findMany: jest.fn().mockResolvedValue([{id:11n,sku:'SKU-A',quantity:10}]), findUnique: jest.fn() },
      $transaction: jest.fn(),
    }
    const service = new OutboundService(
      prisma,
      billing as any,
      {} as any,
      {
        deductLocationQtyFifo: jest.fn().mockResolvedValue([{ inventoryLocationId: 1001n, qty: 2 }]),
        shipDeductWarehouse: jest.fn(),
        restoreLocationQty: jest.fn(),
      } as any,
      {
        write: jest.fn(),
        read: jest.fn(),
      } as any,
      { log: jest.fn() } as any,
    )

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customerSkuInventory: {
        findUnique: jest.fn().mockResolvedValue({ id: 11n, quantity: 10 }),
        updateMany: jest.fn().mockResolvedValue({count:1}),
      },
      customer: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      outboundOrder: { findUnique: jest.fn().mockResolvedValue(freshOrder) },
    }
    prisma.$transaction.mockImplementation(async (work: any) => work(tx))
    prisma.customer.findUnique.mockResolvedValue({
      id: 1n,
      customerCode: 'CUST-1',
      customerName: 'Acme',
      status: 1,
      balance: 1000,
    })
    prisma.outboundOrder.findUnique.mockResolvedValue(null)
    prisma.product.findUnique.mockResolvedValue({ id: 2n, sku: 'SKU-A', productName: 'Widget' })
    prisma.customerSkuInventory.findUnique.mockResolvedValue({ id: 11n, quantity: 10 })
    const createSpy = jest.spyOn(service, 'create').mockResolvedValue({ id: 9 } as any)

    const result = await service.createFromOms({
      customerCode: 'CUST-1',
      warehouseCode: 'WMS-JHB-01',
      outboundNo: 'OUT-OMS-1',
      stockSource: 'catalog',
      items: [{ sku: 'SKU-A', qty: 2 }],
      preDeduct: {
        preDeductTotal: 12.5,
        lines: [{ type: 'handling', label: '出库操作费', amount: 12.5 }],
      },
    } as any)

    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({ outboundNo: 'OUT-OMS-1' }),
      undefined,
      tx,
    )
    expect(tx.customerSkuInventory.updateMany).toHaveBeenCalledWith({
      where: { id: 11n, quantity: { gte: 2 } },
      data: { quantity: { decrement: 2 } },
    })
    expect(tx.customer.updateMany).toHaveBeenCalledWith({
      where: { id: 1n, status: 1, balance: { gte: 12.5 } },
      data: { balance: { decrement: 12.5 } },
    })
    expect(billing.recordOutboundCharges).toHaveBeenCalledWith(
      expect.objectContaining({ outboundNo: 'OUT-OMS-1', customerId: 1 }),
      tx,
    )
    expect(result.idempotent).toBe(false)
    expect((result as { erpId?: number }).erpId).toBe(9)
  })
})

describe('OutboundService P0 pick allocation', () => {
  const order = {
    id: 1n,
    outboundNo: 'OUT-P0-1',
    warehouseCode: 'WMS-JHB-01',
    status: 'picking',
    pickerId: 8n,
    pickingStartedAt: null,
    items: [{ id: 11n, productId: 21n, sku: 'SKU-P0', productName: 'P0', qty: 5, pickedQty: 0, locationCode: null }],
  }

  function buildPickService() {
    const tx: any = {
      warehouseLocation: {
        findFirst: jest.fn(({ where }: any) => Promise.resolve({ id: where.locationCode === 'A-01' ? 101n : 102n })),
      },
      inventoryLocation: {
        findMany: jest.fn(({ where }: any) => Promise.resolve([{ id: where.locationId + 1000n, qty: 10 }])),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      outboundPickAllocation: { create: jest.fn().mockResolvedValue({}) },
      outboundOrderItem: { update: jest.fn().mockResolvedValue({}) },
      outboundOrder: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    }
    const prisma: any = {
      outboundOrder: { findUnique: jest.fn().mockResolvedValue(order) },
      $transaction: jest.fn((work: any) => work(tx)),
    }
    const opLog = { log: jest.fn().mockResolvedValue(undefined) }
    const inventoryMutation = {
      deductLocationQtyFifo: jest.fn().mockResolvedValue([{ inventoryLocationId: 1101n, qty: 3 }]),
    }
    const service = new OutboundService(
      prisma,
      {} as any,
      {} as any,
      inventoryMutation as any,
      {} as any,
      opLog as any,
    )
    return { service, prisma, tx, opLog, inventoryMutation }
  }

  it('rejects a partial pick instead of completing the order', async () => {
    const { service, prisma } = buildPickService()
    await expect(service.pick(1, {
      items: [{ id: 11, allocations: [{ locationCode: 'A-01', qty: 4 }] }],
    })).rejects.toThrow('必须完整拣货')
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('deducts every allocated location atomically and records the split', async () => {
    const { service, tx, opLog, inventoryMutation } = buildPickService()
    inventoryMutation.deductLocationQtyFifo
      .mockResolvedValueOnce([{ inventoryLocationId: 1101n, qty: 2 }])
      .mockResolvedValueOnce([{ inventoryLocationId: 1102n, qty: 3 }])
    await expect(service.pick(1, {
      pickSource: 'pda',
      items: [{
        id: 11,
        allocations: [
          { locationCode: 'a-01', qty: 2 },
          { locationCode: 'B-01', qty: 3 },
        ],
      }],
    }, 8)).resolves.toMatchObject({ status: 'picked' })

    expect(inventoryMutation.deductLocationQtyFifo).toHaveBeenCalledTimes(2)
    expect(tx.outboundPickAllocation.create).toHaveBeenCalledTimes(2)
    expect(tx.outboundOrderItem.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ pickedQty: 5, locationCode: 'A-01' }),
    }))
    expect(opLog.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'pick' }))
  })

  it('rejects PDA pick when the operator is not the assigned picker', async () => {
    const { service, prisma } = buildPickService()
    await expect(service.pick(1, {
      pickSource: 'pda',
      items: [{ id: 11, allocations: [{ locationCode: 'A-01', qty: 5 }] }],
    }, 99)).rejects.toThrow('该出库单已分配给其他拣货员，不能扫描')
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('aborts when another device has already changed the order state', async () => {
    const { service, tx, opLog } = buildPickService()
    tx.outboundOrder.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(service.pick(1, {
      items: [{ id: 11, allocations: [{ locationCode: 'A-01', qty: 5 }] }],
    })).rejects.toThrow('状态已变化')
    expect(opLog.log).not.toHaveBeenCalled()
  })
})

describe('OutboundService delivery outcomes', () => {
  it('rejects delivery updates before the order is shipped', async () => {
    const prisma: any = {
      outboundOrder: {
        findUnique: jest.fn().mockResolvedValue({ id: 1n, status: 'packed', outboundNo: 'OUT-1' }),
        update: jest.fn(),
      },
    }
    const service = new OutboundService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any)
    await expect(service.deliver(1, { outcome: 'delivery_failed' })).rejects.toThrow(
      '仅已发运、部分签收或派送失败的出库单可更新派送结果',
    )
    expect(prisma.outboundOrder.update).not.toHaveBeenCalled()
  })
})

describe('OutboundService.assignPicker', () => {
  function serviceWithUsers() {
    const prisma: any = {
      sysUser: { findUnique: jest.fn() },
      sysUserPermission: { findMany: jest.fn().mockResolvedValue([]) },
      sysRolePermission: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
      outboundOrder: { findMany: jest.fn(), updateMany: jest.fn() },
    }
    prisma.$transaction = jest.fn((work: any) => work(prisma))
    const service = new OutboundService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any)
    return { service, prisma }
  }

  it('rejects office jobs such as ops manager', async () => {
    const { service, prisma } = serviceWithUsers()
    prisma.sysUser.findUnique.mockResolvedValue({
      id: 3n,
      status: 1,
      roleCode: 'ops_manager',
      realName: '赵敏',
      username: 'zhaomin',
    })
    await expect(service.assignPicker([1], 3)).rejects.toThrow('仓储职位')
    expect(prisma.outboundOrder.updateMany).not.toHaveBeenCalled()
  })

  it('allows warehouse staff', async () => {
    const { service, prisma } = serviceWithUsers()
    prisma.sysUser.findUnique.mockResolvedValue({
      id: 8n,
      status: 1,
      roleCode: 'warehouse',
      realName: '张仓管',
      username: 'warehouse',
      workstation: '工位A',
    })
    prisma.outboundOrder.findMany.mockResolvedValue([{ id: 1n, outboundNo: 'OB1', status: 'pending_pick' }])
    prisma.outboundOrder.updateMany.mockResolvedValue({ count: 1 })
    await expect(service.assignPicker([1], 8)).resolves.toMatchObject({
      pickerId: 8,
      pickerName: '张仓管',
      pickerWorkstation: '工位A',
    })
  })

  it('reassigns a picking order without restarting its picking time', async () => {
    const { service, prisma } = serviceWithUsers()
    prisma.sysUser.findUnique.mockResolvedValue({ id: 8n, status: 1, roleCode: 'warehouse', username: 'warehouse' })
    prisma.outboundOrder.findMany.mockResolvedValue([{ id: 1n, outboundNo: 'OB1', status: 'picking', pickerId: 3n }])
    prisma.outboundOrder.updateMany.mockResolvedValue({ count: 1 })

    await expect(service.assignPicker([1], 8)).resolves.toMatchObject({ pickerId: 8 })
    expect(prisma.outboundOrder.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1n] }, status: 'picking' },
      data: { pickerId: 8n },
    })
  })

  it('rejects reassignment after picking is complete', async () => {
    const { service, prisma } = serviceWithUsers()
    prisma.sysUser.findUnique.mockResolvedValue({ id: 8n, status: 1, roleCode: 'warehouse', username: 'warehouse' })
    prisma.outboundOrder.findMany.mockResolvedValue([{ id: 1n, outboundNo: 'OB1', status: 'picked' }])

    await expect(service.assignPicker([1], 8)).rejects.toThrow('仅待拣货或拣货中状态')
    expect(prisma.outboundOrder.updateMany).not.toHaveBeenCalled()
  })
})
