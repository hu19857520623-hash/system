import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { PrismaService } from '../../common/prisma/prisma.service'
import { withDeadlockRetry } from '../../common/db/deadlock-retry.util'
import { InventoryMutationService } from '../../common/inventory/inventory-mutation.service'
import { notifyOms } from '../../common/oms-notify.util'
import { buildBoxLabelsPdfBuffer } from '../../common/labels/box-label-pdf.util'
import { PaginationDto, getPagination } from '../../common/dto/pagination.dto'
import { InboundFeeService } from './inbound-fee.service'
import { omsAsnVersion } from './oms-asn-control.util'
import { parseOmsInboundMeta, stripOmsSystemTags } from '../../common/oms-sync-meta.util'
import {
  EcomConfirmCountDto,
  EcomExceptionType,
  EcomPutawayBoxDto,
  EcomReceiveBoxDto,
  EcomReportExceptionDto,
  EcomResolveExceptionDto,
  EcomSaveCountDraftDto,
  EcomScanCountDto,
  EcomScanPutawayDto,
} from './dto/ecom-inbound.dto'

const COUNTING_LOCK_TTL_MS = 10 * 60 * 1000
const BLOCKING_EXCEPTION_TYPES = new Set<EcomExceptionType>([
  'mixed_box',
  'wrong_goods',
  'damaged',
  'empty_box',
  'voided_arrival',
])

const EXCEPTION_LABELS: Record<string, string> = {
  mixed_box: '混装',
  wrong_goods: '错货',
  damaged: '破损',
  empty_box: '空箱',
  label_damaged: '外箱标损坏',
  voided_arrival: '作废单异常到货',
  short: '少货',
  over: '多货',
  other: '其他异常',
}

const WORK_STATUS_LABELS: Record<string, string> = {
  pending_receive: '待收货',
  pending_count: '待清点',
  counting: '清点中',
  pending_putaway: '待上架',
  shelved: '已上架',
  exception_pending: '异常待处理',
  exception_resolved: '异常处理完成（待重新清点）',
  voided: '已作废',
}

export function isEcommerceInboundOrder(order: {
  businessMode?: string | null
  omsCustomerCode?: string | null
  sourceWarehouseCode?: string | null
}): boolean {
  if (order.businessMode === 'ecommerce') return true
  if (order.businessMode === 'pallet') return false
  return Boolean(
    String(order.omsCustomerCode || '').trim() && !String(order.sourceWarehouseCode || '').trim(),
  )
}

export function summarizeInboundCartons(
  order: { status: string; businessMode?: string | null; omsCustomerCode?: string | null; sourceWarehouseCode?: string | null },
  cartons: Array<{
    workStatus?: string | null
    status?: string | null
    forecastQty?: number | null
    actualQty?: number | null
    diffQty?: number | null
    putawayQty?: number | null
    receivedAt?: Date | null
  }>,
  items: Array<{ expectedQty: number; actualQty?: number | null; putawayQty?: number | null }>,
) {
  const forecastBoxCount = cartons.length
  const receivedBoxCount = cartons.filter(
    (c) =>
      c.workStatus !== 'pending_receive' &&
      c.workStatus !== 'voided' &&
      (Boolean(c.receivedAt) || c.status === 'received' || ['pending_count', 'counting', 'pending_putaway', 'shelved', 'exception_pending', 'exception_resolved'].includes(String(c.workStatus || ''))),
  ).length
  const countedBoxCount = cartons.filter((c) =>
    ['pending_putaway', 'shelved'].includes(String(c.workStatus || '')),
  ).length
  const shelvedBoxCount = cartons.filter((c) => c.workStatus === 'shelved').length
  const exceptionBoxCount = cartons.filter((c) => c.workStatus === 'exception_pending').length
  const unreceivedBoxCount = cartons.filter(
    (c) => (c.workStatus || (c.status === 'received' ? 'pending_count' : 'pending_receive')) === 'pending_receive',
  ).length
  const pendingPutawayBoxCount = cartons.filter((c) => c.workStatus === 'pending_putaway').length
  const countingBoxCount = cartons.filter((c) => c.workStatus === 'counting').length
  const pendingCountBoxCount = cartons.filter((c) => c.workStatus === 'pending_count').length

  const isEcom = isEcommerceInboundOrder(order)
  const forecastQty = items.reduce((s, i) => s + Number(i.expectedQty || 0), 0)
  const actualQty = isEcom && cartons.length
    ? cartons
        .filter((c) => ['pending_putaway', 'shelved'].includes(String(c.workStatus || '')))
        .reduce((s, c) => s + Number(c.actualQty ?? 0), 0)
    : items.reduce((s, i) => s + Number(i.actualQty ?? 0), 0)
  const putawayQty = isEcom && cartons.length
    ? cartons.reduce((s, c) => s + Number(c.putawayQty ?? 0), 0)
    : items.reduce((s, i) => s + Number(i.putawayQty ?? 0), 0)
  const shortDiffQty = cartons.reduce((s, c) => s + (Number(c.diffQty || 0) < 0 ? Math.abs(Number(c.diffQty || 0)) : 0), 0)
  const overDiffQty = cartons.reduce((s, c) => s + (Number(c.diffQty || 0) > 0 ? Number(c.diffQty || 0) : 0), 0)

  let progressStatus = order.status
  if (order.status === 'cancelled') progressStatus = 'cancelled'
  else if (isEcom && forecastBoxCount > 0) {
    if (shelvedBoxCount === forecastBoxCount && exceptionBoxCount === 0) progressStatus = 'completed'
    else if (shelvedBoxCount > 0) progressStatus = 'partial_putaway'
    else if (pendingPutawayBoxCount === forecastBoxCount && exceptionBoxCount === 0) progressStatus = 'pending_putaway'
    else if (countedBoxCount > 0) progressStatus = 'partial_counted'
    else if (receivedBoxCount > 0) progressStatus = 'partial_received'
    else progressStatus = 'pending_receipt'
  }

  return {
    businessMode: isEcom ? 'ecommerce' : 'pallet',
    forecastBoxCount,
    receivedBoxCount,
    countedBoxCount,
    shelvedBoxCount,
    exceptionBoxCount,
    unreceivedBoxCount,
    pendingPutawayBoxCount,
    countingBoxCount,
    pendingCountBoxCount,
    forecastQty,
    actualQty,
    putawayQty,
    shortDiffQty,
    overDiffQty,
    progressStatus,
  }
}

function roundDim(v: number): number {
  return Math.round(v * 100) / 100
}

function parseDim(v: unknown): number | null {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? roundDim(n) : null
}

