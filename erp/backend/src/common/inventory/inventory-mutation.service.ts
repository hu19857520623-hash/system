import { BadRequestException, Injectable } from '@nestjs/common'
import { lotBatchNo, roundMoney, unitCostRmb } from './inventory-lot-cost.util'
import type {
  InventoryTx,
  LocationDeductLine,
  LocationStockParams,
  RestoreLocationParams,
  ShipDeductParams,
  StocktakeAdjustParams,
  WarehouseDeltaParams,
} from './inventory-mutation.types'

@Injectable()
export class InventoryMutationService {
  /** Undo only an unallocated lot belonging to this receipt, never FIFO from other receipts. */
  async undoPutawayStock(tx: InventoryTx, params: { productId: bigint; sku: string; warehouseCode: string; locationId: bigint; inboundNo: string; qty: number; operatorId?: number; reason: string }) {
    await tx.$queryRaw`SELECT id FROM inventory WHERE product_id = ${params.productId} AND warehouse_code = ${params.warehouseCode} FOR UPDATE`
    const warehouse = await tx.inventory.findUnique({ where: { productId_warehouseCode: { productId: params.productId, warehouseCode: params.warehouseCode } } })
    if (!warehouse || warehouse.lockedQty > 0 || warehouse.availableQty < params.qty) throw new BadRequestException('库存已锁定或可用数量不足，请交主管处理')
    const lot = await tx.inventoryLocation.findFirst({ where: { productId: params.productId, warehouseCode: params.warehouseCode, locationId: params.locationId, inboundNo: params.inboundNo, batchNo: params.inboundNo } })
    if (!lot || lot.qty < params.qty) throw new BadRequestException('该入库批次库位库存不足，可能已拣货或移库，请交主管处理')
    const changed = await tx.inventoryLocation.updateMany({ where: { id: lot.id, qty: { gte: params.qty } }, data: { qty: { decrement: params.qty } } })
    if (changed.count !== 1) throw new BadRequestException('库位库存已变化，请刷新重试')
    await this.applyWarehouseQtyDelta(tx, { productId: params.productId, sku: params.sku, warehouseCode: params.warehouseCode, diff: -params.qty, operatorId: params.operatorId, changeType: 'putaway_undo', referenceNo: params.inboundNo, remark: params.reason })
    await this.refreshAvgCost(tx, params.productId, params.warehouseCode)
  }

  /** 仓级库存增减并写 InventoryLog */
  async applyWarehouseQtyDelta(tx: InventoryTx, params: WarehouseDeltaParams) {
    const { productId, sku, warehouseCode, diff, operatorId, changeType, remark, referenceNo } = params
    if (diff === 0) return

    if (typeof (tx as any).$queryRaw === 'function') {
      await tx.$queryRaw`
        SELECT id FROM inventory
        WHERE product_id = ${productId} AND warehouse_code = ${warehouseCode}
        FOR UPDATE
      `
    }

    const whInv = await tx.inventory.findUnique({
      where: { productId_warehouseCode: { productId, warehouseCode } },
    })
    const before = whInv?.totalQty ?? 0
    const after = before + diff

    if (after < 0) throw new BadRequestException('仓库库存不足，无法减少')
    if (whInv && after < whInv.lockedQty) {
      throw new BadRequestException(`调整后总量 ${after} 低于锁定数量 ${whInv.lockedQty}`)
    }

    if (whInv) {
      await tx.inventory.update({
        where: { id: whInv.id },
        data: {
          totalQty: after,
          availableQty: whInv.availableQty + diff,
        },
      })
    } else if (diff > 0) {
      await tx.inventory.create({
        data: {
          productId,
          sku,
          warehouseCode,
          totalQty: after,
          availableQty: after,
        },
      })
    } else {
      throw new BadRequestException('仓库库存不存在')
    }

    return tx.inventoryLog.create({
      data: {
        productId,
        sku,
        warehouseCode,
        changeType,
        changeQty: diff,
        beforeQty: before,
        afterQty: after,
        referenceNo: referenceNo || null,
        operatorId: operatorId ? BigInt(operatorId) : undefined,
        remark: remark || null,
      },
    })
  }

