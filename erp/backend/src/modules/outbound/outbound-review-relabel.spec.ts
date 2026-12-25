import { BadRequestException } from '@nestjs/common'
import { OutboundService } from './outbound.service'

describe('OutboundService combined review & relabel station', () => {
  function setup(orderOverrides: Record<string, any> = {}) {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1n }]),
      outboundOrder: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1n,
          outboundNo: 'OB-20261225-001',
          status: 'picked',
          pickedAt: new Date('2026-12-25T08:00:00Z'),
          needsRelabel: true,
          relabelConfirmedAt: null,
          reviewerId: null,
          reviewedAt: null,
          items: [
            { id: 10n, sku: 'SKU-A', qty: 2, pickedQty: 2, needsRelabel: true, oldBarcode: null },
            { id: 11n, sku: 'SKU-B', qty: 1, pickedQty: 1, needsRelabel: false, oldBarcode: null },
          ],
          ...orderOverrides,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      outboundOrderItem: {
        update: jest.fn().mockResolvedValue({}),
      },
      operationLog: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
    }
    const prisma = {
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    } as any
    const service = new OutboundService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any)
    jest.spyOn(service, 'detail').mockResolvedValue({ id: 1, status: 'reviewing' } as any)
    return { service, tx }
  }

  it('saves combined review + relabel result while keeping status reviewing for separate packing', async () => {
    const { service, tx } = setup()
    const res = await service.completeReviewRelabel(
      1,
      {
        clientRequestId: 'rev-1',
        printedCount: 2,
        items: [
          { id: 10, scannedQty: 2, scannedCode: 'SKU-A', printedLabels: 2 },
          { id: 11, scannedQty: 1, scannedCode: 'SKU-B', printedLabels: 0 },
        ],
      },
      42,
    )

    expect(res).toEqual({ id: 1, status: 'reviewing' })
    expect(tx.outboundOrderItem.update).toHaveBeenCalledTimes(2)
    expect(tx.outboundOrder.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1n },
        data: expect.objectContaining({
          status: 'reviewing',
          reviewerId: 42n,
          reviewSource: 'pick_list',
          relabelPrintCount: { increment: 2 },
        }),
      }),
    )
    const updateArg = tx.outboundOrder.update.mock.calls[0][0].data
    expect(updateArg.reviewedAt).toBeInstanceOf(Date)
    expect(updateArg.relabelConfirmedAt).toBeInstanceOf(Date)
    expect(tx.operationLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          module: 'outbound',
          action: 'complete_review_relabel',
          clientRequestId: 'rev-1',
        }),
      }),
    )
  })

  it('rejects incomplete scans before saving review-relabel result', async () => {
    const { service, tx } = setup()
    await expect(
      service.completeReviewRelabel(
        1,
        {
          items: [
            { id: 10, scannedQty: 1, scannedCode: 'SKU-A' },
            { id: 11, scannedQty: 1, scannedCode: 'SKU-B' },
          ],
        },
        42,
      ),
    ).rejects.toThrow(BadRequestException)
    expect(tx.outboundOrder.update).not.toHaveBeenCalled()
  })

  it('treats duplicate clientRequestId as idempotent replay without double incrementing print count', async () => {
    const { service, tx } = setup()
    tx.operationLog.findFirst.mockResolvedValueOnce({ id: 999n })
    await service.completeReviewRelabel(
      1,
      {
        clientRequestId: 'rev-dup',
        printedCount: 2,
        items: [
          { id: 10, scannedQty: 2, scannedCode: 'SKU-A' },
          { id: 11, scannedQty: 1, scannedCode: 'SKU-B' },
        ],
      },
      42,
    )
    expect(tx.outboundOrder.update).not.toHaveBeenCalled()
  })

  it('rejects unpicked legacy pending_relabel orders so picking cannot be bypassed', async () => {
    const { service, tx } = setup({
      status: 'pending_relabel',
      pickedAt: null,
      items: [
        { id: 10n, sku: 'SKU-A', qty: 2, pickedQty: 0, needsRelabel: true, oldBarcode: null },
      ],
    })
    await expect(
      service.completeReviewRelabel(
        1,
        {
          items: [{ id: 10, scannedQty: 2, scannedCode: 'SKU-A' }],
        },
        42,
      ),
    ).rejects.toThrow('尚未完成拣货')
    expect(tx.outboundOrder.update).not.toHaveBeenCalled()
  })
})