@Injectable()
export class EcomInboundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventoryMutation: InventoryMutationService,
    private readonly inboundFee: InboundFeeService,
  ) {}

  private requireOperator(operatorId?: number): number {
    if (!Number.isSafeInteger(operatorId) || !operatorId || operatorId <= 0) {
      throw new ForbiddenException('请重新登录后进行仓库作业')
    }
    return operatorId
  }

  private async getOperatorName(tx: Prisma.TransactionClient, operatorId: number): Promise<string> {
    const user = await tx.sysUser.findUnique({
      where: { id: BigInt(operatorId) },
      select: { realName: true, username: true },
    })
    return user?.realName || user?.username || String(operatorId)
  }

  private async assertValidWarehouse(tx: Prisma.TransactionClient, warehouseCode: string) {
    const wh = await tx.warehouse.findUnique({ where: { warehouseCode } })
    if (!wh || wh.status !== 1 || wh.warehouseType !== 'wms') {
      throw new BadRequestException(`仓库 ${warehouseCode} 无效或已停用，请重新选择海外仓`)
    }
    return wh
  }

  private async loadCartonLockedByBoxCode(tx: Prisma.TransactionClient, rawBoxCode: string) {
    const boxCode = String(rawBoxCode || '').trim().toUpperCase()
    if (!boxCode) throw new BadRequestException('请扫描有效的外箱标')
    // 先定位外箱所属入库单，再按全局锁顺序先锁 inbound_order、后锁 inbound_carton，与 OMS 作废严格互斥且避免死锁
    const found = await tx.inboundCarton.findUnique({
      where: { boxCode },
      select: { id: true, inboundId: true },
    })
    if (!found) {
      throw new NotFoundException(`无效外箱标：${boxCode}`)
    }
    await tx.$queryRaw`SELECT id FROM inbound_order WHERE id = ${found.inboundId} FOR UPDATE`
    await tx.$queryRaw`SELECT id FROM inbound_carton WHERE id = ${found.id} FOR UPDATE`
    const carton = await tx.inboundCarton.findUnique({
      where: { id: found.id },
      include: {
        items: true,
        countDraft: true,
        order: { include: { items: true } },
      },
    })
    if (!carton) {
      throw new NotFoundException(`无效外箱标：${boxCode}`)
    }
    return carton
  }

  private assertEcommerceCartonScope(
    carton: {
      id?: bigint
      inboundId?: bigint
      boxCode: string
      sku?: string | null
      forecastQty?: number
      workStatus: string
      customerCode?: string | null
      warehouseCode: string | null
      items?: Array<{ sku: string; qty: number }>
      order: {
        id?: bigint
        inboundNo: string
        warehouseCode: string
        status: string
        businessMode: string | null
        omsCustomerCode: string | null
        sourceWarehouseCode: string | null
      }
    },
    warehouseCode: string,
    opts?: { allowVoided?: boolean },
  ) {
    if (!isEcommerceInboundOrder(carton.order)) {
      throw new BadRequestException(`外箱 ${carton.boxCode} 属于货盘入库单，请使用货盘入库入口`)
    }
    const wh = String(carton.warehouseCode || carton.order.warehouseCode || '').trim()
    if (wh.toUpperCase() !== warehouseCode.trim().toUpperCase()) {
      throw new BadRequestException(`该箱不属于当前仓库（归属仓库：${wh}）`)
    }
    if (!opts?.allowVoided && (carton.order.status === 'cancelled' || carton.workStatus === 'voided')) {
      const sku = String(carton.sku || carton.items?.[0]?.sku || '').trim()
      const forecastQty =
        Number(carton.forecastQty || 0) > 0
          ? Number(carton.forecastQty)
          : (carton.items || []).reduce((sum, item) => sum + Number(item.qty || 0), 0)
      throw new ConflictException({
        message: '该入库单已作废，请联系仓库主管处理',
        details: {
          errorCode: 'ORDER_VOIDED',
          voided: true,
          cartonId: carton.id != null ? Number(carton.id) : 0,
          boxCode: carton.boxCode,
          inboundId: carton.inboundId != null ? Number(carton.inboundId) : Number(carton.order.id || 0),
          inboundNo: carton.order.inboundNo,
          customerCode: carton.customerCode || carton.order.omsCustomerCode || null,
          warehouseCode: wh,
          sku,
          forecastQty,
          workStatus: 'voided',
          orderStatus: carton.order.status,
        },
      })
    }
  }

  private async resolveCartonProductAndSku(
    tx: Prisma.TransactionClient,
    carton: {
      id: bigint
      boxCode: string
      productId: bigint | null
      sku: string | null
      forecastQty: number
      isLegacyMixed: boolean
      items: Array<{ productId: bigint; sku: string; qty: number; inboundItemId: bigint | null }>
      order: { id: bigint; omsCustomerCode: string | null; items: Array<{ id: bigint; productId: bigint; sku: string }> }
    },
  ) {
    if (carton.isLegacyMixed) {
      throw new BadRequestException(`外箱 ${carton.boxCode} 为历史混装箱，请先在 ERP 异常管理拆分核对`)
    }
    const firstItem = carton.items[0]
    const productId = carton.productId ?? firstItem?.productId
    const sku = String(carton.sku || firstItem?.sku || '').trim()
    if (!productId || !sku) {
      throw new BadRequestException(`外箱 ${carton.boxCode} 缺少商品 SKU 绑定，请联系主管核对`)
    }
    const product = await tx.product.findUnique({ where: { id: productId } })
    if (!product) {
      throw new NotFoundException(`外箱 ${carton.boxCode} 关联商品 ${sku} 不存在`)
    }
    // Enforce customer owner isolation for SKU dimensions
    const orderCustomer = String(carton.order.omsCustomerCode || '').trim().toUpperCase()
    const productOwner = String(product.ownerCustomerCode || '').trim().toUpperCase()
    if (orderCustomer && productOwner && orderCustomer !== productOwner) {
      throw new BadRequestException(`外箱 ${carton.boxCode} 的商品货主与客户 ${orderCustomer} 不匹配，禁止串用数据`)
    }
    const orderItem =
      carton.order.items.find((i) => firstItem?.inboundItemId && i.id === firstItem.inboundItemId) ||
      carton.order.items.find((i) => i.productId === productId) ||
      carton.order.items.find((i) => i.sku.toUpperCase() === sku.toUpperCase())
    const forecastQty =
      carton.forecastQty > 0
        ? carton.forecastQty
        : carton.items.reduce((s, i) => s + Number(i.qty || 0), 0)
    return { product, sku: product.sku, forecastQty, orderItem }
  }

  private buildDimensionInfo(product: {
    measuredLengthCm: any
    measuredWidthCm: any
    measuredHeightCm: any
    measuredAt: Date | null
  }) {
    const lengthCm = parseDim(product.measuredLengthCm)
    const widthCm = parseDim(product.measuredWidthCm)
    const heightCm = parseDim(product.measuredHeightCm)
    const presentCount = [lengthCm, widthCm, heightCm].filter((v) => v != null).length
    const state: 'complete' | 'partial' | 'missing' =
      presentCount === 3 ? 'complete' : presentCount > 0 ? 'partial' : 'missing'
    return {
      state,
      hasHistory: state === 'complete',
      lockedByDefault: state === 'complete',
      lengthCm,
      widthCm,
      heightCm,
      measuredAt: product.measuredAt,
    }
  }

  /** Recompute order_item totals & order status purely from all cartons of this ecommerce order. */
  async recomputeEcommerceOrderFromCartons(
    tx: Prisma.TransactionClient,
    inboundId: bigint,
    operatorId?: number,
  ) {
    await tx.$queryRaw`SELECT id FROM inbound_order WHERE id = ${inboundId} FOR UPDATE`
    const order = await tx.inboundOrder.findUniqueOrThrow({
      where: { id: inboundId },
      include: {
        items: true,
        cartons: { include: { items: true }, orderBy: { boxSeq: 'asc' } },
      },
    })
    if (order.status === 'cancelled') return { order, summary: summarizeInboundCartons(order, order.cartons, order.items) }

    // Aggregate per-SKU actualQty and putawayQty across all cartons
    const actualByProduct = new Map<string, number>()
    const putawayByProduct = new Map<string, number>()
    for (const c of order.cartons) {
      const pid = c.productId ?? c.items[0]?.productId
      if (!pid) continue
      const key = pid.toString()
      if (['pending_putaway', 'shelved'].includes(c.workStatus)) {
        actualByProduct.set(key, (actualByProduct.get(key) || 0) + Number(c.actualQty ?? 0))
      }
      if (c.workStatus === 'shelved') {
        putawayByProduct.set(key, (putawayByProduct.get(key) || 0) + Number(c.putawayQty ?? 0))
      }
    }

    for (const item of order.items) {
      const key = item.productId.toString()
      const actualQty = actualByProduct.get(key) ?? 0
      const putawayQty = putawayByProduct.get(key) ?? 0
      const hasCounted = order.cartons.some(
        (c) => (c.productId ?? c.items[0]?.productId)?.toString() === key && ['pending_putaway', 'shelved'].includes(c.workStatus),
      )
      await tx.inboundOrderItem.update({
        where: { id: item.id },
        data: {
          actualQty: hasCounted ? actualQty : null,
          diffQty: hasCounted ? actualQty - item.expectedQty : 0,
          putawayQty,
          qcStatus: hasCounted ? 'pass' : item.qcStatus,
        },
      })
      item.actualQty = hasCounted ? actualQty : null
      item.diffQty = hasCounted ? actualQty - item.expectedQty : 0
      item.putawayQty = putawayQty
    }

    const activeCartons = order.cartons.filter((c) => c.workStatus !== 'voided')
    const receivedCount = activeCartons.filter((c) => c.workStatus !== 'pending_receive').length
    const shelvedCount = activeCartons.filter((c) => c.workStatus === 'shelved').length
    const pendingPutawayCount = activeCartons.filter((c) => c.workStatus === 'pending_putaway').length
    const exceptionCount = activeCartons.filter((c) => c.workStatus === 'exception_pending').length
    const unreceivedCount = activeCartons.filter((c) => c.workStatus === 'pending_receive').length
    const inCountCount = activeCartons.filter((c) => ['pending_count', 'counting', 'exception_resolved'].includes(c.workStatus)).length

    let nextStatus = order.status
    const now = new Date()
    const orderPatch: Prisma.InboundOrderUpdateInput = {
      receivedCartonCount: receivedCount,
    }
    if (receivedCount > 0 && !order.arrivedAt) {
      orderPatch.arrivedAt = now
      if (operatorId) orderPatch.arrivedBy = BigInt(operatorId)
    }
    if (receivedCount > 0 && !order.receivedAt) {
      orderPatch.receivedAt = now
      if (operatorId) orderPatch.receivedBy = BigInt(operatorId)
    }

    if (activeCartons.length > 0 && shelvedCount === activeCartons.length && exceptionCount === 0) {
      nextStatus = 'completed'
      orderPatch.putawayAt = now
      orderPatch.confirmedAt = now
      if (operatorId) {
        orderPatch.putawayBy = BigInt(operatorId)
        orderPatch.confirmedBy = BigInt(operatorId)
      }
    } else if (shelvedCount > 0) {
      nextStatus = 'partial_putaway'
    } else if (
      activeCartons.length > 0 &&
      pendingPutawayCount > 0 &&
      unreceivedCount === 0 &&
      inCountCount === 0 &&
      exceptionCount === 0
    ) {
      nextStatus = 'pending_putaway'
      if (!order.qcAt) {
        orderPatch.qcAt = now
        if (operatorId) orderPatch.qcBy = BigInt(operatorId)
      }
    } else if (receivedCount > 0) {
      nextStatus = 'receiving'
    } else {
      nextStatus = 'pending_receipt'
    }

    orderPatch.status = nextStatus
    const updated = await tx.inboundOrder.update({
      where: { id: order.id },
      data: orderPatch,
      include: { items: true, cartons: { include: { items: true }, orderBy: { boxSeq: 'asc' } } },
    })
    return {
      order: updated,
      summary: summarizeInboundCartons(updated, updated.cartons, updated.items),
    }
  }

  private toOmsInboundStatus(status: string): string {
    switch (status) {
      case 'pending_receipt':
      case 'pending_push':
      case 'push_failed':
      case 'pushed':
        return 'on_the_way'
      case 'arrived':
      case 'receiving':
        return 'receiving'
      case 'partial_putaway':
        return 'partial'
      case 'pending_putaway':
        return 'completed'
      case 'completed':
      case 'confirmed':
        return 'shelved'
      case 'exception':
        return 'exception'
      case 'cancelled':
        return 'voided'
      default:
        return status
    }
  }

  private async pushOmsSync(inboundNo: string, includeInventory = false) {
    try {
      const row = await this.prisma.inboundOrder.findUnique({
        where: { inboundNo },
        include: { items: true, cartons: { include: { items: true }, orderBy: { boxSeq: 'asc' } } },
      })
      if (!row || !row.omsCustomerCode) return true
      const omsStatus = this.toOmsInboundStatus(row.status)
      const meta = parseOmsInboundMeta(row.remark)
      const summary = summarizeInboundCartons(row, row.cartons, row.items)
      const payload = {
        id: Number(row.id),
        inboundNo: row.inboundNo,
        revision: omsAsnVersion(row),
        warehouseCode: row.warehouseCode,
        trackingNo: row.trackingNo,
        status: row.status,
        displayStatus: row.status,
        omsStatus,
        omsCustomerCode: row.omsCustomerCode,
        remark: stripOmsSystemTags(row.remark),
        source: meta.source || null,
        inboundType: row.inboundType || meta.inboundType || null,
        deliveryMethod: row.deliveryMethod || meta.deliveryMethod || 'self',
        stockSource: row.stockSource || meta.stockSource || 'owned',
        referenceNo: row.referenceNo || meta.referenceNo || null,
        eta: row.eta || meta.eta || null,
        contact: row.contact || meta.contact || null,
        contactPhone: row.contactPhone || meta.contactPhone || null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        totalExpectedQty: summary.forecastQty,
        totalReceivedQty: summary.actualQty,
        boxSummary: summary,
        items: row.items.map((i) => ({
          sku: i.sku,
          expectedQty: i.expectedQty,
          receivedQty: i.actualQty ?? 0,
          putawayQty: i.putawayQty ?? 0,
          productId: Number(i.productId),
          productName: i.remark || i.sku,
        })),
        cartons: row.cartons.map((c) => ({
          boxSeq: c.boxSeq,
          boxCode: c.boxCode,
          sku: c.sku,
          forecastQty: c.forecastQty,
          actualQty: c.actualQty,
          diffQty: c.diffQty,
          putawayQty: c.putawayQty,
          remainingQty: c.remainingQty,
          workStatus: c.workStatus,
          inventoryStatus: c.inventoryStatus,
          locationCode: c.locationCode,
          items: c.items.map((ci) => ({ sku: ci.sku, qty: ci.qty })),
        })),
      }
      await notifyOms('inbound.status', row.omsCustomerCode, payload as unknown as Record<string, unknown>)

      if (includeInventory || ['shelved', 'partial', 'completed'].includes(omsStatus)) {
        const invRows = await this.prisma.inventory.findMany({
          where: { warehouseCode: row.warehouseCode, productId: { in: row.items.map((i) => i.productId) } },
          select: { productId: true, availableQty: true, lockedQty: true },
        })
        const invByPid = new Map(invRows.map((r) => [r.productId.toString(), r]))
        await notifyOms('inventory.changed', row.omsCustomerCode, {
          reason: `inbound_${omsStatus}`,
          inboundNo: row.inboundNo,
          stockSource: 'owned',
          warehouseCode: row.warehouseCode,
          items: row.items.map((item) => {
            const inv = invByPid.get(item.productId.toString())
            return {
              sku: item.sku,
              availableQty: inv?.availableQty ?? 0,
              lockedQty: inv?.lockedQty ?? 0,
              pendingShelvingQty: Math.max(0, Number(item.actualQty ?? 0) - Number(item.putawayQty ?? 0)),
            }
          }),
        })
      }
      return true
    } catch (err) {
      console.warn('[ecom-inbound] OMS push deferred:', err instanceof Error ? err.message : err)
      return false
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 1. 电商收货：扫外箱标 → 自动识别 SKU → 自动完成收货
  // ═══════════════════════════════════════════════════════════════
  async receiveBox(dto: EcomReceiveBoxDto, operatorId?: number) {
    const uid = this.requireOperator(operatorId)
    const requestPayload = {
      boxCode: dto.boxCode.trim().toUpperCase(),
      warehouseCode: dto.warehouseCode.trim(),
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(requestPayload)).digest('hex')

    const result = await withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(uid)} FOR UPDATE`
          const prev = await tx.operationLog.findFirst({
            where: {
              operatorId: BigInt(uid),
              module: 'inbound',
              action: 'ecom_receive_box',
              clientRequestId: dto.clientRequestId,
            },
          })
          if (prev) {
            const detail = prev.detail as any
            if (detail?.requestFingerprint !== fingerprint) {
              throw new ConflictException('原操作标识对应不同外箱，请刷新后重试')
            }
            return { ...detail.response, duplicate: true }
          }

          await this.assertValidWarehouse(tx, requestPayload.warehouseCode)
          const carton = await this.loadCartonLockedByBoxCode(tx, requestPayload.boxCode)
          this.assertEcommerceCartonScope(carton, requestPayload.warehouseCode)
          const { sku, forecastQty } = await this.resolveCartonProductAndSku(tx, carton)

          if (carton.workStatus === 'pending_count' || carton.workStatus === 'counting') {
            throw new ConflictException({
              message: `该箱已收货（SKU：${sku}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              code: 'ALREADY_RECEIVED',
            })
          }
          if (carton.workStatus === 'pending_putaway') {
            throw new ConflictException({
              message: `该箱已清点（SKU：${sku}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              code: 'ALREADY_COUNTED',
            })
          }
          if (carton.workStatus === 'shelved') {
            throw new ConflictException({
              message: `该箱已上架（SKU：${sku}，库位：${carton.locationCode || '-'}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              locationCode: carton.locationCode,
              code: 'ALREADY_SHELVED',
            })
          }
          if (carton.workStatus === 'exception_pending' || carton.workStatus === 'exception_resolved') {
            throw new ConflictException({
              message: `该箱当前状态为「${WORK_STATUS_LABELS[carton.workStatus] || carton.workStatus}」（SKU：${sku}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              code: 'BOX_EXCEPTION',
            })
          }
          if (carton.workStatus !== 'pending_receive') {
            throw new BadRequestException(`该箱当前状态不可收货：${WORK_STATUS_LABELS[carton.workStatus] || carton.workStatus}`)
          }

          const now = new Date()
          await tx.inboundCarton.update({
            where: { id: carton.id },
            data: {
              status: 'received',
              workStatus: 'pending_count',
              receivedAt: now,
              receivedBy: BigInt(uid),
              version: { increment: 1 },
            },
          })

          const { order, summary } = await this.recomputeEcommerceOrderFromCartons(tx, carton.inboundId, uid)
          const operatorName = await this.getOperatorName(tx, uid)

          const response = {
            cartonId: Number(carton.id),
            boxCode: carton.boxCode,
            inboundId: Number(order.id),
            inboundNo: order.inboundNo,
            customerCode: order.omsCustomerCode,
            warehouseCode: order.warehouseCode,
            sku,
            forecastQty,
            workStatus: 'pending_count',
            version: carton.version + 1,
            receivedAt: now.toISOString(),
            receivedByName: operatorName,
            orderStatus: order.status,
            orderSummary: summary,
            message: '收货成功',
          }

          await tx.operationLog.create({
            data: {
              operatorId: BigInt(uid),
              operatorName,
              module: 'inbound',
              action: 'ecom_receive_box',
              targetType: 'inbound_carton',
              targetId: carton.boxCode,
              clientRequestId: dto.clientRequestId,
              detail: JSON.parse(
                JSON.stringify({
                  inboundNo: order.inboundNo,
                  boxCode: carton.boxCode,
                  sku,
                  clientRequestId: dto.clientRequestId,
                  requestFingerprint: fingerprint,
                  response,
                }),
              ),
            },
          })

          return { ...response, duplicate: false }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 },
      ),
    )

    await this.pushOmsSync(result.inboundNo, false)
    return result
  }

  // ═══════════════════════════════════════════════════════════════
  // 2. 电商清点 - 扫描外箱标进入清点（支持断点续作 & 并发锁交接）
  // ═══════════════════════════════════════════════════════════════
  async scanCountBox(dto: EcomScanCountDto, operatorId?: number) {
    const uid = this.requireOperator(operatorId)
    const boxCode = dto.boxCode.trim().toUpperCase()
    const warehouseCode = dto.warehouseCode.trim()
    const deviceId = String(dto.deviceId || '').trim() || `user-${uid}`

    return withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          await this.assertValidWarehouse(tx, warehouseCode)
          const carton = await this.loadCartonLockedByBoxCode(tx, boxCode)
          this.assertEcommerceCartonScope(carton, warehouseCode)
          const { product, sku, forecastQty } = await this.resolveCartonProductAndSku(tx, carton)

          if (carton.workStatus === 'pending_receive') {
            throw new BadRequestException({
              message: `该箱未收货，请先完成电商收货（SKU：${sku}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              code: 'NOT_RECEIVED',
            })
          }
          if (carton.workStatus === 'pending_putaway') {
            throw new ConflictException({
              message: `该箱已完成清点，请前往电商上架（SKU：${sku}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              code: 'ALREADY_COUNTED',
            })
          }
          if (carton.workStatus === 'shelved') {
            throw new ConflictException({
              message: `该箱已上架（库位：${carton.locationCode || '-'}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              code: 'ALREADY_SHELVED',
            })
          }
          if (carton.workStatus === 'exception_pending') {
            throw new BadRequestException({
              message: `该箱存在未处理异常，禁止清点，请先在 ERP 异常处理后再重新清点（SKU：${sku}）`,
              boxCode: carton.boxCode,
              sku,
              workStatus: carton.workStatus,
              code: 'BOX_EXCEPTION',
            })
          }
          if (!['pending_count', 'counting', 'exception_resolved'].includes(carton.workStatus)) {
            throw new BadRequestException(`该箱当前状态不可清点：${WORK_STATUS_LABELS[carton.workStatus] || carton.workStatus}`)
          }

          const dimensionInfo = this.buildDimensionInfo(product)
          const now = new Date()
          const existingDraft = carton.countDraft
          const lockFresh =
            carton.countingLockAt && now.getTime() - carton.countingLockAt.getTime() < COUNTING_LOCK_TTL_MS
          const lockedByOtherUser =
            carton.countingLockUserId != null && Number(carton.countingLockUserId) !== uid
          const lockedByOtherDevice =
            carton.countingLockDeviceId &&
            carton.countingLockDeviceId !== deviceId &&
            lockedByOtherUser

          if (lockFresh && (lockedByOtherUser || lockedByOtherDevice) && !dto.takeover) {
            const locker = carton.countingLockUserId
              ? await tx.sysUser.findUnique({
                  where: { id: carton.countingLockUserId },
                  select: { realName: true, username: true },
                })
              : null
            const lockedByName = locker?.realName || locker?.username || '其他作业员'
            return {
              lockConflict: true,
              lockedByName,
              lockedDeviceId: carton.countingLockDeviceId,
              lockedAt: carton.countingLockAt?.toISOString() || null,
              message: `该箱正在由 ${lockedByName} 清点中，确认交接后可读取最新进度继续`,
              cartonId: Number(carton.id),
              boxCode: carton.boxCode,
              inboundId: Number(carton.inboundId),
              inboundNo: carton.order.inboundNo,
              customerCode: carton.order.omsCustomerCode,
              warehouseCode: carton.order.warehouseCode,
              sku,
              forecastQty,
              workStatus: carton.workStatus,
              version: carton.version,
              dimensionInfo,
              resumed: Boolean(existingDraft),
              draft: existingDraft ? this.serializeDraft(existingDraft) : null,
            }
          }

          const nextWorkStatus =
            carton.workStatus === 'pending_count' || carton.workStatus === 'exception_resolved'
              ? 'counting'
              : carton.workStatus
          const updatedCarton = await tx.inboundCarton.update({
            where: { id: carton.id },
            data: {
              workStatus: nextWorkStatus,
              countingLockUserId: BigInt(uid),
              countingLockDeviceId: deviceId,
              countingLockAt: now,
              version: nextWorkStatus !== carton.workStatus ? { increment: 1 } : undefined,
            },
          })

          // Determine recommended next step for breakpoint resume
          let nextStep: 'qty' | 'length' | 'width' | 'height' | 'confirm' = 'qty'
          if (existingDraft) {
            if (existingDraft.countedQty == null) nextStep = 'qty'
            else if (
              existingDraft.remeasure ||
              dimensionInfo.state !== 'complete'
            ) {
              const effL = parseDim(existingDraft.lengthCm) ?? (existingDraft.remeasure ? null : dimensionInfo.lengthCm)
              const effW = parseDim(existingDraft.widthCm) ?? (existingDraft.remeasure ? null : dimensionInfo.widthCm)
              const effH = parseDim(existingDraft.heightCm) ?? (existingDraft.remeasure ? null : dimensionInfo.heightCm)
              if (effL == null) nextStep = 'length'
              else if (effW == null) nextStep = 'width'
              else if (effH == null) nextStep = 'height'
              else nextStep = 'confirm'
            } else {
              nextStep = 'confirm'
            }
          }

          return {
            lockConflict: false,
            cartonId: Number(carton.id),
            boxCode: carton.boxCode,
            inboundId: Number(carton.inboundId),
            inboundNo: carton.order.inboundNo,
            customerCode: carton.order.omsCustomerCode,
            warehouseCode: carton.order.warehouseCode,
            sku,
            forecastQty,
            workStatus: updatedCarton.workStatus,
            version: updatedCarton.version,
            dimensionInfo,
            resumed: Boolean(existingDraft),
            nextStep,
            draft: existingDraft ? this.serializeDraft(existingDraft) : null,
            message: existingDraft ? '已恢复上次清点进度' : '识别成功，请清点实物数量',
          }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 },
      ),
    )
  }

  private serializeDraft(draft: {
    countedQty: number | null
    lengthCm: any
    widthCm: any
    heightCm: any
    remeasure: boolean
    currentStep: string
    operatorId: bigint
    operatorName: string | null
    deviceId: string | null
    draftVersion: number
    updatedAt: Date
  }) {
    return {
      countedQty: draft.countedQty,
      lengthCm: parseDim(draft.lengthCm),
      widthCm: parseDim(draft.widthCm),
      heightCm: parseDim(draft.heightCm),
      remeasure: draft.remeasure,
      currentStep: draft.currentStep,
      operatorId: Number(draft.operatorId),
      operatorName: draft.operatorName,
      deviceId: draft.deviceId,
      draftVersion: draft.draftVersion,
      updatedAt: draft.updatedAt.toISOString(),
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 3. 电商清点 - 实时保存草稿（支持断电/断网/换设备恢复 & 防旧草稿覆盖）
  // ═══════════════════════════════════════════════════════════════
  async saveCountDraft(rawBoxCode: string, dto: EcomSaveCountDraftDto, operatorId?: number) {
    const uid = this.requireOperator(operatorId)
    const boxCode = String(rawBoxCode || '').trim().toUpperCase()
    const warehouseCode = dto.warehouseCode.trim()
    const deviceId = String(dto.deviceId || '').trim() || `user-${uid}`

    return withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          await this.assertValidWarehouse(tx, warehouseCode)
          const carton = await this.loadCartonLockedByBoxCode(tx, boxCode)
          this.assertEcommerceCartonScope(carton, warehouseCode)
          const { sku } = await this.resolveCartonProductAndSku(tx, carton)

          if (['pending_putaway', 'shelved'].includes(carton.workStatus)) {
            throw new ConflictException({
              message: '该箱已由他人完成清点或上架，旧草稿不可覆盖最新数据',
              code: 'ALREADY_SUBMITTED',
              workStatus: carton.workStatus,
              actualQty: carton.actualQty,
            })
          }
          if (!['pending_count', 'counting', 'exception_resolved'].includes(carton.workStatus)) {
            throw new BadRequestException(`当前状态「${WORK_STATUS_LABELS[carton.workStatus] || carton.workStatus}」不可保存清点草稿`)
          }

          const existing = carton.countDraft
          if (
            dto.expectedDraftVersion != null &&
            existing &&
            existing.draftVersion > dto.expectedDraftVersion
          ) {
            throw new ConflictException({
              message: '服务端已有更新的清点进度，请先核对最新数据后再保存',
              code: 'DRAFT_CONFLICT',
              serverDraft: this.serializeDraft(existing),
              cartonVersion: carton.version,
            })
          }

          const operatorName = await this.getOperatorName(tx, uid)
          const now = new Date()
          const nextDraftVersion = (existing?.draftVersion || 0) + 1
          const clientSavedAt = dto.clientSavedAt ? new Date(dto.clientSavedAt) : now

          const draft = await tx.inboundCartonCountDraft.upsert({
            where: { cartonId: carton.id },
            create: {
              cartonId: carton.id,
              boxCode: carton.boxCode,
              inboundId: carton.inboundId,
              sku,
              countedQty: dto.countedQty ?? null,
              lengthCm: dto.lengthCm ?? null,
              widthCm: dto.widthCm ?? null,
              heightCm: dto.heightCm ?? null,
              remeasure: dto.remeasure === true,
              currentStep: dto.currentStep || 'qty',
              operatorId: BigInt(uid),
              operatorName,
              deviceId,
              draftVersion: 1,
              clientSavedAt: Number.isNaN(clientSavedAt.getTime()) ? now : clientSavedAt,
            },
            update: {
              countedQty: dto.countedQty !== undefined ? dto.countedQty : existing?.countedQty ?? null,
              lengthCm: dto.lengthCm !== undefined ? dto.lengthCm : existing?.lengthCm ?? null,
              widthCm: dto.widthCm !== undefined ? dto.widthCm : existing?.widthCm ?? null,
              heightCm: dto.heightCm !== undefined ? dto.heightCm : existing?.heightCm ?? null,
              remeasure: dto.remeasure !== undefined ? dto.remeasure : existing?.remeasure ?? false,
              currentStep: dto.currentStep || existing?.currentStep || 'qty',
              operatorId: BigInt(uid),
              operatorName,
              deviceId,
              draftVersion: nextDraftVersion,
              clientSavedAt: Number.isNaN(clientSavedAt.getTime()) ? now : clientSavedAt,
            },
          })

          await tx.inboundCarton.update({
            where: { id: carton.id },
            data: {
              workStatus: 'counting',
              countingLockUserId: BigInt(uid),
              countingLockDeviceId: deviceId,
              countingLockAt: now,
            },
          })

          return {
            ok: true,
            boxCode: carton.boxCode,
            draftVersion: draft.draftVersion,
            cartonVersion: carton.version,
            savedAt: draft.updatedAt.toISOString(),
            draft: this.serializeDraft(draft),
          }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 },
      ),
    )
  }

  // ═══════════════════════════════════════════════════════════════
  // 4. 电商清点 - 确认清点（含尺寸规则、数量差异留痕、空箱异常、单箱立即待上架）
  // ═══════════════════════════════════════════════════════════════
  async confirmCount(rawBoxCode: string, dto: EcomConfirmCountDto, operatorId?: number) {
    const uid = this.requireOperator(operatorId)
    const boxCode = String(rawBoxCode || '').trim().toUpperCase()
    const warehouseCode = dto.warehouseCode.trim()
    const normalizedReq = {
      boxCode,
      warehouseCode,
      actualQty: dto.actualQty,
      lengthCm: dto.lengthCm ?? null,
      widthCm: dto.widthCm ?? null,
      heightCm: dto.heightCm ?? null,
      remeasure: dto.remeasure === true,
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(normalizedReq)).digest('hex')

    const result = await withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(uid)} FOR UPDATE`
          const prev = await tx.operationLog.findFirst({
            where: {
              operatorId: BigInt(uid),
              module: 'inbound',
              action: 'ecom_confirm_count',
              clientRequestId: dto.clientRequestId,
            },
          })
          if (prev) {
            const detail = prev.detail as any
            if (detail?.requestFingerprint !== fingerprint) {
              throw new ConflictException('原清点确认操作内容不一致，请重新扫描外箱核对')
            }
            return { ...detail.response, duplicate: true }
          }

          await this.assertValidWarehouse(tx, warehouseCode)
          const carton = await this.loadCartonLockedByBoxCode(tx, boxCode)
          this.assertEcommerceCartonScope(carton, warehouseCode)
          const { product, sku, forecastQty } = await this.resolveCartonProductAndSku(tx, carton)

          if (carton.workStatus === 'pending_receive') {
            throw new BadRequestException('该箱未收货，禁止清点')
          }
          if (carton.workStatus === 'pending_putaway') {
            throw new ConflictException('该箱已完成清点，请勿重复提交')
          }
          if (carton.workStatus === 'shelved') {
            throw new ConflictException('该箱已上架，禁止重复清点')
          }
          if (carton.workStatus === 'exception_pending') {
            throw new BadRequestException('该箱存在未处理阻断性异常，禁止完成清点')
          }
          if (!['pending_count', 'counting', 'exception_resolved'].includes(carton.workStatus)) {
            throw new BadRequestException(`当前状态「${WORK_STATUS_LABELS[carton.workStatus] || carton.workStatus}」不可确认清点`)
          }
          if (dto.expectedVersion != null && carton.version !== dto.expectedVersion) {
            throw new ConflictException('该箱状态已变更，请重新扫描外箱读取最新进度')
          }

          // Check no active unresolved blocking exception exists
          const activeBlocking = await tx.inboundCartonException.findFirst({
            where: { cartonId: carton.id, blocking: true, status: 'pending' },
          })
          if (activeBlocking) {
            throw new BadRequestException(`该箱存在未处理的「${EXCEPTION_LABELS[activeBlocking.exceptionType] || activeBlocking.exceptionType}」异常，禁止进入待上架`)
          }

          const operatorName = await this.getOperatorName(tx, uid)
          const now = new Date()
          const diffQty = dto.actualQty - forecastQty

          // ── 空箱场景：actualQty === 0 → 登记空箱异常 & 差异记录，禁止上架，不加库存 ──
          if (dto.actualQty === 0) {
            await tx.inboundCartonDiscrepancy.create({
              data: {
                inboundId: carton.inboundId,
                inboundNo: carton.order.inboundNo,
                cartonId: carton.id,
                boxCode: carton.boxCode,
                customerCode: carton.order.omsCustomerCode,
                warehouseCode: carton.order.warehouseCode,
                productId: product.id,
                sku,
                forecastQty,
                actualQty: 0,
                diffQty,
                discrepancyType: 'empty',
                notifiedErp: true,
                operatorId: BigInt(uid),
                operatorName,
                remark: '清点实收 0 件，系统自动登记空箱异常',
              },
            })
            const exc = await tx.inboundCartonException.create({
              data: {
                inboundId: carton.inboundId,
                inboundNo: carton.order.inboundNo,
                cartonId: carton.id,
                boxCode: carton.boxCode,
                customerCode: carton.order.omsCustomerCode,
                warehouseCode: carton.order.warehouseCode,
                productId: product.id,
                sku,
                exceptionType: 'empty_box',
                blocking: true,
                status: 'pending',
                description: `预报 ${forecastQty} 件，实收 0 件（空箱异常，禁止上架）`,
                reportedBy: BigInt(uid),
                reportedByName: operatorName,
              },
            })
            await tx.inboundCartonCountDraft.deleteMany({ where: { cartonId: carton.id } })
            await tx.inboundCarton.update({
              where: { id: carton.id },
              data: {
                actualQty: 0,
                diffQty,
                workStatus: 'exception_pending',
                activeExceptionId: exc.id,
                countedAt: now,
                countedBy: BigInt(uid),
                countingLockUserId: null,
                countingLockDeviceId: null,
                countingLockAt: null,
                version: { increment: 1 },
              },
            })
            const { order, summary } = await this.recomputeEcommerceOrderFromCartons(tx, carton.inboundId, uid)
            const response = {
              cartonId: Number(carton.id),
              boxCode: carton.boxCode,
              inboundId: Number(order.id),
              inboundNo: order.inboundNo,
              sku,
              forecastQty,
              actualQty: 0,
              diffQty,
              emptyBox: true,
              workStatus: 'exception_pending',
              exceptionId: Number(exc.id),
              orderStatus: order.status,
              orderSummary: summary,
              message: '空箱异常已登记，禁止上架',
            }
            await tx.operationLog.create({
              data: {
                operatorId: BigInt(uid),
                operatorName,
                module: 'inbound',
                action: 'ecom_confirm_count',
                targetType: 'inbound_carton',
                targetId: carton.boxCode,
                clientRequestId: dto.clientRequestId,
                detail: JSON.parse(
                  JSON.stringify({
                    inboundNo: order.inboundNo,
                    boxCode: carton.boxCode,
                    sku,
                    clientRequestId: dto.clientRequestId,
                    requestFingerprint: fingerprint,
                    response,
                  }),
                ),
              },
            })
            return { ...response, duplicate: false }
          }

          // ── 正常实收 (> 0)：严格校验并保存单件 SKU 实测尺寸 ──
          await tx.$queryRaw`SELECT id FROM product WHERE id = ${product.id} FOR UPDATE`
          const freshProduct = await tx.product.findUniqueOrThrow({ where: { id: product.id } })
          const oldL = parseDim(freshProduct.measuredLengthCm)
          const oldW = parseDim(freshProduct.measuredWidthCm)
          const oldH = parseDim(freshProduct.measuredHeightCm)
          const oldComplete = oldL != null && oldW != null && oldH != null

          let finalL: number | null
          let finalW: number | null
          let finalH: number | null
          if (dto.remeasure) {
            finalL = parseDim(dto.lengthCm)
            finalW = parseDim(dto.widthCm)
            finalH = parseDim(dto.heightCm)
          } else {
            finalL = parseDim(dto.lengthCm) ?? oldL
            finalW = parseDim(dto.widthCm) ?? oldW
            finalH = parseDim(dto.heightCm) ?? oldH
          }

          if (finalL == null || finalW == null || finalH == null) {
            throw new BadRequestException('请填写完整的 SKU 实测长、宽、高（单位 cm，须大于 0，最多两位小数）')
          }

          const dimsChanged =
            finalL !== oldL || finalW !== oldW || finalH !== oldH
          if (!oldComplete || (dto.remeasure && dimsChanged)) {
            const changeType =
              !oldL && !oldW && !oldH
                ? 'initial'
                : !oldComplete
                  ? 'complete_missing'
                  : 'remeasure'
            await tx.product.update({
              where: { id: freshProduct.id },
              data: {
                measuredLengthCm: finalL,
                measuredWidthCm: finalW,
                measuredHeightCm: finalH,
                measuredAt: now,
                ownerCustomerCode: freshProduct.ownerCustomerCode || carton.order.omsCustomerCode || null,
              },
            })
            await tx.productDimensionLog.create({
              data: {
                productId: freshProduct.id,
                sku,
                customerCode: carton.order.omsCustomerCode,
                inboundNo: carton.order.inboundNo,
                boxCode: carton.boxCode,
                oldLengthCm: oldL,
                oldWidthCm: oldW,
                oldHeightCm: oldH,
                newLengthCm: finalL,
                newWidthCm: finalW,
                newHeightCm: finalH,
                changeType,
                operatorId: BigInt(uid),
                operatorName,
              },
            })
            await tx.operationLog.create({
              data: {
                operatorId: BigInt(uid),
                operatorName,
                module: 'product',
                action: 'dimension_measure',
                targetType: 'product',
                targetId: sku,
                detail: {
                  inboundNo: carton.order.inboundNo,
                  boxCode: carton.boxCode,
                  changeType,
                  old: { lengthCm: oldL, widthCm: oldW, heightCm: oldH },
                  new: { lengthCm: finalL, widthCm: finalW, heightCm: finalH },
                },
              },
            })
          }

          // ── 数量差异记录（多收/少收按实收直接上架，逐箱留痕通知 ERP，无需主管审核）──
          let discrepancyId: number | null = null
          if (diffQty !== 0) {
            const disc = await tx.inboundCartonDiscrepancy.create({
              data: {
                inboundId: carton.inboundId,
                inboundNo: carton.order.inboundNo,
                cartonId: carton.id,
                boxCode: carton.boxCode,
                customerCode: carton.order.omsCustomerCode,
                warehouseCode: carton.order.warehouseCode,
                productId: freshProduct.id,
                sku,
                forecastQty,
                actualQty: dto.actualQty,
                diffQty,
                discrepancyType: diffQty < 0 ? 'short' : 'over',
                notifiedErp: true,
                operatorId: BigInt(uid),
                operatorName,
                remark: diffQty < 0 ? `少收 ${Math.abs(diffQty)} 件，按实收上架` : `多收 ${diffQty} 件，按实收上架`,
              },
            })
            discrepancyId = Number(disc.id)
          }

          // Close any recount_pending exceptions for this carton after successful re-count
          await tx.inboundCartonException.updateMany({
            where: { cartonId: carton.id, status: 'recount_pending' },
            data: {
              status: 'closed',
              recountedAt: now,
              recountedBy: BigInt(uid),
            },
          })

          // Clear draft & lock, transition box immediately to pending_putaway!
          await tx.inboundCartonCountDraft.deleteMany({ where: { cartonId: carton.id } })
          await tx.inboundCarton.update({
            where: { id: carton.id },
            data: {
              actualQty: dto.actualQty,
              diffQty,
              workStatus: 'pending_putaway',
              activeExceptionId: null,
              countedAt: now,
              countedBy: BigInt(uid),
              countingLockUserId: null,
              countingLockDeviceId: null,
              countingLockAt: null,
              version: { increment: 1 },
            },
          })

          const { order, summary } = await this.recomputeEcommerceOrderFromCartons(tx, carton.inboundId, uid)

          const diffMsg =
            diffQty < 0
              ? `清点完成（少收 ${Math.abs(diffQty)} 件，已通知 ERP，可立即上架 ${dto.actualQty} 件）`
              : diffQty > 0
                ? `清点完成（多收 ${diffQty} 件，已通知 ERP，可立即上架 ${dto.actualQty} 件）`
                : `清点完成，可立即上架 ${dto.actualQty} 件`

          const response = {
            cartonId: Number(carton.id),
            boxCode: carton.boxCode,
            inboundId: Number(order.id),
            inboundNo: order.inboundNo,
            customerCode: order.omsCustomerCode,
            warehouseCode: order.warehouseCode,
            sku,
            forecastQty,
            actualQty: dto.actualQty,
            diffQty,
            emptyBox: false,
            discrepancyRecorded: diffQty !== 0,
            discrepancyId,
            dimensions: { lengthCm: finalL, widthCm: finalW, heightCm: finalH },
            workStatus: 'pending_putaway',
            version: carton.version + 1,
            orderStatus: order.status,
            orderSummary: summary,
            message: diffMsg,
          }

          await tx.operationLog.create({
            data: {
              operatorId: BigInt(uid),
              operatorName,
              module: 'inbound',
              action: 'ecom_confirm_count',
              targetType: 'inbound_carton',
              targetId: carton.boxCode,
              clientRequestId: dto.clientRequestId,
              detail: JSON.parse(
                JSON.stringify({
                  inboundNo: order.inboundNo,
                  boxCode: carton.boxCode,
                  sku,
                  clientRequestId: dto.clientRequestId,
                  requestFingerprint: fingerprint,
                  response,
                }),
              ),
            },
          })

          return { ...response, duplicate: false }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 20000 },
      ),
    )

    // Record QC/measure fees best-effort without blocking box progression
    try {
      const order = await this.prisma.inboundOrder.findUnique({ where: { id: BigInt(result.inboundId) } })
      if (order && !result.emptyBox) {
        await this.inboundFee.recordMeasuredSkus(order)
      }
    } catch {
      /* non-fatal */
    }
    await this.pushOmsSync(result.inboundNo, false)
    return result
  }

  // ═══════════════════════════════════════════════════════════════
  // 5. 电商上架 - Step 1：扫描外箱标校验（未清点/异常/已上架全部拦截）
  // ═══════════════════════════════════════════════════════════════
  async scanPutawayBox(dto: EcomScanPutawayDto) {
    const boxCode = dto.boxCode.trim().toUpperCase()
    const warehouseCode = dto.warehouseCode.trim()

    return this.prisma.$transaction(async (tx) => {
      await this.assertValidWarehouse(tx, warehouseCode)
      const carton = await tx.inboundCarton.findUnique({
        where: { boxCode },
        include: { items: true, order: { include: { items: true } } },
      })
      if (!carton) throw new NotFoundException(`无效外箱标：${boxCode}`)
      this.assertEcommerceCartonScope(carton, warehouseCode)
      const { sku } = await this.resolveCartonProductAndSku(tx, carton)

      if (carton.workStatus === 'pending_receive') {
        throw new BadRequestException({ message: `该箱未收货，禁止上架（SKU：${sku}）`, sku, workStatus: carton.workStatus, code: 'NOT_RECEIVED' })
      }
      if (carton.workStatus === 'pending_count' || carton.workStatus === 'counting') {
        throw new BadRequestException({ message: '该箱未清点', sku, workStatus: carton.workStatus, code: 'NOT_COUNTED' })
      }
      if (carton.workStatus === 'exception_pending') {
        throw new BadRequestException({ message: '该箱存在未处理异常，禁止上架', sku, workStatus: carton.workStatus, code: 'BOX_EXCEPTION' })
      }
      if (carton.workStatus === 'exception_resolved') {
        throw new BadRequestException({ message: '该箱异常处理完成，请先重新清点后再上架', sku, workStatus: carton.workStatus, code: 'RECOUNT_REQUIRED' })
      }
      if (carton.workStatus === 'shelved') {
        throw new ConflictException({
          message: `该箱已上架（库位：${carton.locationCode || '-'}），禁止重复上架`,
          sku,
          workStatus: carton.workStatus,
          locationCode: carton.locationCode,
          code: 'ALREADY_SHELVED',
        })
      }
      if (carton.workStatus !== 'pending_putaway' || !carton.actualQty || carton.actualQty <= 0) {
        throw new BadRequestException('该箱当前不可上架，请核对清点状态与实收数量')
      }

      const activeBlocking = await tx.inboundCartonException.findFirst({
        where: { cartonId: carton.id, blocking: true, status: 'pending' },
      })
      if (activeBlocking) {
        throw new BadRequestException('该箱存在未处理异常，禁止上架')
      }

      return {
        cartonId: Number(carton.id),
        boxCode: carton.boxCode,
        inboundId: Number(carton.inboundId),
        inboundNo: carton.order.inboundNo,
        customerCode: carton.order.omsCustomerCode,
        warehouseCode: carton.order.warehouseCode,
        sku,
        actualQty: carton.actualQty,
        workStatus: carton.workStatus,
        version: carton.version,
        message: '校验通过，请扫描上架库位',
      }
    })
  }

  // ═══════════════════════════════════════════════════════════════
  // 6. 电商上架 - Step 2：扫描库位自动整箱上架（严格事务、按实收、永久保留箱码库存）
  // ═══════════════════════════════════════════════════════════════
  async putawayBox(dto: EcomPutawayBoxDto, operatorId?: number, ipAddress?: string) {
    const uid = this.requireOperator(operatorId)
    const boxCode = dto.boxCode.trim().toUpperCase()
    const locationCode = dto.locationCode.trim().toUpperCase()
    const warehouseCode = dto.warehouseCode.trim()
    const normalizedReq = { boxCode, locationCode, warehouseCode }
    const fingerprint = createHash('sha256').update(JSON.stringify(normalizedReq)).digest('hex')

    const result = await withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(uid)} FOR UPDATE`
          const prev = await tx.operationLog.findFirst({
            where: {
              operatorId: BigInt(uid),
              module: 'inbound',
              action: 'ecom_putaway_box',
              clientRequestId: dto.clientRequestId,
            },
          })
          if (prev) {
            const detail = prev.detail as any
            if (detail?.requestFingerprint !== fingerprint) {
              throw new ConflictException('原上架操作标识对应内容不一致，请先查询该箱状态')
            }
            return { ...detail.response, duplicate: true }
          }

          await this.assertValidWarehouse(tx, warehouseCode)
          const carton = await this.loadCartonLockedByBoxCode(tx, boxCode)
          this.assertEcommerceCartonScope(carton, warehouseCode)
          const { product, sku, orderItem } = await this.resolveCartonProductAndSku(tx, carton)

          if (carton.workStatus === 'pending_receive') {
            throw new BadRequestException('该箱未收货，禁止上架')
          }
          if (carton.workStatus === 'pending_count' || carton.workStatus === 'counting') {
            throw new BadRequestException('该箱未清点')
          }
          if (carton.workStatus === 'exception_pending') {
            throw new BadRequestException('该箱存在未处理异常，禁止上架')
          }
          if (carton.workStatus === 'exception_resolved') {
            throw new BadRequestException('该箱异常处理完成，请先重新清点后再上架')
          }
          if (carton.workStatus === 'shelved') {
            throw new ConflictException({
              message: `该箱已上架（库位：${carton.locationCode || '-'}），禁止重复上架`,
              locationCode: carton.locationCode,
              code: 'ALREADY_SHELVED',
            })
          }
          if (carton.workStatus !== 'pending_putaway') {
            throw new BadRequestException(`当前状态「${WORK_STATUS_LABELS[carton.workStatus] || carton.workStatus}」不可上架`)
          }
          if (!carton.actualQty || carton.actualQty <= 0) {
            throw new BadRequestException('该箱清点实收数量无效，禁止上架')
          }
          if (dto.expectedVersion != null && carton.version !== dto.expectedVersion) {
            throw new ConflictException('该箱状态已变化，请重新扫描外箱核对')
          }

          // Double-check no existing inventory_box (prevent duplicate posting at DB level too!)
          const existingInvBox = await tx.inventoryBox.findUnique({ where: { cartonId: carton.id } })
          if (existingInvBox) {
            throw new ConflictException(`该箱已入账上架（库位：${existingInvBox.locationCode}），禁止重复入账`)
          }

          const activeBlocking = await tx.inboundCartonException.findFirst({
            where: { cartonId: carton.id, blocking: true, status: 'pending' },
          })
          if (activeBlocking) {
            throw new BadRequestException('该箱存在未处理异常，禁止上架')
          }

          // Lock & validate location + zone in target warehouse
          const location = await tx.warehouseLocation.findUnique({
            where: {
              warehouseCode_locationCode: {
                warehouseCode: carton.order.warehouseCode,
                locationCode,
              },
            },
            include: { zone: true },
          })
          if (!location) {
            throw new BadRequestException(`库位 ${locationCode} 不存在或不属于当前仓库 ${carton.order.warehouseCode}`)
          }
          await tx.$queryRaw`SELECT id FROM warehouse_location WHERE id = ${location.id} FOR UPDATE`
          await tx.$queryRaw`SELECT id FROM warehouse_zone WHERE id = ${location.zoneId} FOR UPDATE`
          const freshLoc = await tx.warehouseLocation.findUnique({
            where: { id: location.id },
            include: { zone: true },
          })
          if (
            !freshLoc ||
            freshLoc.status !== 'available' ||
            freshLoc.zone?.status !== 1 ||
            freshLoc.zone.warehouseCode !== carton.order.warehouseCode
          ) {
            throw new BadRequestException(`库位 ${locationCode} 已停用或不可用`)
          }

          const qty = carton.actualQty
          const now = new Date()
          const operatorName = await this.getOperatorName(tx, uid)

          // 1. Add warehouse & location stock atomically (acquires inventory FOR UPDATE)
          const invResult = await this.inventoryMutation.addLocationStock(
            tx,
            {
              productId: product.id,
              sku,
              warehouseCode: carton.order.warehouseCode,
              locationId: freshLoc.id,
              locationCode: freshLoc.locationCode,
              qty,
              inboundNo: carton.order.inboundNo,
              batchNo: carton.order.inboundNo,
              costRmb: orderItem?.id ? undefined : undefined,
            },
            {
              changeType: 'putaway',
              operatorId: uid,
              referenceNo: carton.order.inboundNo,
              remark: `${freshLoc.locationCode} · 外箱 ${carton.boxCode}`,
            },
          )

          // Resolve inventory_location id
          const invLoc = await tx.inventoryLocation.findFirst({
            where: {
              productId: product.id,
              locationId: freshLoc.id,
              batchNo: carton.order.inboundNo,
            },
            select: { id: true },
          })

          // 2. Create InboundPutawayItem linked to carton + boxCode
          const targetInboundItemId = orderItem?.id ?? carton.order.items[0]?.id
          if (targetInboundItemId) {
            await tx.inboundPutawayItem.create({
              data: {
                inboundId: carton.inboundId,
                inboundItemId: targetInboundItemId,
                cartonId: carton.id,
                boxCode: carton.boxCode,
                locationId: freshLoc.id,
                locationCode: freshLoc.locationCode,
                qty,
                operatorId: BigInt(uid),
                putawayAt: now,
              },
            })
          }

          // 3. Create permanent InventoryBox record (box_code preserved forever!)
          const invBox = await tx.inventoryBox.create({
            data: {
              boxCode: carton.boxCode,
              cartonId: carton.id,
              inboundId: carton.inboundId,
              inboundNo: carton.order.inboundNo,
              customerCode: carton.order.omsCustomerCode,
              warehouseCode: carton.order.warehouseCode,
              locationId: freshLoc.id,
              locationCode: freshLoc.locationCode,
              productId: product.id,
              sku,
              putawayQty: qty,
              outboundQty: 0,
              remainingQty: qty,
              inventoryStatus: 'in_stock',
              inventoryLocationId: invLoc?.id ?? null,
              putawayAt: now,
              putawayBy: BigInt(uid),
            },
          })

          // 4. Transition carton to shelved + in_stock
          await tx.inboundCarton.update({
            where: { id: carton.id },
            data: {
              workStatus: 'shelved',
              inventoryStatus: 'in_stock',
              putawayQty: qty,
              remainingQty: qty,
              locationId: freshLoc.id,
              locationCode: freshLoc.locationCode,
              putawayAt: now,
              putawayBy: BigInt(uid),
              version: { increment: 1 },
            },
          })

          // 5. Recompute parent inbound order summary & status
          const { order, summary } = await this.recomputeEcommerceOrderFromCartons(tx, carton.inboundId, uid)

          const response = {
            cartonId: Number(carton.id),
            inventoryBoxId: Number(invBox.id),
            boxCode: carton.boxCode,
            inboundId: Number(order.id),
            inboundNo: order.inboundNo,
            customerCode: order.omsCustomerCode,
            warehouseCode: order.warehouseCode,
            sku,
            putawayQty: qty,
            remainingQty: qty,
            locationCode: freshLoc.locationCode,
            workStatus: 'shelved',
            inventoryStatus: 'in_stock',
            version: carton.version + 1,
            orderStatus: order.status,
            orderSummary: summary,
            inventoryLogId: invResult?.id != null ? String(invResult.id) : null,
            message: `上架成功（${freshLoc.locationCode} · ${qty} 件）`,
          }

          await tx.operationLog.create({
            data: {
              operatorId: BigInt(uid),
              operatorName,
              module: 'inbound',
              action: 'ecom_putaway_box',
              targetType: 'inbound_carton',
              targetId: carton.boxCode,
              clientRequestId: dto.clientRequestId,
              ipAddress,
              detail: JSON.parse(
                JSON.stringify({
                  inboundNo: order.inboundNo,
                  boxCode: carton.boxCode,
                  sku,
                  locationCode: freshLoc.locationCode,
                  putawayQty: qty,
                  clientRequestId: dto.clientRequestId,
                  requestFingerprint: fingerprint,
                  response,
                }),
              ),
            },
          })

          return { ...response, duplicate: false }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 20000 },
      ),
    )

    // Immediately notify OMS of status + new available stock!
    await this.pushOmsSync(result.inboundNo, true)
    return result
  }

  // ═══════════════════════════════════════════════════════════════
  // 7. 单箱状态查询与追溯（断电/超时恢复 & ERP 全程追溯）
  // ═══════════════════════════════════════════════════════════════
  async getBoxStatus(rawBoxCode: string) {
    const boxCode = String(rawBoxCode || '').trim().toUpperCase()
    if (!boxCode) throw new BadRequestException('请提供外箱标')

    const carton = await this.prisma.inboundCarton.findUnique({
      where: { boxCode },
      include: {
        items: true,
        countDraft: true,
        order: { include: { items: true } },
      },
    })
    if (!carton) throw new NotFoundException(`未找到外箱标：${boxCode}`)

    const [exceptions, discrepancies, invBox, logs, product] = await Promise.all([
      this.prisma.inboundCartonException.findMany({
        where: { cartonId: carton.id },
        orderBy: { id: 'desc' },
      }),
      this.prisma.inboundCartonDiscrepancy.findMany({
        where: { cartonId: carton.id },
        orderBy: { id: 'desc' },
      }),
      this.prisma.inventoryBox.findUnique({ where: { cartonId: carton.id } }),
      this.prisma.operationLog.findMany({
        where: { targetId: carton.boxCode },
        orderBy: { id: 'desc' },
        take: 30,
      }),
      carton.productId
        ? this.prisma.product.findUnique({ where: { id: carton.productId } })
        : null,
    ])

    const userIds = [
      carton.receivedBy,
      carton.countedBy,
      carton.putawayBy,
      carton.countingLockUserId,
    ].filter(Boolean) as bigint[]
    const users = userIds.length
      ? await this.prisma.sysUser.findMany({
          where: { id: { in: userIds } },
          select: { id: true, realName: true, username: true },
        })
      : []
    const userName = (id?: bigint | null) => {
      if (!id) return null
      const u = users.find((x) => x.id === id)
      return u?.realName || u?.username || String(id)
    }

    return {
      cartonId: Number(carton.id),
      boxCode: carton.boxCode,
      boxSeq: carton.boxSeq,
      inboundId: Number(carton.inboundId),
      inboundNo: carton.order.inboundNo,
      orderStatus: carton.order.status,
      customerCode: carton.customerCode || carton.order.omsCustomerCode,
      warehouseCode: carton.warehouseCode || carton.order.warehouseCode,
      productId: carton.productId ? Number(carton.productId) : null,
      sku: carton.sku || carton.items[0]?.sku || '',
      forecastQty: carton.forecastQty,
      actualQty: carton.actualQty,
      diffQty: carton.diffQty,
      putawayQty: carton.putawayQty,
      remainingQty: invBox?.remainingQty ?? carton.remainingQty,
      outboundQty: invBox?.outboundQty ?? 0,
      workStatus: carton.workStatus,
      workStatusLabel: WORK_STATUS_LABELS[carton.workStatus] || carton.workStatus,
      inventoryStatus: invBox?.inventoryStatus ?? carton.inventoryStatus,
      locationCode: invBox?.locationCode ?? carton.locationCode,
      receivedAt: carton.receivedAt,
      receivedByName: userName(carton.receivedBy),
      countedAt: carton.countedAt,
      countedByName: userName(carton.countedBy),
      putawayAt: carton.putawayAt,
      putawayByName: userName(carton.putawayBy),
      version: carton.version,
      dimensionInfo: product ? this.buildDimensionInfo(product) : null,
      draft: carton.countDraft ? this.serializeDraft(carton.countDraft) : null,
      exceptions: exceptions.map((e) => ({ ...e, id: Number(e.id), inboundId: Number(e.inboundId), cartonId: Number(e.cartonId), productId: e.productId ? Number(e.productId) : null, exceptionTypeLabel: EXCEPTION_LABELS[e.exceptionType] || e.exceptionType })),
      discrepancies: discrepancies.map((d) => ({ ...d, id: Number(d.id), inboundId: Number(d.inboundId), cartonId: Number(d.cartonId), productId: Number(d.productId) })),
      operationLogs: logs.map((l) => ({
        id: Number(l.id),
        action: l.action,
        operatorName: l.operatorName,
        detail: l.detail,
        createdAt: l.createdAt,
      })),
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 8. 异常箱独立登记与 ERP 异常处理（绝不阻塞整单和其他箱；支持已作废外箱异常到货登记）
  // ═══════════════════════════════════════════════════════════════
  async reportBoxException(rawBoxCode: string, dto: EcomReportExceptionDto, operatorId?: number) {
    const uid = this.requireOperator(operatorId)
    const boxCode = String(rawBoxCode || '').trim().toUpperCase()
    const warehouseCode = dto.warehouseCode.trim()
    const isVoidedArrival = dto.exceptionType === 'voided_arrival'
    const blocking = BLOCKING_EXCEPTION_TYPES.has(dto.exceptionType)

    const result = await withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(uid)} FOR UPDATE`
          if (dto.clientRequestId) {
            const prevLog = await tx.operationLog.findFirst({
              where: {
                operatorId: BigInt(uid),
                module: 'inbound',
                action: { in: ['ecom_box_exception', 'ecom_voided_arrival_exception'] },
                clientRequestId: dto.clientRequestId,
              },
            })
            if (prevLog?.detail && (prevLog.detail as any).response) {
              return { ...(prevLog.detail as any).response, duplicate: true }
            }
          }

          await this.assertValidWarehouse(tx, warehouseCode)
          const carton = await this.loadCartonLockedByBoxCode(tx, boxCode)
          const isOrderOrBoxVoided = carton.order.status === 'cancelled' || carton.workStatus === 'voided'

          if (isVoidedArrival) {
            this.assertEcommerceCartonScope(carton, warehouseCode, { allowVoided: true })
            if (!isOrderOrBoxVoided) {
              throw new BadRequestException('该入库单未作废，请按正常收货流程作业')
            }
            const operatorName = await this.getOperatorName(tx, uid)
            const sku = carton.sku || carton.items[0]?.sku || null
            const productId = carton.productId ?? carton.items[0]?.productId ?? null
            const now = new Date()

            const exc = await tx.inboundCartonException.create({
              data: {
                inboundId: carton.inboundId,
                inboundNo: carton.order.inboundNo,
                cartonId: carton.id,
                boxCode: carton.boxCode,
                customerCode: carton.customerCode || carton.order.omsCustomerCode,
                warehouseCode: carton.warehouseCode || carton.order.warehouseCode,
                productId,
                sku,
                exceptionType: 'voided_arrival',
                blocking: true,
                status: 'pending',
                description:
                  dto.description?.trim() ||
                  `已作废入库单外箱异常到货（原单：${carton.order.inboundNo}，SKU：${sku || '—'}），请联系仓库主管处理`,
                reportedBy: BigInt(uid),
                reportedByName: operatorName,
              },
            })

            const response = {
              exceptionId: Number(exc.id),
              boxCode: carton.boxCode,
              inboundNo: carton.order.inboundNo,
              customerCode: carton.customerCode || carton.order.omsCustomerCode,
              warehouseCode: carton.warehouseCode || carton.order.warehouseCode,
              sku,
              exceptionType: 'voided_arrival',
              exceptionTypeLabel: EXCEPTION_LABELS.voided_arrival,
              blocking: true,
              workStatus: 'voided',
              orderStatus: carton.order.status,
              arrivedAt: now.toISOString(),
              operatorName,
              inventoryCreated: false,
              message: '已登记异常到货并通知 ERP 仓库主管处理（原入库单保持作废，未增加库存）',
            }

            await tx.operationLog.create({
              data: {
                operatorId: BigInt(uid),
                operatorName,
                module: 'inbound',
                action: 'ecom_voided_arrival_exception',
                targetType: 'inbound_carton',
                targetId: carton.boxCode,
                clientRequestId: dto.clientRequestId || null,
                detail: JSON.parse(
                  JSON.stringify({
                    inboundNo: carton.order.inboundNo,
                    boxCode: carton.boxCode,
                    sku,
                    customerCode: carton.customerCode || carton.order.omsCustomerCode,
                    warehouseCode: carton.warehouseCode || carton.order.warehouseCode,
                    exceptionId: Number(exc.id),
                    exceptionType: 'voided_arrival',
                    exceptionTypeLabel: EXCEPTION_LABELS.voided_arrival,
                    arrivedAt: now.toISOString(),
                    description: exc.description,
                    response,
                  }),
                ),
              },
            })

            return { ...response, duplicate: false }
          }

          this.assertEcommerceCartonScope(carton, warehouseCode)
          if (carton.workStatus === 'shelved') {
            throw new BadRequestException('该箱已上架，不可登记入库作业异常')
          }

          const operatorName = await this.getOperatorName(tx, uid)
          const sku = carton.sku || carton.items[0]?.sku || null
          const productId = carton.productId ?? carton.items[0]?.productId ?? null

          const exc = await tx.inboundCartonException.create({
            data: {
              inboundId: carton.inboundId,
              inboundNo: carton.order.inboundNo,
              cartonId: carton.id,
              boxCode: carton.boxCode,
              customerCode: carton.order.omsCustomerCode,
              warehouseCode: carton.order.warehouseCode,
              productId,
              sku,
              exceptionType: dto.exceptionType,
              blocking,
              status: 'pending',
              description: dto.description?.trim() || `${EXCEPTION_LABELS[dto.exceptionType] || dto.exceptionType}异常`,
              reportedBy: BigInt(uid),
              reportedByName: operatorName,
            },
          })

          if (blocking) {
            await tx.inboundCartonCountDraft.deleteMany({ where: { cartonId: carton.id } })
            await tx.inboundCarton.update({
              where: { id: carton.id },
              data: {
                workStatus: 'exception_pending',
                activeExceptionId: exc.id,
                actualQty: dto.exceptionType === 'empty_box' ? 0 : carton.actualQty,
                diffQty: dto.exceptionType === 'empty_box' ? -carton.forecastQty : carton.diffQty,
                countingLockUserId: null,
                countingLockDeviceId: null,
                countingLockAt: null,
                version: { increment: 1 },
              },
            })
            if (dto.exceptionType === 'empty_box' && productId && sku) {
              await tx.inboundCartonDiscrepancy.create({
                data: {
                  inboundId: carton.inboundId,
                  inboundNo: carton.order.inboundNo,
                  cartonId: carton.id,
                  boxCode: carton.boxCode,
                  customerCode: carton.order.omsCustomerCode,
                  warehouseCode: carton.order.warehouseCode,
                  productId,
                  sku,
                  forecastQty: carton.forecastQty,
                  actualQty: 0,
                  diffQty: -carton.forecastQty,
                  discrepancyType: 'empty',
                  notifiedErp: true,
                  operatorId: BigInt(uid),
                  operatorName,
                  remark: dto.description?.trim() || '空箱异常登记',
                },
              })
            }
          }

          const { order, summary } = await this.recomputeEcommerceOrderFromCartons(tx, carton.inboundId, uid)

          await tx.operationLog.create({
            data: {
              operatorId: BigInt(uid),
              operatorName,
              module: 'inbound',
              action: 'ecom_box_exception',
              targetType: 'inbound_carton',
              targetId: carton.boxCode,
              clientRequestId: dto.clientRequestId || null,
              detail: {
                inboundNo: order.inboundNo,
                boxCode: carton.boxCode,
                sku,
                exceptionId: Number(exc.id),
                exceptionType: dto.exceptionType,
                exceptionTypeLabel: EXCEPTION_LABELS[dto.exceptionType] || dto.exceptionType,
                blocking,
                description: exc.description,
              },
            },
          })

          return {
            exceptionId: Number(exc.id),
            boxCode: carton.boxCode,
            inboundNo: order.inboundNo,
            sku,
            exceptionType: dto.exceptionType,
            exceptionTypeLabel: EXCEPTION_LABELS[dto.exceptionType] || dto.exceptionType,
            blocking,
            workStatus: blocking ? 'exception_pending' : carton.workStatus,
            orderSummary: summary,
            message: blocking
              ? `${EXCEPTION_LABELS[dto.exceptionType] || '异常'}已登记，本箱已暂停并转交 ERP 处理，不影响其他箱正常作业`
              : `${EXCEPTION_LABELS[dto.exceptionType] || '异常'}已登记，请核实后补打原外箱标继续作业`,
          }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 },
      ),
    )

    await this.pushOmsSync(result.inboundNo, false)
    return result
  }

  async resolveBoxException(exceptionId: number, dto: EcomResolveExceptionDto, operatorId?: number) {
    const uid = this.requireOperator(operatorId)
    const result = await withDeadlockRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          const exc = await tx.inboundCartonException.findUnique({ where: { id: BigInt(exceptionId) } })
          if (!exc) throw new NotFoundException('异常记录不存在')
          if (exc.status !== 'pending') {
            throw new BadRequestException('该异常记录已处理，无需重复操作')
          }

          await tx.$queryRaw`SELECT id FROM inbound_order WHERE id = ${exc.inboundId} FOR UPDATE`
          await tx.$queryRaw`SELECT id FROM inbound_carton WHERE id = ${exc.cartonId} FOR UPDATE`
          const carton = await tx.inboundCarton.findUniqueOrThrow({
            where: { id: exc.cartonId },
            include: { order: true },
          })
          const operatorName = await this.getOperatorName(tx, uid)
          const now = new Date()

          const isVoidedCase =
            exc.exceptionType === 'voided_arrival' ||
            carton.workStatus === 'voided' ||
            carton.order.status === 'cancelled'
          const nextExcStatus = isVoidedCase ? 'closed' : exc.blocking ? 'recount_pending' : 'closed'
          await tx.inboundCartonException.update({
            where: { id: exc.id },
            data: {
              status: nextExcStatus,
              resolution: dto.resolution.trim(),
              resolvedBy: BigInt(uid),
              resolvedByName: operatorName,
              resolvedAt: now,
            },
          })

          // Check if any OTHER pending blocking exceptions remain on this carton
          const remainingBlocking = await tx.inboundCartonException.count({
            where: { cartonId: carton.id, blocking: true, status: 'pending' },
          })

          let nextWorkStatus = carton.workStatus
          if (!isVoidedCase && exc.blocking && remainingBlocking === 0 && carton.workStatus === 'exception_pending') {
            // Must go through re-count verification before putaway!
            nextWorkStatus = 'exception_resolved'
            await tx.inboundCarton.update({
              where: { id: carton.id },
              data: {
                workStatus: 'exception_resolved',
                activeExceptionId: null,
                version: { increment: 1 },
              },
            })
          }

          const { order, summary } = await this.recomputeEcommerceOrderFromCartons(tx, carton.inboundId, uid)

          await tx.operationLog.create({
            data: {
              operatorId: BigInt(uid),
              operatorName,
              module: 'inbound',
              action: 'ecom_resolve_exception',
              targetType: 'inbound_carton',
              targetId: carton.boxCode,
              clientRequestId: dto.clientRequestId || null,
              detail: {
                inboundNo: order.inboundNo,
                boxCode: carton.boxCode,
                exceptionId: Number(exc.id),
                exceptionType: exc.exceptionType,
                resolution: dto.resolution.trim(),
                nextWorkStatus,
              },
            },
          })

          return {
            exceptionId: Number(exc.id),
            boxCode: carton.boxCode,
            inboundNo: order.inboundNo,
            exceptionStatus: nextExcStatus,
            workStatus: nextWorkStatus,
            orderSummary: summary,
            message: isVoidedCase
              ? '作废单异常到货已闭环处理（原入库单保持作废，未增加库存）'
              : exc.blocking
                ? '异常已解除，请仓库人员重新扫码清点核对后再上架'
                : '异常处理完成',
          }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 },
      ),
    )

    await this.pushOmsSync(result.inboundNo, false)
    return result
  }

  // ═══════════════════════════════════════════════════════════════
  // 9. 单箱补打原外箱标 PDF（严格沿用原 boxCode）
  // ═══════════════════════════════════════════════════════════════
  async reprintSingleBoxLabel(rawBoxCode: string) {
    const boxCode = String(rawBoxCode || '').trim().toUpperCase()
    const carton = await this.prisma.inboundCarton.findUnique({
      where: { boxCode },
      include: { items: true, order: { include: { cartons: true } } },
    })
    if (!carton) throw new NotFoundException(`未找到外箱标：${boxCode}`)
    if (carton.order.status === 'cancelled' || carton.workStatus === 'voided') {
      throw new BadRequestException('该入库单已作废，原外箱标已永久失效，禁止补打有效作业标签')
    }

    const pdf = await buildBoxLabelsPdfBuffer([
      {
        referenceNo: carton.order.inboundNo,
        cartonCode: carton.boxCode,
        boxNo: carton.boxSeq,
        boxIndex: carton.boxSeq,
        boxTotal: Math.max(carton.order.cartons.length, carton.boxSeq),
        warehouseCode: carton.warehouseCode || carton.order.warehouseCode,
        lines: carton.items.length
          ? carton.items.map((i) => ({ sku: i.sku, qty: i.qty }))
          : [{ sku: carton.sku || '', qty: carton.forecastQty }],
      },
    ])
    return {
      fileName: `外箱标_${carton.boxCode}.pdf`,
      content: pdf,
      mimeType: 'application/pdf',
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 10. ERP 查询接口：异常箱列表、数量差异列表与通知、外箱全局搜索
  // ═══════════════════════════════════════════════════════════════
  async listExceptions(
    q: PaginationDto & {
      warehouseCode?: string
      status?: string
      exceptionType?: string
      inboundNo?: string
      boxCode?: string
      keyword?: string
    },
  ) {
    const { page, pageSize } = getPagination(q)
    const where: Prisma.InboundCartonExceptionWhereInput = {}
    if (q.warehouseCode?.trim()) where.warehouseCode = q.warehouseCode.trim()
    if (q.status?.trim() && q.status !== 'all') where.status = q.status.trim()
    if (q.exceptionType?.trim() && q.exceptionType !== 'all') where.exceptionType = q.exceptionType.trim()
    if (q.inboundNo?.trim()) where.inboundNo = { contains: q.inboundNo.trim() }
    if (q.boxCode?.trim()) where.boxCode = { contains: q.boxCode.trim().toUpperCase() }
    if (q.keyword?.trim()) {
      const kw = q.keyword.trim()
      where.OR = [
        { boxCode: { contains: kw.toUpperCase() } },
        { inboundNo: { contains: kw } },
        { sku: { contains: kw } },
        { customerCode: { contains: kw } },
      ]
    }
    const [rows, total, pendingCount] = await Promise.all([
      this.prisma.inboundCartonException.findMany({
        where,
        orderBy: [{ status: 'asc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.inboundCartonException.count({ where }),
      this.prisma.inboundCartonException.count({ where: { ...where, status: 'pending' } }),
    ])
    return {
      items: rows.map((r) => ({
        ...r,
        id: Number(r.id),
        inboundId: Number(r.inboundId),
        cartonId: Number(r.cartonId),
        productId: r.productId ? Number(r.productId) : null,
        exceptionTypeLabel: EXCEPTION_LABELS[r.exceptionType] || r.exceptionType,
      })),
      total,
      pendingCount,
      page,
      pageSize,
    }
  }

  async listDiscrepancies(
    q: PaginationDto & {
      warehouseCode?: string
      inboundNo?: string
      boxCode?: string
      customerCode?: string
      sku?: string
      discrepancyType?: string
      acknowledged?: string
      keyword?: string
    },
  ) {
    const { page, pageSize } = getPagination(q)
    const where: Prisma.InboundCartonDiscrepancyWhereInput = {}
    if (q.warehouseCode?.trim()) where.warehouseCode = q.warehouseCode.trim()
    if (q.inboundNo?.trim()) where.inboundNo = { contains: q.inboundNo.trim() }
    if (q.boxCode?.trim()) where.boxCode = { contains: q.boxCode.trim().toUpperCase() }
    if (q.customerCode?.trim()) where.customerCode = { contains: q.customerCode.trim() }
    if (q.sku?.trim()) where.sku = { contains: q.sku.trim() }
    if (q.discrepancyType?.trim() && q.discrepancyType !== 'all') where.discrepancyType = q.discrepancyType.trim()
    if (q.acknowledged === 'true' || q.acknowledged === '1') where.acknowledged = true
    if (q.acknowledged === 'false' || q.acknowledged === '0') where.acknowledged = false
    if (q.keyword?.trim()) {
      const kw = q.keyword.trim()
      where.OR = [
        { boxCode: { contains: kw.toUpperCase() } },
        { inboundNo: { contains: kw } },
        { sku: { contains: kw } },
        { customerCode: { contains: kw } },
      ]
    }
    const [rows, total, unreadCount] = await Promise.all([
      this.prisma.inboundCartonDiscrepancy.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.inboundCartonDiscrepancy.count({ where }),
      this.prisma.inboundCartonDiscrepancy.count({ where: { acknowledged: false } }),
    ])
    return {
      items: rows.map((r) => ({
        ...r,
        id: Number(r.id),
        inboundId: Number(r.inboundId),
        cartonId: Number(r.cartonId),
        productId: Number(r.productId),
      })),
      total,
      unreadCount,
      page,
      pageSize,
    }
  }

  async acknowledgeDiscrepancy(id: number, operatorId?: number) {
    const uid = this.requireOperator(operatorId)
    const row = await this.prisma.inboundCartonDiscrepancy.findUnique({ where: { id: BigInt(id) } })
    if (!row) throw new NotFoundException('差异记录不存在')
    const updated = await this.prisma.inboundCartonDiscrepancy.update({
      where: { id: row.id },
      data: {
        acknowledged: true,
        acknowledgedBy: BigInt(uid),
        acknowledgedAt: new Date(),
      },
    })
    return { ...updated, id: Number(updated.id), inboundId: Number(updated.inboundId), cartonId: Number(updated.cartonId), productId: Number(updated.productId) }
  }

  async searchBoxes(
    q: PaginationDto & {
      boxCode?: string
      inboundNo?: string
      sku?: string
      customerCode?: string
      warehouseCode?: string
      workStatus?: string
      keyword?: string
    },
  ) {
    const { page, pageSize } = getPagination(q)
    const where: Prisma.InboundCartonWhereInput = {}
    if (q.boxCode?.trim()) where.boxCode = { contains: q.boxCode.trim().toUpperCase() }
    if (q.sku?.trim()) where.sku = { contains: q.sku.trim() }
    if (q.customerCode?.trim()) where.customerCode = { contains: q.customerCode.trim() }
    if (q.warehouseCode?.trim()) where.warehouseCode = q.warehouseCode.trim()
    if (q.workStatus?.trim() && q.workStatus !== 'all') where.workStatus = q.workStatus.trim()
    if (q.inboundNo?.trim()) where.order = { inboundNo: { contains: q.inboundNo.trim() } }
    if (q.keyword?.trim()) {
      const kw = q.keyword.trim()
      where.OR = [
        { boxCode: { contains: kw.toUpperCase() } },
        { sku: { contains: kw } },
        { customerCode: { contains: kw } },
        { locationCode: { contains: kw.toUpperCase() } },
        { order: { inboundNo: { contains: kw } } },
      ]
    }
    const [rows, total] = await Promise.all([
      this.prisma.inboundCarton.findMany({
        where,
        include: {
          order: { select: { id: true, inboundNo: true, status: true, warehouseCode: true, omsCustomerCode: true, businessMode: true } },
        },
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.inboundCarton.count({ where }),
    ])
    const boxIds = rows.map((r) => r.id)
    const invBoxes = boxIds.length
      ? await this.prisma.inventoryBox.findMany({ where: { cartonId: { in: boxIds } } })
      : []
    const invMap = new Map(invBoxes.map((b) => [b.cartonId.toString(), b]))
    const userIds = [
      ...new Set(
        rows
          .flatMap((r) => [r.receivedBy, r.countedBy, r.putawayBy])
          .filter(Boolean) as bigint[],
      ),
    ]
    const users = userIds.length
      ? await this.prisma.sysUser.findMany({
          where: { id: { in: userIds } },
          select: { id: true, realName: true, username: true },
        })
      : []
    const uName = (id?: bigint | null) => {
      if (!id) return null
      const u = users.find((x) => x.id === id)
      return u?.realName || u?.username || String(id)
    }
    return {
      items: rows.map((r) => {
        const inv = invMap.get(r.id.toString())
        return {
          id: Number(r.id),
          inboundId: Number(r.inboundId),
          inboundNo: r.order.inboundNo,
          orderStatus: r.order.status,
          businessMode: isEcommerceInboundOrder(r.order) ? 'ecommerce' : 'pallet',
          boxCode: r.boxCode,
          boxSeq: r.boxSeq,
          customerCode: r.customerCode || r.order.omsCustomerCode,
          warehouseCode: r.warehouseCode || r.order.warehouseCode,
          sku: r.sku,
          forecastQty: r.forecastQty,
          actualQty: r.actualQty,
          diffQty: r.diffQty,
          putawayQty: r.putawayQty,
          outboundQty: inv?.outboundQty ?? 0,
          remainingQty: inv?.remainingQty ?? r.remainingQty,
          workStatus: r.workStatus,
          workStatusLabel: WORK_STATUS_LABELS[r.workStatus] || r.workStatus,
          inventoryStatus: inv?.inventoryStatus ?? r.inventoryStatus,
          locationCode: inv?.locationCode ?? r.locationCode,
          receivedAt: r.receivedAt,
          receivedByName: uName(r.receivedBy),
          countedAt: r.countedAt,
          countedByName: uName(r.countedBy),
          putawayAt: r.putawayAt,
          putawayByName: uName(r.putawayBy),
          isLegacyMixed: r.isLegacyMixed,
        }
      }),
      total,
      page,
      pageSize,
    }
  }

  async listVoidLogs(
    q: PaginationDto & {
      inboundNo?: string
      customerCode?: string
      keyword?: string
    },
  ) {
    const { page, pageSize } = getPagination(q)
    const where: Prisma.OperationLogWhereInput = {
      module: 'inbound',
      action: 'oms_asn_cancel',
    }
    if (q.inboundNo?.trim()) {
      where.targetId = { contains: q.inboundNo.trim() }
    } else if (q.keyword?.trim()) {
      const kw = q.keyword.trim()
      where.OR = [
        { targetId: { contains: kw } },
        { operatorName: { contains: kw } },
      ]
    }
    const [rows, total] = await Promise.all([
      this.prisma.operationLog.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.operationLog.count({ where }),
    ])
    const items = rows
      .map((r) => {
        const d = (r.detail || {}) as Record<string, any>
        return {
          id: Number(r.id),
          inboundNo: r.targetId || d.inboundNo || '',
          customerCode: d.customerCode || '',
          warehouseCode: d.warehouseCode || '',
          operatorAccount: d.operatorAccount || '',
          operatorName: d.operatorName || r.operatorName || '',
          operatedAt: d.operatedAt || r.createdAt?.toISOString?.() || null,
          source: d.source || 'oms_customer_portal',
          statusBefore: d.statusBefore || 'pending_receipt',
          statusAfter: d.statusAfter || 'cancelled',
          forecastBoxCount: Number(d.forecastBoxCount ?? 0),
          forecastQty: Number(d.forecastQty ?? 0),
          boxCodes: Array.isArray(d.boxCodes) ? d.boxCodes : [],
          confirmNotShipped: Boolean(d.confirmNotShipped),
          confirmedNotShippedAt: d.confirmedNotShippedAt || null,
          createdAt: r.createdAt,
        }
      })
      .filter((item) =>
        !q.customerCode?.trim() ||
        item.customerCode.toUpperCase().includes(q.customerCode.trim().toUpperCase()),
      )
    return { items, total, page, pageSize }
  }
}
