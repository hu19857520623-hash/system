import { InboundService } from './inbound.service'
import { omsAsnControl, omsAsnVersion } from './oms-asn-control.util'

function fixture(status = 'pending_receipt', overrides: Record<string, any> = {}) {
  const events: string[] = []
  const order: any = {
    id: 1n,
    inboundNo: 'TEST-ASN',
    status,
    omsCustomerCode: 'TKL9069',
    warehouseCode: 'WMS-JHB-01',
    trackingNo: null,
    referenceNo: null,
    arrivedAt: null,
    receivedAt: null,
    qcAt: null,
    putawayAt: null,
    receivedCartonCount: 0,
    items: [{ id: 1n, sku: 'A', productId: 1n, expectedQty: 10, actualQty: null, putawayQty: 0 }],
    cartons: [
      { id: 11n, boxSeq: 1, boxCode: 'BX-TEST-01', status: 'pending', workStatus: 'pending_receive', receivedAt: null, countedAt: null, actualQty: null, putawayQty: 0, putawayAt: null, items: [{ sku: 'A', qty: 10 }] },
    ],
    ...overrides,
  }
  const tx: any = {
    $queryRaw: jest.fn(async (parts: TemplateStringsArray) => {
      events.push(parts.join('?'))
      return []
    }),
    warehouse: { findUnique: jest.fn(async () => ({ warehouseType: 'wms' })) },
    inboundOrder: {
      findUnique: jest.fn(async () => {
        events.push('read')
        return order
      }),
      update: jest.fn(async ({ data }) => ({ ...order, ...data, items: order.items, cartons: order.cartons })),
      findUniqueOrThrow: jest.fn(async () => ({ ...order, status: 'pending_receipt' })),
    },
    inboundCarton: {
      updateMany: jest.fn(async () => ({ count: order.cartons.length })),
      deleteMany: jest.fn(),
    },
    inboundBoxCodeRegistry: {
      upsert: jest.fn(async () => ({})),
      updateMany: jest.fn(async () => ({ count: order.cartons.length })),
    },
    inboundPutawayItem: { count: jest.fn(async () => 0) },
    inventoryBox: { count: jest.fn(async () => 0) },
    inventoryLog: { count: jest.fn(async () => 0) },
    inboundCartonCountDraft: { count: jest.fn(async () => 0) },
    inboundCartonException: { count: jest.fn(async () => 0) },
    mingruiShipment: { findFirst: jest.fn(async () => null) },
    inboundOrderItem: { deleteMany: jest.fn() },
    operationLog: { create: jest.fn(), findFirst: jest.fn(async () => null) },
  }
  const db: any = { $transaction: jest.fn(async (fn: any) => fn(tx)) }
  const service: any = new InboundService(db, null as any, null as any, null as any, null as any, null as any)
  jest.spyOn(service, 'mapInboundForOms').mockImplementation((value: any) => ({
    inboundNo: value.inboundNo,
    status: value.status,
    omsStatus: value.status === 'cancelled' ? 'voided' : 'on_the_way',
  }))
  jest.spyOn(service, 'pushInboundStatusToOms').mockResolvedValue(true)
  const cancelBody = {
    customerCode: 'TKL9069',
    clientRequestId: '4b9f78d8-4688-47a3-a46d-222222222222',
    expectedVersion: omsAsnVersion(order),
    confirmNotShipped: true,
    operatorAccount: 'customer01',
    operatorName: '测试客户',
    source: 'oms_customer_portal',
  }
  return { service, db, tx, order, events, cancelBody }
}

