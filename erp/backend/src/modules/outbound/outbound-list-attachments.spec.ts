import { OutboundService } from './outbound.service'

describe('outbound list attachment downloads', () => {
  it('returns every original upload including the source SKU label PDF', async () => {
    const attachments = [
      { id: 29, fileType: 'outerLabel', fileName: 'shipping_labels.pdf' },
      { id: 30, fileType: 'skuLabel', fileName: 'product_labels.pdf', labelRole: 'sourceDocument' },
      { id: 31, fileType: 'deliveryList', fileName: 'shipping_note.pdf' },
      { id: 32, fileType: 'appointment', fileName: 'appointment.pdf' },
    ]
    const service = Object.create(OutboundService.prototype) as OutboundService
    Object.assign(service, {
      prisma: { outboundOrder: {
        findMany: jest.fn().mockImplementation(async () => [{
          id: 54, status: 'picking', attachments,
        }]),
        count: jest.fn().mockResolvedValue(1),
      } },
      buildListWhere: jest.fn().mockReturnValue({}),
      enrichOrders: jest.fn().mockImplementation(async rows => rows),
    })
    const result = await service.list({ page: 1, pageSize: 10 })
    expect(result.items[0].attachments.map((a: any) => a.fileType)).toEqual(['outerLabel', 'skuLabel', 'deliveryList', 'appointment'])
    expect((service as any).prisma.outboundOrder.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({ attachments: expect.objectContaining({ where: { OR: [
        { fileType: { not: 'skuLabel' } }, { labelRole: 'sourceDocument' }, { labelRole: null, sku: null, unitIndex: null },
      ] } }) }),
    }))
    expect(result.items[0].attachments[0].id).toBe(29)
  })
})

describe('出库待换标和复核队列', () => {
  it('把历史未换标单放入待换标，同时保留搜索和复核筛选条件', async () => {
    const legacy = { id: 1n, outboundNo: 'OB-1', status: 'reviewing', needsRelabel: true, relabelConfirmedAt: null }
    const findMany = jest.fn().mockResolvedValue([legacy])
    const count = jest.fn().mockResolvedValue(1)
    const service = new OutboundService(
      { outboundOrder: { findMany, count } } as any,
      {} as any, {} as any, {} as any, {} as any, {} as any,
    )
    await expect(service.list({ status: 'pending_relabel', keyword: 'OB-1' }))
      .resolves.toMatchObject({ items: [{ status: 'pending_relabel' }], total: 1 })
    const keyword = expect.objectContaining({ OR: expect.arrayContaining([{ outboundNo: { contains: 'OB-1' } }]) })
    const pendingRelabel = { OR: [
      { status: 'pending_relabel' },
      { status: { in: ['picked', 'reviewing'] }, needsRelabel: true, relabelConfirmedAt: null },
    ] }
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [keyword, pendingRelabel] } }))
    expect(count).toHaveBeenCalledWith({ where: { AND: [keyword, pendingRelabel] } })

    findMany.mockResolvedValue([{ ...legacy, relabelConfirmedAt: new Date() }])
    await expect(service.list({ status: 'reviewing', keyword: 'OB-1' }))
      .resolves.toMatchObject({ items: [{ status: 'reviewing' }], total: 1 })
    expect(count).toHaveBeenCalledWith({ where: { AND: [keyword, {
      status: 'reviewing',
      OR: [{ needsRelabel: false }, { relabelConfirmedAt: { not: null } }],
    }] } })
  })
})
