import { BadRequestException } from '@nestjs/common'
import { OutboundService } from './outbound.service'

describe('OutboundService.create atomic stock reservation', () => {
  function buildService(availableQty: number) {
    let avail = availableQty
    let locked = 0
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      warehouse: { findUnique: jest.fn().mockResolvedValue({ warehouseCode: 'WMS-JHB-01', requiredOutboundFiles: null }) },
      inventory: {
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (avail < where.availableQty.gte) return { count: 0 }
          avail -= data.availableQty.decrement
          locked += data.lockedQty.increment
          return { count: 1 }
        }),
        findUnique: jest.fn(async () => ({ id: 10n, availableQty: avail, lockedQty: locked })),
      },
      outboundOrder: {
        create: jest.fn(async ({ data }: any) => ({
          id: 99n,
          ...data,
          items: data.items.create.map((it: any, idx: number) => ({ id: BigInt(idx + 1), ...it })),
          attachments: [],
        })),
        findUnique: jest.fn(async () => ({
          id: 99n,
          outboundNo: 'OB-TEST-1',
          warehouseCode: 'WMS-JHB-01',
          items: [{ id: 1n, productId: 5n, sku: 'SKU-1', qty: 3 }],
          attachments: [],
        })),
      },
    }
    const prisma = {
      warehouse: { findUnique: jest.fn().mockResolvedValue({ warehouseCode: 'WMS-JHB-01', requiredOutboundFiles: null }) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    }
    const service = Object.create(OutboundService.prototype) as OutboundService
    Object.assign(service, {
      prisma,
      enrichOrders: jest.fn(async (orders: any[]) => orders),
    })
    return { service, tx, getState: () => ({ avail, locked }) }
  }

  it('aggregates duplicate SKU lines and rejects oversell atomically under FOR UPDATE', async () => {
    const { service, tx, getState } = buildService(4)
    await expect(
      service.create({
        warehouseCode: 'WMS-JHB-01',
        outboundNo: 'OB-DUP-1',
        items: [
          { productId: 5, sku: 'SKU-1', qty: 3 },
          { productId: 5, sku: 'SKU-1', qty: 3 },
        ],
      } as any),
    ).rejects.toThrow(BadRequestException)

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
    expect(tx.inventory.updateMany).toHaveBeenCalledWith({
      where: { productId: 5n, warehouseCode: 'WMS-JHB-01', availableQty: { gte: 6 } },
      data: { availableQty: { decrement: 6 }, lockedQty: { increment: 6 } },
    })
    expect(tx.outboundOrder.create).not.toHaveBeenCalled()
    expect(getState()).toEqual({ avail: 4, locked: 0 })
  })

  it('atomically reserves aggregated demand in deterministic order', async () => {
    const { service, tx, getState } = buildService(10)
    await service.create({
      warehouseCode: 'WMS-JHB-01',
      outboundNo: 'OB-OK-1',
      items: [
        { productId: 5, sku: 'SKU-1', qty: 2 },
        { productId: 5, sku: 'SKU-1', qty: 3 },
      ],
    } as any)

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
    expect(getState()).toEqual({ avail: 5, locked: 5 })
  })
})