describe('OMS 入库单下发后权限锁定与自主作废实时校验', () => {
  it('成功下发 ERP 后禁止客户修改原始入库单', async () => {
    const f = fixture('pending_receipt')
    await expect(
      f.service.updateAsnFromOms('TEST-ASN', { ...f.cancelBody, items: [{ sku: 'A', qty: 20 }] }),
    ).rejects.toThrow('禁止客户修改')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
  })

  it('已作废入库单永久禁止恢复或重新下发', async () => {
    const f = fixture('cancelled')
    await expect(
      f.service.reactivateAsnFromOms('TEST-ASN', { ...f.cancelBody, items: [{ sku: 'A', qty: 10 }] }),
    ).rejects.toThrow('永久不可恢复或重新下发')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
  })

  it('未发货且未收货的在途入库单可自主作废，先锁单据再锁外箱，永久作废外箱码并留痕', async () => {
    const f = fixture('pending_receipt')
    const res = await f.service.cancelAsnFromOms('TEST-ASN', f.cancelBody)
    expect(res).toMatchObject({ status: 'cancelled', idempotent: false, syncPending: false })
    expect(f.events[0]).toContain('customer')
    expect(f.events[1]).toContain('inbound_order')
    expect(f.events[2]).toBe('read')
    expect(f.events[3]).toContain('inbound_carton')
    expect(f.tx.inboundCarton.updateMany).toHaveBeenCalledWith({
      where: { inboundId: 1n },
      data: { workStatus: 'voided' },
    })
    expect(f.tx.inboundBoxCodeRegistry.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { boxCode: 'BX-TEST-01' },
        update: expect.objectContaining({ status: 'voided' }),
      }),
    )
    expect(f.tx.operationLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'oms_asn_cancel',
        targetId: 'TEST-ASN',
        detail: expect.objectContaining({
          customerCode: 'TKL9069',
          operatorAccount: 'customer01',
          confirmNotShipped: true,
          forecastBoxCount: 1,
          forecastQty: 10,
          boxCodes: ['BX-TEST-01'],
          statusBefore: 'pending_receipt',
          statusAfter: 'cancelled',
        }),
      }),
    })
  })

  it('未勾选确认未发货时禁止作废', async () => {
    const f = fixture('pending_receipt')
    await expect(
      f.service.cancelAsnFromOms('TEST-ASN', { ...f.cancelBody, confirmNotShipped: false }),
    ).rejects.toThrow('尚未发出')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
  })

  it('任意一箱已收货或已有到仓记录时拒绝作废并返回明确中文提示', async () => {
    const f = fixture('pending_receipt', { receivedCartonCount: 1 })
    await expect(f.service.cancelAsnFromOms('TEST-ASN', f.cancelBody)).rejects.toThrow('该入库单已有货物到仓，无法作废。')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()

    const f2 = fixture('receiving')
    await expect(f2.service.cancelAsnFromOms('TEST-ASN', f2.cancelBody)).rejects.toThrow('该入库单已有货物到仓，无法作废。')
  })

  it('存在清点草稿或已进入清点流程时拒绝作废', async () => {
    const f = fixture('pending_receipt')
    f.tx.inboundCartonCountDraft.count.mockResolvedValue(1)
    await expect(f.service.cancelAsnFromOms('TEST-ASN', f.cancelBody)).rejects.toThrow('该入库单已进入清点流程，无法作废。')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
  })

  it('存在上架记录或库存入账记录时拒绝作废', async () => {
    const f = fixture('pending_receipt')
    f.tx.inventoryBox.count.mockResolvedValue(1)
    await expect(f.service.cancelAsnFromOms('TEST-ASN', f.cancelBody)).rejects.toThrow('该入库单已有商品上架，无法作废。')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
  })

  it('存在明确发货物流记录时拒绝作废；仅有参考号（非物流单号）时允许作废', async () => {
    const fShipment = fixture('pending_receipt')
    fShipment.tx.mingruiShipment.findFirst.mockResolvedValue({ id: 9n, shipmentNo: 'MR-001', status: 'shipped' })
    await expect(fShipment.service.cancelAsnFromOms('TEST-ASN', fShipment.cancelBody)).rejects.toThrow('该入库单已有发货记录，无法作废。')

    const fTrack = fixture('pending_receipt', { trackingNo: 'TRACK-8888', referenceNo: 'REF-1' })
    await expect(fTrack.service.cancelAsnFromOms('TEST-ASN', fTrack.cancelBody)).rejects.toThrow('该入库单已有发货记录，无法作废。')

    const fRefOnly = fixture('pending_receipt', { trackingNo: 'REF-1', referenceNo: 'REF-1' })
    await expect(fRefOnly.service.cancelAsnFromOms('TEST-ASN', fRefOnly.cancelBody)).resolves.toMatchObject({ status: 'cancelled' })
  })

  it('已作废入库单禁止重复作废（非同一幂等请求）', async () => {
    const f = fixture('cancelled')
    await expect(f.service.cancelAsnFromOms('TEST-ASN', f.cancelBody)).rejects.toThrow('该入库单已作废，请勿重复操作。')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
    expect(f.tx.operationLog.create).not.toHaveBeenCalled()
  })

  it('同一幂等作废请求重复提交不产生重复日志，仅补发通知', async () => {
    const f = fixture('cancelled')
    f.service.pushInboundStatusToOms.mockResolvedValue(false)
    f.tx.operationLog.findFirst.mockResolvedValue({
      targetId: 'TEST-ASN',
      detail: omsAsnControl('TEST-ASN', 'cancel', f.cancelBody),
    })
    await expect(f.service.cancelAsnFromOms('TEST-ASN', f.cancelBody)).resolves.toMatchObject({
      status: 'cancelled',
      idempotent: true,
      syncPending: true,
    })
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
    expect(f.tx.operationLog.create).not.toHaveBeenCalled()
    expect(f.service.pushInboundStatusToOms).toHaveBeenCalledWith('TEST-ASN')
  })

  it('状态版本号过期时返回“入库单状态已更新，请刷新后重新操作。”', async () => {
    const f = fixture('pending_receipt')
    await expect(
      f.service.cancelAsnFromOms('TEST-ASN', { ...f.cancelBody, expectedVersion: '0'.repeat(64) }),
    ).rejects.toThrow('入库单状态已更新，请刷新后重新操作。')
    expect(f.tx.inboundOrder.update).not.toHaveBeenCalled()
  })
})