  private money(v: unknown): number | null {
    if (v == null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? roundMoney(n) : null
  }

  private async refreshAvgCost(tx: InventoryTx, productId: bigint, warehouseCode: string) {
    const lots = await tx.inventoryLocation.findMany({
      where: { productId, warehouseCode, qty: { gt: 0 } },
      select: { qty: true, unitCostRmb: true },
    })
    const totalQty = lots.reduce((sum, lot) => sum + lot.qty, 0)
    const avg = totalQty > 0
      ? roundMoney(lots.reduce((sum, lot) => sum + lot.qty * Number(lot.unitCostRmb || 0), 0) / totalQty)
      : null
    await tx.inventory.updateMany({
      where: { productId, warehouseCode },
      data: { avgCostRmb: avg },
    })
  }

  /** 库位加库存（同入库批次累加，不同批次拆行）并同步仓级 */
  async addLocationStock(
    tx: InventoryTx,
    params: LocationStockParams,
    meta: { changeType: string; operatorId?: number; referenceNo?: string; remark?: string },
  ) {
    const inboundNo = String(params.inboundNo || '').trim() || null
    const batchNo = lotBatchNo(params.batchNo || inboundNo)
    const costRmb = this.money(params.costRmb)
    const seaFreightPerUnit = this.money(params.seaFreightPerUnit)
    const domesticFeePerUnit = this.money(params.domesticFeePerUnit)
    const unitCost = this.money(params.unitCostRmb) ?? unitCostRmb({
      costRmb,
      seaFreightPerUnit,
      domesticFeePerUnit,
    })

    if (typeof (tx as any).$queryRaw === 'function') {
      await tx.$queryRaw`
        SELECT id FROM inventory
        WHERE product_id = ${params.productId} AND warehouse_code = ${params.warehouseCode}
        FOR UPDATE
      `
    }

    const invLoc = batchNo
      ? await tx.inventoryLocation.findFirst({
          where: {
            productId: params.productId,
            locationId: params.locationId,
            batchNo,
          },
        })
      : null

    if (invLoc) {
      await tx.inventoryLocation.update({
        where: { id: invLoc.id },
        data: { qty: { increment: params.qty } },
      })
    } else {
      await tx.inventoryLocation.create({
        data: {
          productId: params.productId,
          sku: params.sku,
          warehouseCode: params.warehouseCode,
          locationId: params.locationId,
          locationCode: params.locationCode,
          qty: params.qty,
          batchNo,
          inboundNo,
          costRmb,
          seaFreightPerUnit,
          domesticFeePerUnit,
          unitCostRmb: unitCost,
          receivedAt: new Date(),
        },
      })
    }

    const log = await this.applyWarehouseQtyDelta(tx, {
      productId: params.productId,
      sku: params.sku,
      warehouseCode: params.warehouseCode,
      diff: params.qty,
      operatorId: meta.operatorId,
      changeType: meta.changeType,
      referenceNo: meta.referenceNo,
      remark: meta.remark ?? params.locationCode,
    })
    await this.refreshAvgCost(tx, params.productId, params.warehouseCode)
    return log
  }

  /** FIFO 扣减库位库存，返回各批次扣减明细 */
  async deductLocationQtyFifo(
    tx: InventoryTx,
    params: { locationId: bigint; sku: string; qty: number },
  ): Promise<LocationDeductLine[]> {
    const stocks = await tx.inventoryLocation.findMany({
      where: { locationId: params.locationId, sku: params.sku, qty: { gt: 0 } },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
    })
    const available = stocks.reduce((sum, stock) => sum + stock.qty, 0)
    if (available < params.qty) {
      throw new BadRequestException(`库位库存不足（可用 ${available}，需 ${params.qty}）`)
    }

    let remaining = params.qty
    const lines: LocationDeductLine[] = []
    for (const stock of stocks) {
      if (remaining <= 0) break
      const deductQty = Math.min(remaining, stock.qty)
      const deducted = await tx.inventoryLocation.updateMany({
        where: { id: stock.id, qty: { gte: deductQty } },
        data: { qty: { decrement: deductQty } },
      })
      if (deducted.count !== 1) {
        throw new BadRequestException('库位库存已变化，请刷新后重试')
      }
      lines.push({
        inventoryLocationId: stock.id,
        qty: deductQty,
        inboundNo: stock.inboundNo || null,
        batchNo: stock.batchNo || null,
        costRmb: stock.costRmb != null ? Number(stock.costRmb) : null,
        seaFreightPerUnit: stock.seaFreightPerUnit != null ? Number(stock.seaFreightPerUnit) : null,
        domesticFeePerUnit: stock.domesticFeePerUnit != null ? Number(stock.domesticFeePerUnit) : null,
        unitCostRmb: stock.unitCostRmb != null ? Number(stock.unitCostRmb) : null,
      })
      remaining -= deductQty
    }
    if (stocks[0]) {
      await this.refreshAvgCost(tx, stocks[0].productId, stocks[0].warehouseCode)
    }
    // 同步扣减该库位对应的按箱库存（FIFO），保留箱码与历史记录
    if ((tx as any).inventoryBox && typeof (tx as any).inventoryBox.findMany === 'function') {
      let boxRem = params.qty
      const boxes = await tx.inventoryBox.findMany({
        where: { locationId: params.locationId, sku: params.sku, remainingQty: { gt: 0 } },
        orderBy: [{ putawayAt: 'asc' }, { id: 'asc' }],
      })
      for (const box of boxes) {
        if (boxRem <= 0) break
        const deduct = Math.min(boxRem, box.remainingQty)
        const nextRem = box.remainingQty - deduct
        const nextOut = box.outboundQty + deduct
        const nextStatus = nextRem === 0 ? 'empty' : 'partial_out'
        await tx.inventoryBox.update({
          where: { id: box.id },
          data: { remainingQty: nextRem, outboundQty: nextOut, inventoryStatus: nextStatus },
        })
        await tx.inboundCarton.updateMany({
          where: { id: box.cartonId },
          data: { remainingQty: nextRem, inventoryStatus: nextStatus },
        })
        boxRem -= deduct
      }
    }
    return lines
  }

  /** 盘点审批：将库位库存调整到目标数量并同步仓级 */
  async adjustLocationToTarget(tx: InventoryTx, params: StocktakeAdjustParams) {
    await tx.$queryRaw`SELECT id FROM inventory WHERE product_id = ${params.productId} AND warehouse_code = ${params.warehouseCode} FOR UPDATE`
    const currentRows = await tx.inventoryLocation.findMany({
      where: { productId: params.productId, warehouseCode: params.warehouseCode, locationId: params.locationId,
        ...(params.inboundNos ? { inboundNo: { in: params.inboundNos } } : {}) },
      orderBy: { id: 'asc' },
    })
    if (!currentRows.length) {
      if (params.expectedQty === 0 && params.targetQty === 0) return
      throw new BadRequestException(`库位库存 ${params.locationCode}/${params.sku} 已不存在`)
    }

    const currentQty = currentRows.reduce((sum, row) => sum + row.qty, 0)
    if (params.expectedQty != null && currentQty !== params.expectedQty) {
      throw new BadRequestException(`${params.locationCode}/${params.sku} 库存已在盘点期间变化，请重新盘点后审批`)
    }
    const delta = params.targetQty - currentQty
    if (!delta) return

    if (delta > 0) {
      await tx.inventoryLocation.update({
        where: { id: currentRows[0].id },
        data: { qty: currentRows[0].qty + delta },
      })
    } else {
      let remaining = -delta
      for (const row of currentRows) {
        if (!remaining) break
        const deduct = Math.min(row.qty, remaining)
        await tx.inventoryLocation.update({
          where: { id: row.id },
          data: { qty: row.qty - deduct },
        })
        remaining -= deduct
      }
    }

    await this.applyWarehouseQtyDelta(tx, {
      productId: params.productId,
      sku: params.sku,
      warehouseCode: params.warehouseCode,
      diff: delta,
      operatorId: params.operatorId,
      changeType: 'stocktake',
      referenceNo: params.referenceNo,
      remark: `盘点调整 · ${params.locationCode}`,
    })
    await this.refreshAvgCost(tx, params.productId, params.warehouseCode)
  }

  /** 发运扣减：totalQty + lockedQty 同步减少 */
  async shipDeductWarehouse(tx: InventoryTx, params: ShipDeductParams) {
    if (typeof (tx as any).$queryRaw === 'function') {
      await tx.$queryRaw`
        SELECT id FROM inventory
        WHERE product_id = ${params.productId} AND warehouse_code = ${params.warehouseCode}
        FOR UPDATE
      `
    }
    const inv = await tx.inventory.findUnique({
      where: {
        productId_warehouseCode: { productId: params.productId, warehouseCode: params.warehouseCode },
      },
    })
    if (!inv || inv.lockedQty < params.qty || inv.totalQty < params.qty) {
      throw new BadRequestException(`${params.sku} 锁定库存不足`)
    }

    await tx.inventory.update({
      where: { id: inv.id },
      data: {
        totalQty: inv.totalQty - params.qty,
        lockedQty: inv.lockedQty - params.qty,
      },
    })

    return tx.inventoryLog.create({
      data: {
        productId: params.productId,
        sku: params.sku,
        warehouseCode: params.warehouseCode,
        changeType: 'outbound',
        changeQty: -params.qty,
        beforeQty: inv.totalQty,
        afterQty: inv.totalQty - params.qty,
        referenceNo: params.referenceNo,
        operatorId: params.operatorId ? BigInt(params.operatorId) : null,
        remark: params.remark ?? null,
      },
    })
  }

  /** 取消拣货：原路回补库位库存 */
  async restoreLocationQty(tx: InventoryTx, params: RestoreLocationParams) {
    const existing = params.inventoryLocationId
      ? await tx.inventoryLocation.findFirst({ where: { id: params.inventoryLocationId } })
      : null

    if (existing) {
      await tx.inventoryLocation.update({
        where: { id: existing.id },
        data: { qty: { increment: params.qty } },
      })
    } else {
      await tx.inventoryLocation.create({
        data: {
          productId: params.productId,
          sku: params.sku,
          warehouseCode: params.warehouseCode,
          locationId: params.locationId,
          locationCode: params.locationCode,
          qty: params.qty,
        },
      })
    }
    // 同步回补该库位对应的按箱库存（LIFO回补最近扣减的箱）
    if ((tx as any).inventoryBox && typeof (tx as any).inventoryBox.findMany === 'function') {
      let restoreRem = params.qty
      const boxes = await tx.inventoryBox.findMany({
        where: { locationId: params.locationId, sku: params.sku, outboundQty: { gt: 0 } },
        orderBy: [{ putawayAt: 'desc' }, { id: 'desc' }],
      })
      for (const box of boxes) {
        if (restoreRem <= 0) break
        const add = Math.min(restoreRem, box.outboundQty)
        const nextRem = box.remainingQty + add
        const nextOut = box.outboundQty - add
        const nextStatus = nextOut === 0 ? 'in_stock' : 'partial_out'
        await tx.inventoryBox.update({
          where: { id: box.id },
          data: { remainingQty: nextRem, outboundQty: nextOut, inventoryStatus: nextStatus },
        })
        await tx.inboundCarton.updateMany({
          where: { id: box.cartonId },
          data: { remainingQty: nextRem, inventoryStatus: nextStatus },
        })
        restoreRem -= add
      }
    }
  }
}
