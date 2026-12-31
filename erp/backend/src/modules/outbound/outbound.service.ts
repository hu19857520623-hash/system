import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { isWarehouseStaffRole } from '@erp/shared/permissions.catalog'
import { buildOutboundNo, nextSeqFromNos, outboundNoPrefix } from '@erp/shared/wms-doc-no'
import { Prisma } from '@prisma/client'
import { createHash } from 'crypto'
import { catalogSkuLookupKeys, toCatalogInternalSku } from '../../common/catalog-customer.util'
import { FileStoreService } from '../../common/file-store.service'
import { InventoryMutationService } from '../../common/inventory/inventory-mutation.service'
import {
  parseOmsOutboundMeta,
  parseOmsOutboundPreDeduct,
  parseStockSourceFromRemark,
  resetOutboundRemarkForReissue,
  upsertOutboundActualFeesInRemark,
  upsertOutboundMeasureInRemark,
  type OmsOutboundActualFees,
  type OmsOutboundMeasure,
} from '../../common/oms-sync-meta.util'
import { PermissionsService } from '../../common/permissions/permissions.service'
import { PrismaService } from '../../common/prisma/prisma.service'
import { BillingService } from '../billing/billing.service'
import { OperationLogService } from '../operation-log/operation-log.service'
import { CreateOmsOutboundDto } from './dto/oms-outbound.dto'
import { OutboundAttachmentHelper } from './outbound-attachment.helper'
import { OutboundBillingService } from './outbound-billing.service'
import { calculateOutboundActualFees, resolveFeeTemplateSnapshot } from './outbound-fee-calc.util'
import { type OutboundAttachmentInput } from './outbound-label.util'
import { computeOutboundCartonMeasures, sumOutboundCartonTotals, type OutboundCartonInput } from './outbound-measure.util'
import { calculatePackagingFees } from './outbound-packaging-fee.util'
import { OutboundCartonService } from './outbound-carton.service'
import { OutboundOmsHelper } from './outbound-oms.helper'
import {
  ORDER_EXCEPTION_LABELS,
  OUTBOUND_STATUS_LABELS,
  PICKING_PROBLEM_LABELS,
  barcodeMatchesProduct,
  canApplyDeliveryOutcome,
  formatPickerStationLabel,
  isPostShipStatus,
  normalizeScanCode,
  outboundPickBlockedReason,
  parseDeliveryOutcome,
  parseWorkDate,
  pdaPickerMismatchReason,
  resolveCargoType,
  type PickSource,
  type ReviewSource,
} from './outbound.policy'
import { OutboundQueryHelper } from './outbound-query.helper'
import {
  REVIEW_STATUSES,
  fmtOutboundTime,
  normalizeRecipient,
  outboundWorkStatus,
  type OutboundListQuery,
  type OutboundRecipientPayload,
} from './outbound-shared.util'

export type { OutboundListQuery, OutboundRecipientPayload }

@Injectable()
export class OutboundService {
  private readonly logger = new Logger(OutboundService.name)
  private _attachmentHelper?: OutboundAttachmentHelper
  private _queryHelper?: OutboundQueryHelper
  private _omsHelper?: OutboundOmsHelper
  private _cartonHelper?: OutboundCartonService

  constructor(
    private prisma: PrismaService,
    private billing: BillingService,
    private outboundBilling: OutboundBillingService,
    private inventoryMutation: InventoryMutationService,
    private files: FileStoreService,
    private opLog: OperationLogService,
    private permissions: PermissionsService = new PermissionsService(prisma),
  ) {}

  private get cartonHelper(): OutboundCartonService {
    if (!this._cartonHelper) this._cartonHelper = new OutboundCartonService(this.prisma, this.opLog)
    return this._cartonHelper
  }

  private get attachmentHelper(): OutboundAttachmentHelper {
    if (!this._attachmentHelper) {
      this._attachmentHelper = new OutboundAttachmentHelper(this.prisma, this.files, {
        detail: (id) => this.detail(id),
        pushOutboundStatusToOms: (outboundNo) => this.pushOutboundStatusToOms(outboundNo),
      })
    }
    return this._attachmentHelper
  }

  private get queryHelper(): OutboundQueryHelper {
    if (!this._queryHelper) {
      this._queryHelper = new OutboundQueryHelper(
        this.prisma,
        this.files,
        this.permissions ?? new PermissionsService(this.prisma),
        this.attachmentHelper,
        {
          buildListWhere: (q, opts) => this.buildListWhere(q, opts),
          enrichOrders: (rows, db) => this.enrichOrders(rows, db),
          detail: (id, db) => this.detail(id, db),
        },
      )
    }
    return this._queryHelper
  }

  private get omsHelper(): OutboundOmsHelper {
    if (!this._omsHelper) {
      this._omsHelper = new OutboundOmsHelper(this.prisma, this.billing, this.files, this.attachmentHelper, {
        create: (data, operatorId, tx) => this.create(data, operatorId, tx),
        allocateOutboundNo: (customerCode, customerId, db) => this.allocateOutboundNo(customerCode, customerId, db),
        mapOutboundForOms: (order) => this.mapOutboundForOms(order),
        getByOutboundNoForOms: (outboundNo) => this.getByOutboundNoForOms(outboundNo),
      })
    }
    return this._omsHelper
  }

  private runInTx<T>(
    tx: Prisma.TransactionClient | undefined,
    work: (client: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (tx) return work(tx)
    return this.prisma.$transaction(work, { timeout: 20000 })
  }

  private fmtTime(d: Date | null | undefined) {
    return fmtOutboundTime(d)
  }

  private persistAttachments(tx: any, outboundId: bigint, attachments: OutboundAttachmentInput[]) {
    return this.attachmentHelper.persistAttachments(tx, outboundId, attachments)
  }

  private mapAttachments(rows: any[]) {
    return this.attachmentHelper.mapAttachments(rows)
  }

  private resolvePodStatus(order: Parameters<OutboundAttachmentHelper['resolvePodStatus']>[0]) {
    return this.attachmentHelper.resolvePodStatus(order)
  }

  private mapOutboundForOms(order: Parameters<OutboundOmsHelper['mapOutboundForOms']>[0]) {
    return this.omsHelper.mapOutboundForOms(order)
  }

  private normalizeAttachmentInputs(attachments: OutboundAttachmentInput[] | undefined) {
    return this.attachmentHelper.normalizeAttachmentInputs(attachments)
  }

  private buildListWhere(q: OutboundListQuery, opts?: { skipStatus?: boolean }) {
    return this.queryHelper.buildListWhere(q, opts)
  }

  private enrichOrders(rows: any[], db: Prisma.TransactionClient = this.prisma) {
    return this.queryHelper.enrichOrders(rows, db)
  }

  private suggestPickLocations(warehouseCode: string, sku: string, needQty: number, db: Prisma.TransactionClient = this.prisma) {
    return this.queryHelper.suggestPickLocations(warehouseCode, sku, needQty, db)
  }

  statusCounts(q: OutboundListQuery) {
    return this.queryHelper.statusCounts(q)
  }

  list(q: OutboundListQuery) {
    return this.queryHelper.list(q)
  }

  exportList(q: OutboundListQuery) {
    return this.queryHelper.exportList(q)
  }

  detail(id: number, db: Prisma.TransactionClient = this.prisma) {
    return this.queryHelper.detail(id, db)
  }

  pickers() {
    return this.queryHelper.pickers()
  }

  buildPickListHtml(id: number) {
    return this.queryHelper.buildPickListHtml(id)
  }

  batchPickDetails(ids: number[]) {
    return this.queryHelper.batchPickDetails(ids)
  }

  getPickSuggestions(id: number) {
    return this.queryHelper.getPickSuggestions(id)
  }

  reviewQueue(q?: { warehouseCode?: string; keyword?: string; includeReviewed?: boolean }) {
    return this.queryHelper.reviewQueue(q)
  }

  scanLookupForReview(code: string) {
    return this.queryHelper.scanLookupForReview(code)
  }

  getReviewStation(id: number) {
    return this.queryHelper.getReviewStation(id)
  }

  uploadAttachment(id: number, data: OutboundAttachmentInput) {
    return this.attachmentHelper.uploadAttachment(id, data)
  }

  downloadPodAttachment(id: number) {
    return this.attachmentHelper.downloadPodAttachment(id)
  }

  downloadAttachment(id: number, attachmentId?: number) {
    return this.attachmentHelper.downloadAttachment(id, attachmentId)
  }

  downloadUnitLabel(id: number, sku: string, unitIndex: number) {
    return this.attachmentHelper.downloadUnitLabel(id, sku, unitIndex)
  }

  downloadSkuLabels(id: number, sku: string) {
    return this.attachmentHelper.downloadSkuLabels(id, sku)
  }

  downloadOutboundLabels(id: number) {
    return this.attachmentHelper.downloadOutboundLabels(id)
  }

  private async allocateOutboundNo(
    customerCode?: string,
    customerId?: number | string | bigint | null,
    db: Prisma.TransactionClient = this.prisma,
  ) {
    let code = String(customerCode || '').trim()
    if (!code && customerId) {
      const customer = await db.customer.findUnique({ where: { id: BigInt(customerId) } })
      code = customer?.customerCode || ''
    }
    const prefix = outboundNoPrefix(code)
    const rows = await db.outboundOrder.findMany({
      where: { outboundNo: { startsWith: prefix } },
      select: { outboundNo: true },
    })
    return buildOutboundNo(code, new Date(), nextSeqFromNos(rows.map((row) => row.outboundNo), prefix))
  }

  async create(data: any, operatorId?: number, tx?: Prisma.TransactionClient) {
    const warehouseCode = data.warehouseCode?.trim()
    if (!warehouseCode) throw new BadRequestException('请指定出库仓库')
    const lines: any[] = data.items || []
    if (!lines.length) throw new BadRequestException('请添加出库明细')

    const outboundNo = data.outboundNo?.trim() || await this.allocateOutboundNo(data.customerCode, data.customerId)
    const needsRelabel = data.needsRelabel != null
      ? !!data.needsRelabel
      : lines.some((line: { needsRelabel?: boolean }) => line.needsRelabel !== false)
    const initialStatus = 'pending_pick'
    const destType = data.destType || 'cpt'
    const platform = data.platform?.trim() || null
    const cargoType =
      data.cargoType?.trim()
      || resolveCargoType({
        destType,
        needsRelabel,
        platform,
        outboundType: data.outboundType,
      })
    const fbaWarehouse = data.fbaWarehouse?.trim() || null

    const attachmentInputs: OutboundAttachmentInput[] = []
    if (Array.isArray(data.attachments)) {
      attachmentInputs.push(...data.attachments)
    }
    if (data.contentBase64 && data.fileName) {
      attachmentInputs.push({
        fileType: data.fileType || 'other',
        fileName: data.fileName,
        contentBase64: data.contentBase64,
      })
    }
    const normalizedAttachments = this.normalizeAttachmentInputs(attachmentInputs)

    return this.runInTx(tx, async (client) => {
      const warehouse = await client.warehouse.findUnique({ where: { warehouseCode } })
      if (!warehouse) throw new BadRequestException(`出库仓库不存在：${warehouseCode}`)
      let requiredFiles: string[] = []
      try {
        const parsed = JSON.parse(warehouse.requiredOutboundFiles || '[]')
        if (Array.isArray(parsed)) requiredFiles = parsed.map(String)
      } catch {
        requiredFiles = []
      }
      const providedTypes = new Set(normalizedAttachments.map(item => item.fileType))
      const missingTypes = requiredFiles.filter((fileType) => {
        if (fileType === 'skuLabel' && !needsRelabel) return false
        return !providedTypes.has(fileType)
      })
      if (missingTypes.length) {
        const labels: Record<string, string> = {
          outerLabel: '外箱标签', skuLabel: 'SKU 标签', deliveryList: '送货清单', appointment: '预约文件',
        }
        throw new BadRequestException(
          `${warehouse.warehouseName} 缺少必传文件：${missingTypes.map(item => labels[item] || item).join('、')}`,
        )
      }
      // 按 productId 聚合数量并固定顺序加 FOR UPDATE 锁，防止重复 SKU 行绕过校验及并发超卖/死锁
      const demandByProduct = new Map<bigint, { sku: string; qty: number }>()
      for (const line of lines) {
        const qty = Number(line.qty)
        if (!Number.isInteger(qty) || qty <= 0) throw new BadRequestException(`${line.sku} 数量须为正整数`)
        const productId = BigInt(line.productId)
        const prev = demandByProduct.get(productId)
        demandByProduct.set(productId, { sku: line.sku, qty: (prev?.qty ?? 0) + qty })
      }
      const sortedDemands = [...demandByProduct.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      for (const [productId, demand] of sortedDemands) {
        await client.$queryRaw`
          SELECT id FROM inventory
          WHERE product_id = ${productId} AND warehouse_code = ${warehouseCode}
          FOR UPDATE
        `
        const reserved = await client.inventory.updateMany({
          where: {
            productId,
            warehouseCode,
            availableQty: { gte: demand.qty },
          },
          data: {
            availableQty: { decrement: demand.qty },
            lockedQty: { increment: demand.qty },
          },
        })
        if (reserved.count !== 1) {
          const inv = await client.inventory.findUnique({
            where: { productId_warehouseCode: { productId, warehouseCode } },
            select: { availableQty: true },
          })
          throw new BadRequestException(
            `${demand.sku} 可用库存不足（可用 ${inv?.availableQty ?? 0}，需要 ${demand.qty}）`,
          )
        }
      }

      const order = await client.outboundOrder.create({
        data: {
          outboundNo,
          customerId: data.customerId ? BigInt(data.customerId) : null,
          warehouseCode,
          destType,
          fbaNo: data.fbaNo?.trim() || null,
          sellerStoreName: data.sellerStoreName?.trim() || null,
          takealotSellerId: data.takealotSellerId?.trim() || null,
          takealotBookingRef: data.takealotBookingRef?.trim() || null,
          shipmentDueDate: parseWorkDate(data.shipmentDueDate),
          trackingNo: data.trackingNo?.trim() || null,
          logisticsProduct: data.logisticsProduct?.trim() || null,
          carrier: data.carrier?.trim() || null,
          cargoType,
          fbaWarehouse,
          batchNo: data.batchNo?.trim() || null,
          platform,
          appointmentStatus: data.appointmentStatus?.trim() || (data.appointmentDate ? 'scheduled' : null),
          appointmentDate: parseWorkDate(data.appointmentDate),
          status: initialStatus,
          needsRelabel,
          remark: data.remark?.trim() || null,
          recipientJson: data.recipient ? JSON.stringify(normalizeRecipient(data.recipient)) : null,
          createdBy: operatorId ? BigInt(operatorId) : null,
          items: {
            create: lines.map((l) => ({
              productId: BigInt(l.productId),
              sku: l.sku,
              productName: l.productName || null,
              qty: Number(l.qty),
              needsRelabel: l.needsRelabel !== false,
            })),
          },
        },
        include: { items: true, attachments: true },
      })

      const firstAttachment = normalizedAttachments.length
        ? await this.persistAttachments(client, order.id, normalizedAttachments)
        : null
      if (firstAttachment) {
        await client.outboundOrder.update({
          where: { id: order.id },
          data: {
            attachmentName: firstAttachment.attachmentName,
            attachmentPath: firstAttachment.attachmentPath,
          },
        })
      }

      const fullOrder = await client.outboundOrder.findUnique({
        where: { id: order.id },
        include: { items: true, attachments: { orderBy: { id: 'asc' } } },
      })
      if (!fullOrder) throw new BadRequestException('创建出库单失败')

      const [result] = await this.enrichOrders([fullOrder])
      return result
    })
  }

  async confirmRelabel(
    id: number,
    payload?: {
      items?: { id: number; scannedBarcode: string; newBarcode?: string }[]
      allowSkipScan?: boolean
    },
  ) {
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({
        where: { id: BigInt(id) },
        include: { items: true },
      })
      if (!order) throw new NotFoundException('出库单不存在')
      if (outboundWorkStatus(order) !== 'pending_relabel') throw new BadRequestException('当前状态不可确认换标')

      const scans = payload?.items || []
      if (!scans.length && !payload?.allowSkipScan) {
        throw new BadRequestException('请扫描旧条码完成换标确认（或显式允许跳过扫码）')
      }

      const relabelItems = order.items.filter((i) => i.needsRelabel !== false)
      const confirmedAt = new Date()
      if (scans.length) {
        const lineMap = new Map(order.items.map((i) => [Number(i.id), i]))
        const productIds = order.items.map((i) => i.productId)
        const products = await tx.product.findMany({ where: { id: { in: productIds } } })
        const productMap = new Map(products.map((p) => [Number(p.id), p]))

        const scannedIds = new Set(scans.map((s) => Number(s.id)))
        const missing = relabelItems.filter((i) => !scannedIds.has(Number(i.id)))
        if (missing.length) {
          throw new BadRequestException(`仍有 ${missing.length} 个 SKU 未扫码换标：${missing.map((i) => i.sku).join('、')}`)
        }

        for (const scan of scans) {
          const item = lineMap.get(Number(scan.id))
          if (!item) throw new BadRequestException(`明细 ${scan.id} 不存在`)
          const product = productMap.get(Number(item.productId))
          if (!product) throw new BadRequestException(`${item.sku} 商品不存在`)
          const code = normalizeScanCode(scan.scannedBarcode)
          if (!code) throw new BadRequestException(`${item.sku} 请扫描旧条码`)
          if (!barcodeMatchesProduct(code, product)) {
            throw new BadRequestException(`${item.sku} 扫描码与商品条码/SKU 不匹配`)
          }
          await tx.outboundOrderItem.update({
            where: { id: item.id },
            data: {
              oldBarcode: code,
              newBarcode: scan.newBarcode?.trim() || null,
              relabelScannedAt: confirmedAt,
            },
          })
        }
      }
      const picked = order.pickedAt || REVIEW_STATUSES.includes(order.status)
        || (order.items.length > 0 && order.items.every(i => i.pickedQty >= i.qty))
      // Preserve old orders whose review was already completed before relabeling.
      const nextStatus = order.reviewedAt ? 'packed' : picked ? 'picked' : 'pending_pick'
      await tx.outboundOrder.update({
        where: { id: order.id },
        data: {
          status: nextStatus,
          relabelConfirmedAt: confirmedAt,
          relabelPrintCount: relabelItems.reduce((sum, item) => sum + item.qty, 0),
        },
      })
    })
    return this.detail(id)
  }

  async assignPicker(ids: number[], pickerId: number, original?: { clientRequestId: string; expectedOrders: { id: number; status: string; pickerId?: number | null }[] }, actor?: number) {
    if (!Number.isSafeInteger(pickerId) || pickerId <= 0) throw new BadRequestException('请选择有效拣货员')
    if (!ids?.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) throw new BadRequestException('请选择有效且不重复的出库单')
    const fingerprint = original ? this.assignmentFingerprint(ids, pickerId, original, actor!) : ''
    return this.prisma.$transaction(async tx => {
      for (const user of [...new Set([pickerId, ...(original ? [actor!] : [])])].sort((a, b) => a - b)) await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(user)} FOR UPDATE`
      // Stable order also serializes overlapping batches and picking without a partial batch update.
      for (const id of [...ids].sort((a, b) => a - b)) await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      if (original) {
        const receipt = await this.readAssignmentReceipt(tx, original.clientRequestId, actor!, fingerprint)
        if (receipt) {
          if (receipt.action === 'assign_picker_cancel') throw new ConflictException('原分配请求已取消，请核对原操作结果')
          return { ...(await this.assignmentOutcome(tx, original.clientRequestId, receipt)), duplicate: true }
        }
      }
      const picker = await tx.sysUser.findUnique({ where: { id: BigInt(pickerId) } })
      if (!picker || picker.status !== 1) throw new BadRequestException('拣货员不存在或已停用')
      if (!isWarehouseStaffRole(picker.roleCode)) {
        throw new BadRequestException('只能分配仓储职位的拣货员，运营/销售等办公职位不能作为仓内岗位')
      }
      if (!await new PermissionsService(tx as any).userHasPerm(pickerId, picker.roleCode, 'outbound.pick')) {
        throw new BadRequestException('该人员当前没有拣货权限，请刷新候选名单后重新选择')
      }

      const orders = await tx.outboundOrder.findMany({
        where: { id: { in: ids.map((id) => BigInt(id)) } },
      })
      if (orders.length !== ids.length) throw new BadRequestException('部分出库单不存在')
      if (original && orders.some(order => {
        const expected = original.expectedOrders.find(row => row.id === Number(order.id))!
        return expected.status !== order.status || Number(expected.pickerId || 0) !== Number(order.pickerId || 0)
      })) throw new ConflictException('原单据状态或拣货员已变化，请查询或取消原请求后重新选择，勿覆盖后续分配')
      const invalid = orders.filter((o) => !['pending_pick', 'picking'].includes(o.status))
      if (invalid.length) {
        throw new BadRequestException(`仅待拣货或拣货中状态可分配拣货员：${invalid.map((o) => o.outboundNo).join('、')}`)
      }
      const reassigning = orders.every((o) => o.status === 'picking')
      if (!reassigning && orders.some((o) => o.status === 'picking')) {
        throw new BadRequestException('请分别分配待拣货和拣货中的出库单')
      }

      const updated = await tx.outboundOrder.updateMany({
        where: {
          id: { in: ids.map((id) => BigInt(id)) },
          status: reassigning ? 'picking' : 'pending_pick',
        },
        data: reassigning
          ? { pickerId: BigInt(pickerId) }
          : { pickerId: BigInt(pickerId), status: 'picking', pickingStartedAt: new Date() },
      })
      if (updated.count !== ids.length) {
        throw new BadRequestException('出库单状态已变化，请刷新后重试')
      }
      if (original) {
        const operator = await tx.sysUser.findUnique({ where: { id: BigInt(actor!) }, select: { realName: true, username: true } })
        const receipt = await tx.operationLog.create({ data: { module: 'outbound', action: 'assign_picker', targetType: 'outbound_assignment', targetId: String(actor), operatorId: BigInt(actor!), operatorName: operator?.realName || operator?.username,
          detail: { clientRequestId: original.clientRequestId, requestFingerprint: fingerprint, ids, pickerId, expectedOrders: original.expectedOrders } } })
        return this.assignmentOutcome(tx, original.clientRequestId, receipt)
      }
      return {
        updated: ids.length,
        pickerId,
        pickerName: picker.realName || picker.username,
        pickerWorkstation: picker.workstation || null,
      }
    }, { timeout: 20000 })
  }

  private assignmentFingerprint(ids: number[], pickerId: number, original: { clientRequestId: string; expectedOrders: { id: number; status: string; pickerId?: number | null }[] }, actor: number) {
    if (!Number.isSafeInteger(actor) || actor <= 0 || !Number.isSafeInteger(pickerId) || pickerId <= 0 || !/^\S(?:.{0,98}\S)?$/.test(original.clientRequestId || '')
      || !ids?.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length
      || !Array.isArray(original.expectedOrders) || original.expectedOrders.length !== ids.length || new Set(original.expectedOrders.map(r => r.id)).size !== ids.length
      || original.expectedOrders.some(r => !ids.includes(r.id) || !['pending_pick', 'picking'].includes(r.status) || (r.pickerId != null && (!Number.isSafeInteger(r.pickerId) || r.pickerId <= 0)))) throw new BadRequestException('原分配资料无效，请使用原账号重新核对批次和人员')
    return createHash('sha256').update(JSON.stringify([pickerId, original.expectedOrders.map(r => [r.id, r.status, r.pickerId || null]).sort((a, b) => Number(a[0]) - Number(b[0]))])).digest('hex')
  }

  private async readAssignmentReceipt(db: any, requestId: string, actor: number, fingerprint?: string) {
    if (!Number.isSafeInteger(actor) || actor <= 0 || !/^\S(?:.{0,98}\S)?$/.test(requestId || '')) throw new BadRequestException('请使用原账号和有效操作标识核对分配')
    const receipt = await db.operationLog.findFirst({ where: { module: 'outbound', action: { in: ['assign_picker', 'assign_picker_cancel'] }, detail: { path: '$.clientRequestId', equals: requestId } } })
    if (receipt && Number(receipt.operatorId) !== actor) throw new ConflictException('原分配请求属于其它账号，请使用原账号核对')
    if (receipt && fingerprint && receipt.detail?.requestFingerprint !== fingerprint) throw new ConflictException('原分配批次、人员或单据状态不能更改，请核对原请求')
    return receipt
  }

  private async assignmentOutcome(db: any, requestId: string, receipt: any) {
    if (!receipt) return { requestId, outcome: 'unknown', ids: [], pickerId: null, orders: [] }
    const detail = receipt.detail
    const orders = await db.outboundOrder.findMany({ where: { id: { in: detail.ids.map(BigInt) } }, select: { id: true, outboundNo: true, status: true, pickerId: true }, orderBy: { id: 'asc' } })
    return { requestId, outcome: receipt.action === 'assign_picker_cancel' ? 'cancelled' : 'confirmed', ids: detail.ids, pickerId: detail.pickerId,
      orders: orders.map((row: any) => ({ id: Number(row.id), outboundNo: row.outboundNo, status: row.status, pickerId: row.pickerId ? Number(row.pickerId) : null })) }
  }

  async assignmentRequest(requestId: string, actor: number) {
    return this.assignmentOutcome(this.prisma, requestId, await this.readAssignmentReceipt(this.prisma, requestId, actor))
  }

  async cancelAssignment(ids: number[], pickerId: number, original: { clientRequestId: string; expectedOrders: { id: number; status: string; pickerId?: number | null }[] }, actor: number) {
    const fingerprint = this.assignmentFingerprint(ids, pickerId, original, actor)
    return this.prisma.$transaction(async tx => {
      for (const user of [...new Set([actor, pickerId])].sort((a, b) => a - b)) await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(user)} FOR UPDATE`
      for (const id of [...ids].sort((a, b) => a - b)) await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      let receipt = await this.readAssignmentReceipt(tx, original.clientRequestId, actor, fingerprint)
      if (!receipt) {
        const operator = await tx.sysUser.findUnique({ where: { id: BigInt(actor) }, select: { realName: true, username: true } })
        receipt = await tx.operationLog.create({ data: { module: 'outbound', action: 'assign_picker_cancel', targetType: 'outbound_assignment', targetId: String(actor), operatorId: BigInt(actor), operatorName: operator?.realName || operator?.username,
          detail: { clientRequestId: original.clientRequestId, requestFingerprint: fingerprint, ids, pickerId, expectedOrders: original.expectedOrders } } })
      }
      return this.assignmentOutcome(tx, original.clientRequestId, receipt)
    }, { timeout: 20000 })
  }

  async setProblem(
    id: number,
    payload: {
      markType?: 'problem' | 'exception' | 'clear_problem' | 'clear_exception'
      problemRemark?: string
      problemType?: string
      exceptionType?: string
      /** @deprecated 请使用 markType */
      isProblem?: boolean
      clientRequestId?: string
    },
    operatorId?: number,
  ) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new BadRequestException('请提交有效的出库单标记')
    for (const field of ['clientRequestId', 'markType', 'problemType', 'exceptionType', 'problemRemark'] as const) {
      if (payload[field] != null && typeof payload[field] !== 'string') throw new BadRequestException('标记类型、备注与原操作标识须为有效文本')
    }
    const clientRequestId = String(payload.clientRequestId || '').trim()
    if (clientRequestId && (clientRequestId.length > 100 || !Number.isSafeInteger(operatorId) || Number(operatorId) <= 0)) throw new BadRequestException('请使用原账号和有效操作标识核对标记')
    const requestedMark = payload.markType || (payload.isProblem === true ? 'legacy_problem' : payload.isProblem === false ? 'legacy_clear' : '')
    const requestFingerprint = createHash('sha256').update(JSON.stringify([id, requestedMark, payload.problemType || '', payload.exceptionType || '', payload.problemRemark?.trim() || ''])).digest('hex')
    // Preserve receipts written by the concurrent main-branch implementation.
    // Actor and target binding below still apply to either fingerprint format.
    const previousFingerprint = createHash('sha256').update(JSON.stringify({
      markType: payload.markType || null, isProblem: payload.isProblem ?? null,
      problemType: payload.problemType || null, exceptionType: payload.exceptionType || null,
      problemRemark: payload.problemRemark?.trim() || null,
    })).digest('hex')
    const result = await this.prisma.$transaction(async tx => {
      if (clientRequestId) await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId!)} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({ where: { id: BigInt(id) } })
      if (!order) throw new NotFoundException('出库单不存在')
      if (clientRequestId) {
        const receipt = await tx.operationLog.findFirst({
          where: {
            module: 'outbound', action: 'set_problem',
            detail: { path: '$.clientRequestId', equals: clientRequestId },
          }, orderBy: { id: 'asc' }
        })
        if (receipt) {
          const detail = receipt.detail as Record<string, unknown> | null
          const priorMark = String(detail?.markType || '')
          const legacyMarkMatches = requestedMark === 'legacy_clear'
            ? ['clear_problem', 'clear_exception'].includes(priorMark)
            : priorMark === (requestedMark === 'legacy_problem' ? 'problem' : requestedMark)
          const legacyMatches = legacyMarkMatches && String(detail?.problemType || '') === String(payload.problemType || '')
            && String(detail?.exceptionType || '') === String(payload.exceptionType || '')
            && String(detail?.problemRemark || '') === (payload.problemRemark?.trim() || '')
          if (Number(receipt.operatorId) !== operatorId || receipt.targetId !== order.outboundNo || (detail?.requestFingerprint
            ? ![requestFingerprint, previousFingerprint].includes(String(detail.requestFingerprint)) : !legacyMatches)) {
            throw new ConflictException('原标记请求对应的账号、出库单或内容不同，请核对原操作，不能修改后重试')
          }
          return {
            item: await this.detail(id, tx), duplicate: true,
            sync: ['exception', 'clear_exception'].includes(priorMark), outboundNo: order.outboundNo
          }
        }
      }
      if (order.status === 'cancelled') throw new BadRequestException('已取消单不可变更标记')

      let markType = payload.markType
      if (!markType && payload.isProblem === true) markType = 'problem'
      if (!markType && payload.isProblem === false) {
        markType = order.status === 'exception' ? 'clear_exception' : 'clear_problem'
      }
      if (!markType) throw new BadRequestException('请选择问题件或异常标记类型')

      const blocked = ['shipped', 'delivered', 'partial_delivered', 'delivery_failed', 'cancelled']

      switch (markType) {
        case 'problem':
          if (blocked.includes(order.status)) {
            throw new BadRequestException('当前状态不可标记问题件')
          }
          if (!payload.problemType || !PICKING_PROBLEM_LABELS[payload.problemType]) {
            throw new BadRequestException('请选择有效的拣货问题类型')
          }
          await tx.outboundOrder.update({
            where: { id: BigInt(id) },
            data: {
              isProblem: true,
              problemType: payload.problemType,
              problemRemark: payload.problemRemark?.trim() || order.problemRemark,
            },
          })
          break
        case 'exception':
          if (blocked.includes(order.status)) {
            throw new BadRequestException('当前状态不可标记异常')
          }
          if (order.status === 'exception') {
            throw new BadRequestException('出库单已处于异常状态')
          }
          if (!payload.exceptionType || !ORDER_EXCEPTION_LABELS[payload.exceptionType]) {
            throw new BadRequestException('请选择有效的订单异常类型')
          }
          await tx.outboundOrder.update({
            where: { id: BigInt(id) },
            data: {
              exceptionFromStatus: order.status,
              exceptionType: payload.exceptionType,
              status: 'exception',
              problemRemark: payload.problemRemark?.trim() || order.problemRemark,
            },
          })
          break
        case 'clear_problem':
          await tx.outboundOrder.update({
            where: { id: BigInt(id) },
            data: { isProblem: false, problemType: null, problemRemark: null },
          })
          break
        case 'clear_exception':
          if (order.status !== 'exception') {
            throw new BadRequestException('仅异常状态可解除异常')
          }
          await tx.outboundOrder.update({
            where: { id: BigInt(id) },
            data: {
              status: order.exceptionFromStatus || 'pending_pick',
              exceptionFromStatus: null,
              exceptionType: null,
            },
          })
          break
        default:
          throw new BadRequestException('标记类型无效')
      }
      await new OperationLogService(tx as PrismaService).log({
        operatorId,
        module: 'outbound',
        action: 'set_problem',
        targetType: 'outbound_order',
        targetId: order.outboundNo,
        detail: {
          markType,
          problemType: payload.problemType || null,
          exceptionType: payload.exceptionType || null,
          problemRemark: payload.problemRemark?.trim() || null,
          clientRequestId: clientRequestId || null,
          requestFingerprint: clientRequestId ? requestFingerprint : null,
        },
      })

      return {
        item: await this.detail(id, tx), duplicate: false,
        sync: markType === 'exception' || markType === 'clear_exception', outboundNo: order.outboundNo
      }
    })
    const syncPending = result.sync && !await this.pushOutboundStatusToOms(result.outboundNo, true)
    return {
      ...result.item, ...(result.duplicate ? { duplicate: true } : {}),
      ...(syncPending ? { syncPending: true, message: '标记已保存，OMS 状态待同步；请核对原单，重试原请求不会重复修改标记' } : {})
    }
  }

  /**
   * PDA 扫码认领拣货单：首扫 pending_pick 原子转为 picking 并绑定当前拣货员，
   * 本人重扫幂等放行，他人重复扫码拦截防撞单。
   */
  async claimPick(id: number, operatorId: number) {
    if (!Number.isSafeInteger(operatorId) || operatorId <= 0) {
      throw new BadRequestException('无法识别当前拣货员身份，请重新登录')
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({ where: { id: BigInt(id) } })
      if (!order) throw new NotFoundException('出库单不存在')
      if (order.status === 'exception') {
        throw new BadRequestException('异常单已暂停流程，请先解除异常')
      }
      if (!['pending_pick', 'picking'].includes(order.status)) {
        throw new BadRequestException(`当前状态「${OUTBOUND_STATUS_LABELS[order.status] || order.status}」不可认领拣货`)
      }
      if (order.status === 'picking' && order.pickerId && Number(order.pickerId) !== operatorId) {
        const holder = await tx.sysUser.findUnique({
          where: { id: order.pickerId },
          select: { realName: true, username: true, workstation: true },
        })
        const who = holder
          ? formatPickerStationLabel(holder.realName || holder.username, holder.workstation)
          : '其他拣货员'
        throw new ConflictException(`该出库单已被 ${who} 扫码认领正在拣货，请勿重复拣货`)
      }
      if (order.status === 'pending_pick' || !order.pickerId) {
        const now = new Date()
        await tx.outboundOrder.update({
          where: { id: order.id },
          data: {
            status: 'picking',
            pickerId: BigInt(operatorId),
            pickingStartedAt: order.pickingStartedAt || now,
          },
        })
        const actor = await tx.sysUser.findUnique({
          where: { id: BigInt(operatorId) },
          select: { realName: true, username: true },
        })
        await tx.operationLog.create({
          data: {
            operatorId: BigInt(operatorId),
            operatorName: actor?.realName || actor?.username,
            module: 'outbound',
            action: 'claim_pick',
            targetType: 'outbound_order',
            targetId: order.outboundNo,
            detail: { pickerId: operatorId, previousStatus: order.status },
          },
        })
      }
    })
    return this.detail(id)
  }

  async pick(
    id: number,
    payload: {
      items: {
        id: number
        locationCode?: string
        pickedQty?: number
        allocations?: { locationCode: string; qty: number }[]
      }[]
      pickSource?: PickSource
      clientRequestId?: string
    },
    operatorId?: number,
  ) {
    const clientRequestId = String(payload.clientRequestId || '').trim()
    if (clientRequestId && (clientRequestId.length > 100 || !operatorId || !Number.isSafeInteger(operatorId))) throw new BadRequestException('请使用原账号与有效操作标识核对拣货')
    const order = await this.prisma.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: { items: true },
    })
    if (!order) throw new NotFoundException('出库单不存在')
    const requestFingerprint = this.pickFingerprint(id, payload)
    if (clientRequestId && await this.readPickReplay(this.prisma, order, payload, operatorId!, requestFingerprint)) return { ...(await this.detail(id)), duplicate: true }
    if (order.status === 'exception') throw new BadRequestException('异常单已暂停流程，请先解除异常')
    const blocked = outboundPickBlockedReason(order)
    if (blocked) throw new BadRequestException(blocked)

    const pickSource: PickSource = payload.pickSource === 'pda' ? 'pda' : 'pick_list'
    if (pickSource === 'pda') {
      const mismatch = pdaPickerMismatchReason(order.pickerId, operatorId)
      if (mismatch) throw new BadRequestException(mismatch)
    }
    if (!payload.items?.length) throw new BadRequestException('请提交拣货明细')
    const lineMap = new Map(order.items.map((i) => [Number(i.id), i]))
    const submittedIds = new Set<number>()
    const resolvedLines: {
      id: number
      item: (typeof order.items)[number]
      allocations: { locationCode: string; qty: number }[]
    }[] = []
    for (const line of payload.items || []) {
      const lineId = Number(line.id)
      const item = lineMap.get(lineId)
      if (!item) throw new BadRequestException(`明细 ${line.id} 不存在`)
      if (submittedIds.has(lineId)) throw new BadRequestException(`明细 ${line.id} 重复提交`)
      submittedIds.add(lineId)

      let requested = Array.isArray(line.allocations)
        ? line.allocations
        : line.locationCode?.trim()
          ? [{ locationCode: line.locationCode, qty: line.pickedQty ?? item.qty }]
          : []
      if (!requested.length) {
        const plan = await this.suggestPickLocations(order.warehouseCode, item.sku, item.qty)
        requested = plan.suggestions.map((s) => ({ locationCode: s.locationCode, qty: s.pickQty }))
      }
      const aggregated = new Map<string, number>()
      for (const allocation of requested) {
        const locationCode = allocation.locationCode?.trim().toUpperCase()
        const qty = Number(allocation.qty)
        if (!locationCode || !Number.isInteger(qty) || qty <= 0) {
          throw new BadRequestException(`${item.sku} 的库位或拣货数量无效`)
        }
        aggregated.set(locationCode, (aggregated.get(locationCode) || 0) + qty)
      }
      const allocations = [...aggregated].map(([locationCode, qty]) => ({ locationCode, qty }))
      const pickedQty = allocations.reduce((sum, allocation) => sum + allocation.qty, 0)
      if (!allocations.length) {
        throw new BadRequestException(`${item.sku} 无可用库位，请先完成上架或库存分配`)
      }
      if (pickedQty !== item.qty) {
        throw new BadRequestException(
          `${item.sku} 必须完整拣货（应拣 ${item.qty}，实拣 ${pickedQty}）；短拣请标记库存短缺异常`,
        )
      }
      resolvedLines.push({ id: lineId, item, allocations })
    }
    if (submittedIds.size !== order.items.length) {
      const missing = order.items.filter((item) => !submittedIds.has(Number(item.id))).map((item) => item.sku)
      throw new BadRequestException(`拣货明细不完整，缺少：${missing.join('、')}`)
    }

    const duplicate = await this.prisma.$transaction(async (tx) => {
      if (clientRequestId) {
        await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId!)} FOR UPDATE`
        await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
        if (await this.readPickReplay(tx, order, payload, operatorId!, requestFingerprint)) return true
        const current = await tx.outboundOrder.findUnique({ where: { id: order.id } })
        if (!current || !['pending_pick', 'picking'].includes(current.status) || current.pickerId !== order.pickerId) throw new ConflictException('拣货状态或分配人员已变化，请核对原操作，勿重复扣减库位库存')
      }
      for (const line of resolvedLines) {
        for (const allocation of line.allocations) {
          const loc = await tx.warehouseLocation.findFirst({
            where: { warehouseCode: order.warehouseCode, locationCode: allocation.locationCode },
          })
          if (!loc) throw new BadRequestException(`库位 ${allocation.locationCode} 不存在`)

          const deductedLines = await this.inventoryMutation.deductLocationQtyFifo(tx, {
            locationId: loc.id,
            sku: line.item.sku,
            qty: allocation.qty,
          })
          for (const deducted of deductedLines) {
            await tx.outboundPickAllocation.create({
              data: {
                outboundId: order.id,
                outboundItemId: line.item.id,
                productId: line.item.productId,
                sku: line.item.sku,
                warehouseCode: order.warehouseCode,
                locationId: loc.id,
                inventoryLocationId: deducted.inventoryLocationId,
                locationCode: allocation.locationCode,
                qty: deducted.qty,
                inboundNo: deducted.inboundNo,
                batchNo: deducted.batchNo,
                costRmb: deducted.costRmb,
                seaFreightPerUnit: deducted.seaFreightPerUnit,
                domesticFeePerUnit: deducted.domesticFeePerUnit,
                unitCostRmb: deducted.unitCostRmb,
                operatorId: operatorId ? BigInt(operatorId) : null,
              },
            })
          }
        }
        await tx.outboundOrderItem.update({
          where: { id: BigInt(line.id) },
          data: {
            locationCode: line.allocations[0].locationCode,
            pickedQty: line.item.qty,
          },
        })
      }
      const transitioned = await tx.outboundOrder.updateMany({
        where: { id: BigInt(id), status: { in: ['pending_pick', 'picking'] } },
        data: {
          status: order.needsRelabel && !order.relabelConfirmedAt ? 'pending_relabel' : 'picked',
          pickedAt: new Date(),
          pickSource,
          pickerId: order.pickerId ?? (operatorId ? BigInt(operatorId) : null),
          pickingStartedAt: order.pickingStartedAt || new Date(),
        },
      })
      if (transitioned.count !== 1) {
        throw new BadRequestException('出库单状态已变化，请刷新后重试')
      }
      const operator = clientRequestId ? await tx.sysUser.findUnique({ where: { id: BigInt(operatorId!) }, select: { realName: true, username: true } }) : null
      if (clientRequestId) await tx.operationLog.create({
        data: {
          operatorId: operatorId ? BigInt(operatorId) : undefined,
          operatorName: operator?.realName || operator?.username,
          module: 'outbound',
          action: 'pick',
          targetType: 'outbound_order',
          targetId: order.outboundNo,
          detail: {
            pickSource,
            allocations: resolvedLines.flatMap((line) =>
              line.allocations.map((allocation) => ({ sku: line.item.sku, ...allocation })),
            ),
            clientRequestId: clientRequestId || null,
            requestFingerprint,
          },
        },
      })
      return false
    })
    if (duplicate) return { ...(await this.detail(id)), duplicate: true }
    if (!clientRequestId) await this.opLog.log({
      operatorId,
      module: 'outbound',
      action: 'pick',
      targetType: 'outbound_order',
      targetId: order.outboundNo,
      detail: {
        pickSource,
        allocations: resolvedLines.flatMap((line) =>
          line.allocations.map((allocation) => ({ sku: line.item.sku, ...allocation })),
        ),
        clientRequestId: null,
      },
    })
    return {
      id,
      outboundNo: order.outboundNo,
      // The completion receipt is also consumed by older installed PDA clients.
      status: 'picked',
    }
  }

  private pickFingerprint(id: number, payload: { pickSource?: string; items: { id: number; locationCode?: string; pickedQty?: number; allocations?: { locationCode: string; qty: number }[] }[] }) {
    const items = (payload.items || []).map(item => ({ id: Number(item.id),
      allocations: (item.allocations || (item.locationCode ? [{locationCode:item.locationCode,qty:item.pickedQty}] : [])).map(line => ({locationCode:String(line.locationCode || '').trim().toUpperCase(),qty:Number(line.qty)})).sort((a,b)=>a.locationCode.localeCompare(b.locationCode)||a.qty-b.qty),
    })).sort((a,b)=>a.id-b.id)
    return createHash('sha256').update(JSON.stringify([id,payload.pickSource === 'pda' ? 'pda' : 'pick_list',items])).digest('hex')
  }

  private async readPickReplay(db: any, order: any, payload: any, actor: number, fingerprint: string) {
    const previous = await this.pickReceipt(db, order, String(payload.clientRequestId).trim(), actor)
    if (!previous) return false
    if (previous.action === 'pick_cancel') throw new ConflictException('原拣货请求已取消，本次未扣减库存，请核对原操作结果')
    const detail = previous.detail as any
    // Legacy receipts store resolved allocations, sufficient to verify explicit original lines.
    const original = detail?.requestFingerprint || this.pickFingerprint(Number(order.id), {pickSource:detail?.pickSource,items:order.items.map((item:any)=>({id:Number(item.id),allocations:(detail?.allocations || []).filter((line:any)=>line.sku===item.sku)}))})
    if (original !== fingerprint) throw new ConflictException('原拣货明细、数量或库位不能更改，请核对原请求后重试')
    return true
  }

  private async pickReceipt(db: any, order: any, requestId: string, actor: number) {
    if (!requestId || !requestId.trim() || requestId !== requestId.trim() || requestId.length > 100 || !Number.isSafeInteger(actor) || actor <= 0) throw new BadRequestException('请使用原账号与有效操作标识核对拣货')
    const previous = await db.operationLog.findFirst({ where: { module: 'outbound', action: { in: ['pick', 'pick_cancel'] }, detail: { path: '$.clientRequestId', equals: requestId } } })
    if (previous && (previous.targetId !== order.outboundNo || Number(previous.operatorId) !== actor)) throw new ConflictException('原拣货操作属于其它账号或出库单，请回原单核对')
    return previous
  }

  async pickRequest(id: number, requestId: string, actor: number) {
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在')
    const receipt = await this.pickReceipt(this.prisma, order, requestId, actor)
    return { requestId, id, outboundNo: order.outboundNo, currentStatus: outboundWorkStatus(order),
      outcome: receipt ? receipt.action === 'pick_cancel' ? 'cancelled' : 'confirmed' : 'unknown' }
  }

  async cancelPickRequest(id: number, requestId: string, actor: number) {
    if (!Number.isSafeInteger(actor) || actor <= 0) throw new BadRequestException('请使用原账号核对拣货')
    // Use exactly the same locks as pick: whichever commits first determines the immutable outcome.
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(actor)} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({ where: { id: BigInt(id) } })
      if (!order) throw new NotFoundException('出库单不存在')
      const receipt = await this.pickReceipt(tx, order, requestId, actor)
      if (!receipt) {
        const operator = await tx.sysUser.findUnique({ where: { id: BigInt(actor) }, select: { realName: true, username: true } })
        await tx.operationLog.create({ data: { module: 'outbound', action: 'pick_cancel', targetType: 'outbound_order', targetId: order.outboundNo,
          operatorId: BigInt(actor), operatorName: operator?.realName || operator?.username, detail: { clientRequestId: requestId, outboundId: id } } })
      }
      return { requestId, id, outboundNo: order.outboundNo, currentStatus: outboundWorkStatus(order),
        outcome: receipt?.action === 'pick' ? 'confirmed' : 'cancelled' }
    })
  }

  async startReview(id: number, operatorId?: number) {
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({ where: { id: BigInt(id) } })
      if (!order) throw new NotFoundException('出库单不存在')
      if (order.status === 'exception') throw new BadRequestException('异常单已暂停流程，请先解除异常')
      if (outboundWorkStatus(order) === 'pending_relabel') throw new BadRequestException('请先完成换标，再开始复核')
      if (order.status === 'reviewing') return
      if (order.status !== 'picked') {
        throw new BadRequestException('仅已拣货状态可开始复核')
      }
      const changed = await tx.outboundOrder.updateMany({
        where: { id: BigInt(id), status: 'picked' },
        data: { status: 'reviewing' },
      })
      if (changed.count !== 1) throw new ConflictException('出库单状态已变化，请重新核对复核进度')
      const operator = operatorId ? await tx.sysUser.findUnique({ where: { id: BigInt(operatorId) }, select: { realName: true, username: true } }) : null
      await tx.operationLog.create({ data: {
        operatorId: operatorId ? BigInt(operatorId) : undefined,
        operatorName: operator?.realName || operator?.username,
        module: 'outbound',
        action: 'start_review',
        targetType: 'outbound_order',
        targetId: order.outboundNo,
        detail: { reviewSource: 'pda_or_web' },
      } })
    })
    return this.detail(id)
  }

  /**
   * 复核与换标合一保存：核验全部 SKU 扫齐后，一次性落库换标确认与复核记录，
   * 状态保持 reviewing（已复核换标·待打包称重），后续在出库单管理单独执行打包称重(pack)。
   */
  async completeReviewRelabel(
    id: number,
    payload: {
      clientRequestId?: string
      printedCount?: number
      items: Array<{
        id: number
        scannedQty: number
        scannedCode?: string
        printedLabels?: number
      }>
    },
    operatorId?: number,
  ) {
    const clientRequestId = String(payload?.clientRequestId || '').trim()
    const rawItems = Array.isArray(payload?.items) ? payload.items : []
    if (!rawItems.length) {
      throw new BadRequestException('请先扫码完成全部商品复核后再保存')
    }

    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({
        where: { id: BigInt(id) },
        include: { items: { orderBy: { id: 'asc' } } },
      })
      if (!order) throw new NotFoundException('出库单不存在')

      if (clientRequestId) {
        const replayed = await tx.operationLog.findFirst({
          where: {
            module: 'outbound',
            action: 'complete_review_relabel',
            targetId: order.outboundNo,
            clientRequestId,
          },
          select: { id: true },
        })
        if (replayed) return
      }

      if (order.status === 'exception') {
        throw new BadRequestException('异常单已暂停流程，请先解除异常')
      }
      const workStatus = outboundWorkStatus(order)
      if (!['pending_relabel', 'picked', 'reviewing'].includes(workStatus)) {
        throw new BadRequestException('当前状态不可提交复核换标结果')
      }
      const picked = REVIEW_STATUSES.includes(order.status)
        || Boolean(order.pickedAt)
        || (order.items.length > 0 && order.items.every(line => (line.pickedQty ?? 0) >= line.qty))
      if (!picked) {
        throw new BadRequestException('该出库单尚未完成拣货，请先拣货再提交复核换标')
      }

      const scanById = new Map(rawItems.map(item => [Number(item.id), item]))
      const incomplete: string[] = []
      for (const line of order.items) {
        const scanned = scanById.get(Number(line.id))
        const scannedQty = Math.floor(Number(scanned?.scannedQty) || 0)
        if (scannedQty !== line.qty) {
          incomplete.push(`${line.sku}（已扫 ${scannedQty}/${line.qty}）`)
        }
      }
      if (incomplete.length) {
        throw new BadRequestException(`仍有未复核完成的商品：${incomplete.join('、')}`)
      }

      const now = new Date()
      let totalPrinted = Math.max(0, Math.floor(Number(payload.printedCount) || 0))
      const relabelNeed = order.items
        .filter((line) => order.needsRelabel && line.needsRelabel !== false)
        .reduce((sum, line) => sum + line.qty, 0)
      const printedFromItems = rawItems.reduce((sum, item) => sum + Math.max(0, Math.floor(Number(item.printedLabels) || 0)), 0)
      if (relabelNeed > 0 && Math.max(totalPrinted, printedFromItems) < relabelNeed) {
        throw new BadRequestException(`仍有未完成的换标打印任务（已处理 ${Math.max(totalPrinted, printedFromItems)}/${relabelNeed}），禁止完成验货`)
      }
      if (totalPrinted === 0) {
        totalPrinted = rawItems.reduce((sum, item) => sum + Math.max(0, Math.floor(Number(item.printedLabels) || 0)), 0)
      }

      for (const line of order.items) {
        const scanned = scanById.get(Number(line.id))
        const scannedCode = String(scanned?.scannedCode || line.sku).trim().slice(0, 50)
        const lineNeedsRelabel = Boolean(order.needsRelabel && line.needsRelabel !== false)
        await tx.outboundOrderItem.update({
          where: { id: line.id },
          data: {
            oldBarcode: scannedCode || line.oldBarcode,
            ...(lineNeedsRelabel ? { relabelScannedAt: now } : {}),
          },
        })
      }

      await tx.outboundOrder.update({
        where: { id: order.id },
        data: {
          status: 'reviewing',
          reviewerId: operatorId ? BigInt(operatorId) : order.reviewerId,
          reviewedAt: now,
          reviewSource: 'pick_list',
          ...(order.needsRelabel
            ? { relabelConfirmedAt: order.relabelConfirmedAt ?? now }
            : {}),
          ...(totalPrinted > 0
            ? { relabelPrintCount: { increment: totalPrinted } }
            : {}),
        },
      })

      await tx.operationLog.create({
        data: {
          operatorId: operatorId ? BigInt(operatorId) : null,
          module: 'outbound',
          action: 'complete_review_relabel',
          targetId: order.outboundNo,
          clientRequestId: clientRequestId || null,
          detail: {
            clientRequestId: clientRequestId || undefined,
            printedCount: totalPrinted,
            needsRelabel: order.needsRelabel,
            itemCount: order.items.length,
            totalQty: order.items.reduce((sum, line) => sum + line.qty, 0),
          },
        },
      })
    }, { timeout: 20000 })

    try {
      await this.prisma.outboundReviewProgress.deleteMany({ where: { outboundId: BigInt(id) } })
    } catch {
      // 历史库尚未升级进度表时不影响复核保存
    }
    return this.detail(id)
  }

  async saveReviewProgress(id: number, payload: Record<string, unknown>, operatorId?: number) {
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在')
    if (!['pending_relabel', 'picked', 'reviewing'].includes(outboundWorkStatus(order)) && order.status !== 'reviewing') {
      throw new BadRequestException('当前状态不可保存验货进度')
    }
    const progressJson = payload && typeof payload === 'object' ? payload : {}
    await this.prisma.outboundReviewProgress.upsert({
      where: { outboundId: order.id },
      create: { outboundId: order.id, operatorId: operatorId ? BigInt(operatorId) : null, progressJson: progressJson as any },
      update: { operatorId: operatorId ? BigInt(operatorId) : null, progressJson: progressJson as any },
    })
    return { id, saved: true }
  }

  async getReviewProgress(id: number) {
    const row = await this.prisma.outboundReviewProgress.findUnique({ where: { outboundId: BigInt(id) } })
    return row ? { id, progress: row.progressJson, updatedAt: row.updatedAt } : { id, progress: null }
  }

  async reportPickException(
    id: number,
    payload: {
      itemId: number
      locationCode: string
      pickedQty: number
      problemType?: string
      remark?: string
      clientRequestId?: string
    },
    operatorId?: number,
  ) {
    const order = await this.prisma.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: { items: true },
    })
    if (!order) throw new NotFoundException('出库单不存在')
    if (!['pending_pick', 'picking'].includes(order.status)) throw new BadRequestException('当前状态不可登记拣货异常')
    const item = order.items.find((line) => Number(line.id) === Number(payload.itemId))
    if (!item) throw new BadRequestException('拣货明细不存在')
    const pickedQty = Math.max(0, Math.floor(Number(payload.pickedQty) || 0))
    if (pickedQty > item.qty) throw new BadRequestException('异常登记不能虚增已拣数量')
    const remaining = Math.max(0, item.qty - pickedQty)
    const plan = remaining > 0
      ? await this.suggestPickLocations(order.warehouseCode, item.sku, remaining)
      : { suggestions: [] as Array<{ locationCode: string; pickQty: number; available: number }>, uncovered: 0 }
    const usable = (plan.suggestions || []).filter((row) => String(row.locationCode || '').toUpperCase() !== String(payload.locationCode || '').trim().toUpperCase())
    const reallocated = usable.reduce((sum, row) => sum + row.pickQty, 0)
    const shortage = remaining > 0 && reallocated < remaining
    if (shortage || remaining <= 0) {
      await this.setProblem(id, {
        markType: 'problem',
        problemType: payload.problemType || (shortage ? 'stock_short' : 'other'),
        problemRemark: payload.remark || `${item.sku}@${payload.locationCode} 已拣 ${pickedQty}/${item.qty}`,
        clientRequestId: payload.clientRequestId,
      }, operatorId)
    } else {
      await this.opLog.log({
        operatorId,
        module: 'outbound',
        action: 'pick_exception_realloc',
        targetType: 'outbound_order',
        targetId: order.outboundNo,
        detail: { itemId: payload.itemId, locationCode: payload.locationCode, pickedQty, remaining, suggestions: usable },
      })
    }
    return {
      id,
      sku: item.sku,
      pickedQty,
      remaining,
      reallocated: !shortage && remaining > 0,
      shortage,
      suggestions: usable,
      uncovered: Math.max(0, remaining - reallocated),
    }
  }

  async listCartonSpecs(query?: { warehouseCode?: string; customerId?: number; barcode?: string }) {
    if (query?.barcode) return this.cartonHelper.lookupByBarcode(query.barcode, query.warehouseCode, query.customerId)
    return this.cartonHelper.list({ warehouseCode: query?.warehouseCode, enabledOnly: true, customerId: query?.customerId })
  }

  async upsertCartonSpec(body: any, operatorId?: number) {
    return this.cartonHelper.upsert(body, operatorId)
  }

  async pack(
    id: number,
    payload?: {
      isPalletized?: boolean
      palletInfo?: string
      reviewSource?: ReviewSource
      skipPack?: boolean
      cartons?: OutboundCartonInput[]
      clientRequestId?: string
      confirmShip?: boolean
    },
    operatorId?: number,
  ) {
    const clientRequestId = String(payload?.clientRequestId || '').trim()
    if (clientRequestId && (clientRequestId.length > 100 || !Number.isSafeInteger(operatorId) || Number(operatorId) <= 0)) throw new BadRequestException('请使用原账号与有效操作标识核对复核打包')
    const requestFingerprint = this.packFingerprint(id, payload)
    const duplicate = await this.prisma.$transaction(async tx => {
      if (clientRequestId) await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId!)} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({
        where: { id: BigInt(id) },
        include: { items: true },
      })
      if (!order) throw new NotFoundException('出库单不存在')
      if (clientRequestId && await this.readPackReplay(tx, order, clientRequestId, operatorId!, requestFingerprint)) return true
      if (order.status === 'exception') throw new BadRequestException('异常单已暂停流程，请先解除异常')
      if (order.isProblem) throw new BadRequestException('出库单存在未解决异常，禁止装箱发货')
      if (outboundWorkStatus(order) === 'pending_relabel') throw new BadRequestException('请先完成换标，再提交复核')
      if (!REVIEW_STATUSES.includes(order.status)) {
        throw new BadRequestException('当前状态不可装箱（需先完成拣货与验货）')
      }
      if (!order.reviewedAt) {
        throw new BadRequestException('请先完成逐件验货并保存复核结果，再装箱称重')
      }
      const reviewSource: ReviewSource = payload?.reviewSource === 'pda' ? 'pda' : 'pick_list'

      let remark = order.remark || ''
      const preDeduct = parseOmsOutboundPreDeduct(remark)
      const meta = parseOmsOutboundMeta(remark)
      const skipPack = Boolean(payload?.skipPack)
      const cartonsInput = Array.isArray(payload?.cartons) ? payload!.cartons! : []

      if (skipPack && cartonsInput.length > 0) {
        throw new BadRequestException('选择不打包时无需录入实测外箱尺寸')
      }

      if (preDeduct && !skipPack && cartonsInput.length === 0) {
        throw new BadRequestException('OMS 出库单请录入外箱实测尺寸与重量')
      }

      if (skipPack && preDeduct) {
        const measuredAt = new Date().toISOString()
        const totalVolumeM3 = Number(preDeduct.totalVolumeM3) || 0
        const totalWeightKg = Number(preDeduct.totalWeightKg) || 0
        const measure: OmsOutboundMeasure = {
          cartons: [],
          totalVolumeM3,
          totalWeightKg,
          measuredAt,
        }
        let actualFees: OmsOutboundActualFees
        if (Array.isArray(preDeduct.lines) && preDeduct.lines.length > 0) {
          const mapChargeType = (rawType: string) => {
            const raw = String(rawType || '').trim().toLowerCase()
            if (raw.includes('ship') || raw === 'freight' || raw === 'shipping') return 'outbound_ship'
            if (raw.includes('pick')) return 'picking'
            if (raw.includes('relabel') || raw.includes('label')) return 'relabel'
            return 'handling'
          }
          const lines = preDeduct.lines.map(l => ({
            type: l.type,
            label: l.label || (l.type === 'shipping' ? '物流费' : '操作费'),
            amount: Math.round((Number(l.amount) || 0) * 100) / 100,
            detail: `不打包 · 按客户原数据 · ${l.detail || '原预扣计费'}`,
            chargeType: mapChargeType(l.type),
          }))
          const actualTotal = Math.round(lines.reduce((s, l) => s + Math.round(l.amount * 100), 0)) / 100
          actualFees = {
            lines,
            actualTotal,
            calculatedAt: measuredAt,
          }
        } else {
          const totalQty = order.items.reduce((s, i) => s + (i.pickedQty || i.qty), 0)
          const snapshot = resolveFeeTemplateSnapshot(preDeduct.templateSnapshot, {
            shippingMethod: meta.shippingMethod || order.logisticsProduct || undefined,
            destRegion: preDeduct.destRegion || meta.destRegion,
          })
          const { lines, total } = calculateOutboundActualFees({
            totalVolumeM3,
            totalWeightKg,
            totalQty,
            skuLineCount: order.items.length,
            snapshot,
          })
          actualFees = {
            lines: lines.map(l => ({
              type: l.type,
              label: l.label,
              amount: l.amount,
              detail: `不打包 · 按客户原数据 · ${l.detail}`,
              chargeType: l.chargeType,
            })),
            actualTotal: total,
            calculatedAt: measuredAt,
          }
        }
        remark = upsertOutboundActualFeesInRemark(
          upsertOutboundMeasureInRemark(remark, measure),
          actualFees,
        )
      } else if (cartonsInput.length > 0) {
        const resolvedCartons: OutboundCartonInput[] = []
        for (const carton of cartonsInput) {
          const packMode = String(carton.packMode || (carton.specCode ? 'standard' : '')).trim()
          if (packMode === 'standard' || carton.specCode) {
            const spec = await this.cartonHelper.resolveCartonCharge({
              specCode: carton.specCode,
              warehouseCode: order.warehouseCode,
              customerId: order.customerId,
            })
            if (!spec) throw new BadRequestException('请选择有效的纸箱规格')
            resolvedCartons.push({
              ...carton,
              packMode: 'standard',
              specCode: spec.specCode,
              specName: spec.name,
              unitPrice: spec.unitPrice,
              lengthCm: carton.lengthCm || spec.lengthCm,
              widthCm: carton.widthCm || spec.widthCm,
              heightCm: carton.heightCm || spec.heightCm,
            })
          } else {
            resolvedCartons.push({ ...carton, packMode: packMode || carton.packMode })
          }
        }
        const computed = computeOutboundCartonMeasures(resolvedCartons)
        const totals = sumOutboundCartonTotals(computed)
        const measuredAt = new Date().toISOString()
        const measure: OmsOutboundMeasure = {
          cartons: computed,
          totalVolumeM3: totals.totalVolumeM3,
          totalWeightKg: totals.totalWeightKg,
          measuredAt,
        }
        const totalQty = order.items.reduce((s, i) => s + (i.pickedQty || i.qty), 0)
        const snapshot = resolveFeeTemplateSnapshot(preDeduct?.templateSnapshot, {
          shippingMethod: meta.shippingMethod || order.logisticsProduct || undefined,
          destRegion: preDeduct?.destRegion || meta.destRegion,
        })
        const { lines, total } = calculateOutboundActualFees({
          totalVolumeM3: totals.totalVolumeM3,
          totalWeightKg: totals.totalWeightKg,
          totalQty,
          skuLineCount: order.items.length,
          snapshot,
        })
        const wantsPackaging = resolvedCartons.some((carton) => carton.packMode || carton.specCode)
        const packaging = wantsPackaging
          ? calculatePackagingFees({
            cartons: computed,
            rule: snapshot.packaging || preDeduct?.templateSnapshot?.packaging,
          })
          : { lines: [], total: 0 }
        const feeLines = [...lines, ...packaging.lines]
        const actualFees: OmsOutboundActualFees = {
          lines: feeLines.map(l => ({
            type: l.type,
            label: l.label,
            amount: l.amount,
            detail: l.detail,
            chargeType: l.chargeType,
          })),
          actualTotal: Math.round((total + packaging.total) * 100) / 100,
          calculatedAt: measuredAt,
        }
        remark = upsertOutboundActualFeesInRemark(
          upsertOutboundMeasureInRemark(remark, measure),
          actualFees,
        )
      }

      const changed = await tx.outboundOrder.updateMany({
        where: { id: BigInt(id), status: order.status },
        data: {
          status: 'packed',
          reviewerId: operatorId ? BigInt(operatorId) : order.reviewerId,
          reviewedAt: order.reviewedAt,
          reviewSource,
          isPalletized: payload?.isPalletized ?? order.isPalletized,
          palletInfo: payload?.isPalletized === false ? null : payload?.palletInfo !== undefined ? String(payload.palletInfo || '').trim() || null : order.palletInfo,
          remark,
        },
      })
      if (changed.count !== 1) throw new ConflictException('出库单状态已变化，请核对原复核结果，勿重复提交')
      const operator = operatorId ? await tx.sysUser.findUnique({ where: { id: BigInt(operatorId) }, select: { realName: true, username: true } }) : null
      await tx.operationLog.create({
        data: {
          operatorId: operatorId ? BigInt(operatorId) : undefined,
          operatorName: operator?.realName || operator?.username,
          module: 'outbound',
          action: 'pack',
          targetType: 'outbound_order',
          targetId: order.outboundNo,
          detail: { reviewSource, cartonCount: cartonsInput.length, skipPack, clientRequestId, requestFingerprint },
        },
      })
      return false
    })
    if (duplicate) return { ...(await this.detail(id)), duplicate: true }
    return this.detail(id)
  }

  private packFingerprint(id: number, payload: any) {
    return createHash('sha256').update(JSON.stringify([id, payload?.isPalletized ?? null, String(payload?.palletInfo || '').trim(),
      payload?.reviewSource === 'pda' ? 'pda' : 'pick_list', Boolean(payload?.skipPack),
      (payload?.cartons || []).map((c: any) => [Number(c.lengthCm), Number(c.widthCm), Number(c.heightCm), Number(c.grossWeightKg), String(c.packMode || ''), String(c.specCode || '')])])).digest('hex')
  }

  private async packReceipt(db: any, order: any, requestId: string, actor: number) {
    if (!requestId || !requestId.trim() || requestId !== requestId.trim() || requestId.length > 100 || !Number.isSafeInteger(actor) || actor <= 0) throw new BadRequestException('请使用原账号与有效操作标识核对复核打包')
    const receipt = await db.operationLog.findFirst({ where: { module: 'outbound', action: { in: ['pack', 'pack_cancel'] }, detail: { path: '$.clientRequestId', equals: requestId } } })
    if (receipt && (receipt.targetId !== order.outboundNo || Number(receipt.operatorId) !== actor)) throw new ConflictException('原复核操作属于其它账号或出库单，请回原单核对')
    return receipt
  }

  private async readPackReplay(db: any, order: any, requestId: string, actor: number, fingerprint: string) {
    const receipt = await this.packReceipt(db, order, requestId, actor)
    if (!receipt) return false
    if (receipt.action === 'pack_cancel') throw new ConflictException('原复核请求已取消，请核对原操作结果')
    if (!(receipt.detail as any)?.requestFingerprint) throw new ConflictException('历史复核记录缺少原明细，请返回原单核对尺寸、重量和费用')
    if ((receipt.detail as any).requestFingerprint !== fingerprint) throw new ConflictException('原复核的尺寸、重量或打托资料不能更改，请核对原请求后重试')
    return true
  }

  async packRequest(id: number, requestId: string, actor: number) {
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在')
    const receipt = await this.packReceipt(this.prisma, order, requestId, actor)
    return { requestId, id, outboundNo: order.outboundNo, currentStatus: outboundWorkStatus(order),
      outcome: receipt ? receipt.action === 'pack_cancel' ? 'cancelled' : 'confirmed' : 'unknown' }
  }

  async cancelPackRequest(id: number, requestId: string, actor: number) {
    if (!Number.isSafeInteger(actor) || actor <= 0) throw new BadRequestException('请使用原账号核对复核打包')
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(actor)} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({ where: { id: BigInt(id) } })
      if (!order) throw new NotFoundException('出库单不存在')
      const receipt = await this.packReceipt(tx, order, requestId, actor)
      if (!receipt) {
        const operator = await tx.sysUser.findUnique({ where: { id: BigInt(actor) }, select: { realName: true, username: true } })
        await tx.operationLog.create({ data: { module: 'outbound', action: 'pack_cancel', targetType: 'outbound_order', targetId: order.outboundNo,
          operatorId: BigInt(actor), operatorName: operator?.realName || operator?.username, detail: { clientRequestId: requestId, outboundId: id } } })
      }
      return { requestId, id, outboundNo: order.outboundNo, currentStatus: outboundWorkStatus(order), outcome: receipt?.action === 'pack' ? 'confirmed' : 'cancelled' }
    })
  }

  async setAppointment(id: number, payload: { appointmentStatus?: string; appointmentDate?: string | null }) {
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在')
    if (order.status === 'cancelled') throw new BadRequestException('已取消单不可预约')

    const appointmentDate =
      payload.appointmentDate === null
        ? null
        : payload.appointmentDate !== undefined
          ? parseWorkDate(payload.appointmentDate)
          : undefined
    if (payload.appointmentDate !== undefined && payload.appointmentDate !== null && !appointmentDate) {
      throw new BadRequestException('预约送仓日期无效，请按年-月-日填写，例如 2026-11-11')
    }

    let status = payload.appointmentStatus?.trim()
    if (!status) {
      if (appointmentDate) status = 'scheduled'
      else throw new BadRequestException('请选择预约状态或填写预约送仓日期')
    }
    if (appointmentDate && status === 'none') status = 'scheduled'

    await this.prisma.outboundOrder.update({
      where: { id: BigInt(id) },
      data: {
        appointmentStatus: status,
        ...(payload.appointmentDate !== undefined ? { appointmentDate } : {}),
      },
    })
    return this.detail(id)
  }

  async deliver(id: number, payload?: { podCode?: string; outcome?: string }) {
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在')
    const outcome = parseDeliveryOutcome(payload?.outcome)
    if (!outcome) throw new BadRequestException('派送结果无效，请使用已送达、部分签收或派送失败')
    if (!canApplyDeliveryOutcome(order.status, outcome)) {
      throw new BadRequestException(
        order.status === outcome
          ? '出库单已是该派送状态'
          : '仅已发运、部分签收或派送失败的出库单可更新派送结果',
      )
    }
    if (outcome === 'delivered') {
      const pod = await this.prisma.outboundAttachment.findFirst({
        where: { outboundId: order.id, fileType: 'pod' },
        select: { id: true },
      })
      if (!pod && !order.podCode) {
        throw new BadRequestException('全部签收前必须上传有效 POD 签收文件')
      }
    }
    await this.prisma.outboundOrder.update({
      where: { id: BigInt(id) },
      data: {
        status: outcome,
        deliveredAt: outcome === 'delivery_failed' ? order.deliveredAt : new Date(),
        podCode: payload?.podCode?.trim().slice(0, 80) || undefined,
      },
    })
    const detail = await this.detail(id)
    await this.pushOutboundStatusToOms(order.outboundNo)
    return detail
  }

  async ship(id: number, operatorId?: number, payload?: { trackingNo?: string; carrier?: string; logisticsProduct?: string; clientRequestId?: string }, ipAddress?: string) {
    if (!Number.isSafeInteger(operatorId) || !operatorId || operatorId <= 0) throw new BadRequestException('请重新登录后核对发运操作')
    const clientRequestId = String(payload?.clientRequestId || '')
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(clientRequestId)) throw new BadRequestException('请重新打开发运窗口，使用原操作标识提交')
    const request = { id, trackingNo: payload?.trackingNo?.trim() || '', carrier: payload?.carrier?.trim() || '', logisticsProduct: payload?.logisticsProduct?.trim() || '' }
    const requestFingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
    const initial = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!initial) throw new NotFoundException('出库单不存在，请返回列表重新选择')
    const result = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId)} FOR UPDATE`
      const previous = await tx.operationLog.findFirst({ where: { module: 'outbound', action: 'ship', operatorId: BigInt(operatorId), detail: { path: '$.clientRequestId', equals: clientRequestId } } })
      if (previous) {
        if (previous.targetId !== initial.outboundNo || (previous.detail as any)?.requestFingerprint !== requestFingerprint) throw new ConflictException('原发运操作对应的单据或内容不同，请核对原请求，勿修改后重试')
        return { duplicate: true }
      }
      if (initial.customerId) await tx.$queryRaw`SELECT id FROM customer WHERE id = ${initial.customerId} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({ where: { id: BigInt(id) }, include: { items: true, pickAllocations: true } })
      if (!order) throw new NotFoundException('出库单不存在，请返回列表重新选择')
      if (order.customerId !== initial.customerId) throw new ConflictException('出库客户资料已变化，请重新核对单据后发运')
      if (order.status === 'exception') throw new BadRequestException('异常单已暂停流程，请先解除异常')
      if (order.status !== 'packed') throw new ConflictException('当前状态不可再次发运；已发运单据请使用“核对发运同步”继续，本次未再扣款')
      if (order.isProblem) throw new BadRequestException('出库单存在未解决异常，禁止发货')
      await this.outboundBilling.recordShipCharges(order, tx, operatorId)
      for (const productId of [...new Set(order.items.map(item => item.productId))].sort((a, b) => a < b ? -1 : 1)) {
        await tx.$queryRaw`SELECT id FROM inventory WHERE product_id = ${productId} AND warehouse_code = ${order.warehouseCode} FOR UPDATE`
      }
      const inventoryLogIds: string[] = []
      for (const item of order.items) {
        const pickQty = item.pickedQty || item.qty
        const log = await this.inventoryMutation.shipDeductWarehouse(tx, {
          productId: item.productId,
          sku: item.sku,
          warehouseCode: order.warehouseCode,
          qty: pickQty,
          referenceNo: order.outboundNo,
          operatorId,
          remark: item.locationCode ? `库位 ${item.locationCode}` : undefined,
        })
        if (log?.id != null) inventoryLogIds.push(String(log.id))

        // 新拣货流程已在确认拣货时扣减库位库存；这里只为历史订单保留兼容逻辑。
        if (!order.pickAllocations.length && item.locationCode) {
          const loc = await tx.warehouseLocation.findFirst({
            where: { warehouseCode: order.warehouseCode, locationCode: item.locationCode },
          })
          if (loc) {
            const invLoc = await tx.inventoryLocation.findFirst({
              where: { locationId: loc.id, sku: item.sku },
            })
            if (invLoc) {
              const after = invLoc.qty - pickQty
              if (after <= 0) {
                await tx.inventoryLocation.delete({ where: { id: invLoc.id } })
              } else {
                await tx.inventoryLocation.update({
                  where: { id: invLoc.id },
                  data: { qty: after },
                })
              }
            }
          }
        }
      }

      if (order.pickAllocations.length) {
        await tx.outboundPickAllocation.updateMany({
          where: { outboundId: order.id, status: 'picked' },
          data: { status: 'shipped', shippedAt: new Date() },
        })
      }

      const transitioned = await tx.outboundOrder.updateMany({
        where: { id: BigInt(id), status: 'packed' },
        data: {
          status: 'shipped',
          shippedAt: new Date(),
          trackingNo: payload?.trackingNo?.trim() || order.trackingNo || undefined,
          carrier: payload?.carrier?.trim() || order.carrier || undefined,
          logisticsProduct: payload?.logisticsProduct?.trim() || order.logisticsProduct || undefined,
        },
      })
      if (transitioned.count !== 1) {
        throw new BadRequestException('出库单状态已变化，发运操作已回滚，请刷新后重试')
      }
      await tx.operationLog.create({ data: { operatorId: BigInt(operatorId), module: 'outbound', action: 'ship', targetType: 'outbound_order', targetId: order.outboundNo, ipAddress, detail: { clientRequestId, requestFingerprint, request, inventoryLogIds } } })
      return { duplicate: false }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 })
    return this.syncShipment(id, result.duplicate)
  }

  /** Read the committed payment receipt and retry notifications; never deduct stock or funds here. */
  async syncShipment(id: number, duplicate = false) {
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在，请返回列表重新选择')
    if (!order.shippedAt || (!isPostShipStatus(order.status) && order.status !== 'exception')) throw new BadRequestException('请先完成发运；当前单据无需恢复发运同步')
    const charges = await this.outboundBilling.paidShipCharges(order)
    const feeOk = order.customerId ? await this.pushOutboundFeesToOms(order.outboundNo, charges) : true
    const billingOk = order.customerId ? await this.billing.pushCustomerBillingToOms(Number(order.customerId)) : true
    const statusOk = await this.pushOutboundStatusToOms(order.outboundNo, true)
    const feePending = !feeOk || !billingOk, syncPending = !statusOk
    return { ...(await this.detail(id)), duplicate, feePending, syncPending,
      ...(feePending || syncPending ? { warning: '发运、库存与扣费已保存，但OMS费用、状态或库存同步未完成。请使用原操作重试，或返回列表选择“核对发运同步”，勿再次发运或扣款' } : { message: duplicate ? '原发运操作已完成，本次仅核对同步，未重复扣库存或扣款' : '发运与费用已保存，OMS同步已完成' }) }
  }

  /** 财务核对补记历史发运支付凭据；只写凭据，不改余额、不重复扣款。 */
  async verifyHistoricShipPayment(id: number, data: { clientRequestId?: string; reason?: string; confirmedTotal?: number }, operatorId?: number) {
    return this.outboundBilling.verifyHistoricShipPayment(id, data, operatorId)
  }

  async cancelFromOms(outboundNo: string, customerCode: string) {
    const customer = await this.prisma.customer.findUnique({
      where: { customerCode: String(customerCode || '').trim() },
    })
    const order = customer && await this.prisma.outboundOrder.findFirst({
      where: { outboundNo: String(outboundNo || '').trim(), customerId: customer.id },
      select: { id: true },
    })
    if (!order) throw new NotFoundException('出库单不存在')
    await this.cancel(Number(order.id), { customerId: customer!.id, pendingOnly: true })
    return this.getByOutboundNoForOms(outboundNo)
  }

  async returnToPendingPick(id: number, operatorId: number) {
    const outboundNo = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = await tx.outboundOrder.findUnique({
        where: { id: BigInt(id) }, include: { pickAllocations: true },
      })
      if (!order) throw new NotFoundException('出库单不存在')
      const awaitingRelabel = outboundWorkStatus(order) === 'pending_relabel' && order.pickedAt && !order.reviewedAt
      if (order.status !== 'picked' && !awaitingRelabel) throw new BadRequestException('仅已拣货的出库单可以返回未拣货')
      const transitioned = await tx.outboundOrder.updateMany({
        where: { id: order.id, status: order.status },
        data: { status: 'pending_pick', pickerId: null, pickSource: null, pickedAt: null, pickingStartedAt: null },
      })
      if (transitioned.count !== 1) throw new ConflictException('出库单状态已变化，请刷新后重试')
      for (const allocation of order.pickAllocations.filter(row => row.status === 'picked')) {
        await this.inventoryMutation.restoreLocationQty(tx, {
          productId: allocation.productId, sku: allocation.sku,
          warehouseCode: allocation.warehouseCode, locationId: allocation.locationId,
          locationCode: allocation.locationCode, inventoryLocationId: allocation.inventoryLocationId,
          qty: allocation.qty,
        })
      }
      await tx.outboundPickAllocation.updateMany({
        where: { outboundId: order.id, status: 'picked' },
        data: { status: 'cancelled', cancelledAt: new Date() },
      })
      await tx.outboundOrderItem.updateMany({
        where: { outboundId: order.id }, data: { pickedQty: 0, locationCode: null },
      })
      await tx.operationLog.create({ data: {
        operatorId: BigInt(operatorId), module: 'outbound', action: 'return_pending_pick',
        targetType: 'outbound_order', targetId: order.outboundNo,
        detail: { fromStatus: order.status, toStatus: 'pending_pick', pickerId: order.pickerId?.toString() || null },
      } })
      return order.outboundNo
    })
    await this.pushOutboundStatusToOms(outboundNo)
    return this.detail(id)
  }

  async reissue(id: number, operatorId: number) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const source = await tx.outboundOrder.findUnique({
        where: { id: BigInt(id) },
        include: { items: { orderBy: { productId: 'asc' } }, attachments: true },
      })
      if (!source) throw new NotFoundException('出库单不存在')
      if (source.status !== 'cancelled') throw new BadRequestException('仅已作废的出库单可以重新出库')

      const previous = await tx.operationLog.findFirst({
        where: { module: 'outbound', action: 'reissue', targetType: 'outbound_order', targetId: source.outboundNo },
      })
      const detail = previous?.detail as { outboundNo?: string } | null | undefined
      if (detail?.outboundNo) return { outboundNo: detail.outboundNo, alreadyReissued: true }

      if (!source.items.length) throw new BadRequestException('原出库单缺少商品明细')
      const stockSource = parseStockSourceFromRemark(source.remark)
      const preDeduct = parseOmsOutboundPreDeduct(source.remark)
      const total = Math.max(0, Number(preDeduct?.preDeductTotal) || 0)
      const { customerId, warehouseCode } = source
      if (customerId) await tx.$queryRaw`SELECT id FROM customer WHERE id = ${customerId} FOR UPDATE`
      const customer = customerId ? await tx.customer.findUnique({ where: { id: customerId } }) : null
      if ((customerId && customer?.status !== 1) || (!customerId && (stockSource || total > 0))) {
        throw new BadRequestException('原出库单客户不存在或已停用')
      }
      const warehouse = await tx.warehouse.findUnique({ where: { warehouseCode } })
      if (!warehouse || warehouse.status !== 1) throw new BadRequestException('原出库仓库不存在或已停用')

      for (const item of source.items) {
        if (item.qty <= 0) throw new BadRequestException(`${item.sku} 的原出库数量无效`)
        const reserved = await tx.inventory.updateMany({
          where: { productId: item.productId, warehouseCode, availableQty: { gte: item.qty } },
          data: { availableQty: { decrement: item.qty }, lockedQty: { increment: item.qty } },
        })
        if (reserved.count !== 1) throw new BadRequestException(`${item.sku} 可用库存不足，需要 ${item.qty}`)
        if (stockSource === 'catalog' && customerId) {
          const holdings = await tx.customerSkuInventory.findMany({
            where: { customerId, sku: { in: catalogSkuLookupKeys(item.sku) }, quantity: { gt: 0 } },
          })
          if (holdings.length > 1) throw new BadRequestException(`${item.sku} 有多份持有编码，请先核对`)
          const holding = holdings[0]
          if (!holding || holding.quantity < item.qty) {
            throw new BadRequestException(`${item.sku} 客户持有库存不足，需要 ${item.qty}`)
          }
          const consumed = await tx.customerSkuInventory.updateMany({
            where: { id: holding.id, quantity: { gte: item.qty } },
            data: { quantity: { decrement: item.qty } },
          })
          if (consumed.count !== 1) throw new BadRequestException(`${item.sku} 客户持有库存已变化，请重试`)
        }
      }
      if (total > 0 && customerId) {
        const debited = await tx.customer.updateMany({
          where: { id: customerId, status: 1, balance: { gte: total } },
          data: { balance: { decrement: total } },
        })
        if (debited.count !== 1) throw new BadRequestException(`客户余额不足，需预扣 ¥${total.toFixed(2)}`)
      }

      const outboundNo = await this.allocateOutboundNo(customer?.customerCode, null, tx)
      const remark = resetOutboundRemarkForReissue(source.remark, preDeduct)
      await tx.outboundOrder.create({
        data: {
          outboundNo, customerId, warehouseCode, remark,
          status: 'pending_pick',
          createdBy: BigInt(operatorId),
          destType: source.destType,
          fbaNo: source.fbaNo,
          fbaWarehouse: source.fbaWarehouse,
          sellerStoreName: source.sellerStoreName,
          takealotSellerId: source.takealotSellerId,
          takealotBookingRef: source.takealotBookingRef,
          shipmentDueDate: source.shipmentDueDate,
          logisticsProduct: source.logisticsProduct,
          carrier: source.carrier,
          cargoType: source.cargoType,
          batchNo: source.batchNo,
          platform: source.platform,
          appointmentStatus: source.appointmentDate ? 'scheduled' : source.appointmentStatus === 'pending' ? 'pending' : null,
          appointmentDate: source.appointmentDate,
          needsRelabel: source.needsRelabel,
          recipientJson: source.recipientJson,
          attachmentName: source.attachmentName,
          attachmentPath: source.attachmentPath,
          items: {
            create: source.items.map(({ productId, sku, productName, qty, needsRelabel }) => ({
              productId, sku, productName, qty, needsRelabel,
            })),
          },
          attachments: {
            create: source.attachments.filter(({ fileType }) => fileType !== 'pod').map(({
              fileType, fileName, filePath, sku, platformBarcode, unitIndex,
              sourcePage, sourceRow, sourceColumn, labelRole, contentHash,
            }) => ({
              fileType, fileName, filePath, sku, platformBarcode, unitIndex,
              sourcePage, sourceRow, sourceColumn, labelRole, contentHash,
            })),
          },
        },
      })
      if (preDeduct?.lines.length && customerId) {
        await this.billing.recordOutboundCharges({
          customerId: Number(customerId), outboundNo, warehouseCode, source: 'erp', lines: preDeduct.lines,
        }, tx)
      }
      await tx.operationLog.create({
        data: {
          operatorId: BigInt(operatorId), module: 'outbound', action: 'reissue',
          targetType: 'outbound_order', targetId: source.outboundNo, detail: { outboundNo },
        },
      })
      return { outboundNo, alreadyReissued: false }
    }, { timeout: 20000 }).catch(error => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2034'].includes(error.code)) {
        throw new ConflictException('重新出库时发生并发变更，请重试')
      }
      throw error
    })
    if (!result.alreadyReissued) await this.pushOutboundStatusToOms(result.outboundNo)
    return result
  }

  async cancel(id: number, restriction?: { customerId: bigint; pendingOnly: true }) {
    const precheck = await this.prisma.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: { items: true, pickAllocations: true },
    })
    if (!precheck) throw new NotFoundException('出库单不存在')
    if (restriction && precheck.customerId !== restriction.customerId) throw new NotFoundException('出库单不存在')
    if (restriction?.pendingOnly && precheck.status !== 'pending_pick') {
      throw new BadRequestException('仅待拣货的出库单可以撤回，仓库开始拣货后不能撤回')
    }
    if (isPostShipStatus(precheck.status)) throw new BadRequestException('已发运不可取消')
    if (precheck.status === 'cancelled') throw new BadRequestException('出库单已取消')

    let outboundNo = precheck.outboundNo
    let preDeductTotal = 0

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM outbound_order WHERE id = ${BigInt(id)} FOR UPDATE`
      const order = typeof tx.outboundOrder.findUnique === 'function'
        ? await tx.outboundOrder.findUnique({
            where: { id: BigInt(id) },
            include: { items: true, pickAllocations: true },
          })
        : precheck
      if (!order) throw new NotFoundException('出库单不存在')
      if (restriction && order.customerId !== restriction.customerId) throw new NotFoundException('出库单不存在')
      if (restriction?.pendingOnly && order.status !== 'pending_pick') {
        throw new BadRequestException('仅待拣货的出库单可以撤回，仓库开始拣货后不能撤回')
      }
      if (isPostShipStatus(order.status)) throw new BadRequestException('已发运不可取消')
      if (order.status === 'cancelled') throw new BadRequestException('出库单已取消')

      outboundNo = order.outboundNo
      const stockSource = parseStockSourceFromRemark(order.remark)
      const preDeduct = parseOmsOutboundPreDeduct(order.remark)
      preDeductTotal = Math.max(0, Number(preDeduct?.preDeductTotal) || 0)

      if (order.customerId) await tx.$queryRaw`SELECT id FROM customer WHERE id = ${order.customerId} FOR UPDATE`
      if (
        ['pending_pick', 'picking', 'picked', 'reviewing', 'pending_relabel', 'packed', 'exception'].includes(
          order.status,
        )
      ) {
        const sortedItems = [...order.items].sort((a, b) =>
          a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0,
        )
        for (const item of sortedItems) {
          await tx.$queryRaw`
            SELECT id FROM inventory
            WHERE product_id = ${item.productId} AND warehouse_code = ${order.warehouseCode}
            FOR UPDATE
          `
          const inv = await tx.inventory.findUnique({
            where: {
              productId_warehouseCode: { productId: item.productId, warehouseCode: order.warehouseCode },
            },
          })
          if (inv) {
            const releaseLocked = Math.min(inv.lockedQty, item.qty)
            await tx.inventory.update({
              where: { id: inv.id },
              data: {
                availableQty: { increment: item.qty },
                lockedQty: { decrement: releaseLocked },
              },
            })
          }
          if (stockSource === 'catalog' && order.customerId) {
            const restored = await tx.customerSkuInventory.updateMany({
              where: { customerId: order.customerId, sku: item.sku },
              data: { quantity: { increment: item.qty } },
            })
            if (restored.count === 0) {
              const aliases=await tx.customerSkuInventory.findMany({where:{customerId:order.customerId,sku:{in:catalogSkuLookupKeys(item.sku)}}})
              if(aliases.length>1)throw new BadRequestException('持有商品编码存在重复，取消操作已回滚，请先核对')
              if(aliases[0]) {
                await tx.customerSkuInventory.updateMany({where:{id:aliases[0].id},data:{quantity:{increment:item.qty}}})
              } else await tx.customerSkuInventory.create({
                data: {
                  customerId: order.customerId,
                  sku: toCatalogInternalSku(item.sku),
                  productName: item.productName || item.sku,
                  quantity: item.qty,
                },
              })
            }
          }
        }
      }
      // 拣货确认时已扣减库位库存；取消未发运订单时按实际拣货分配原路回补。
      for (const allocation of order.pickAllocations.filter((row) => row.status === 'picked')) {
        await this.inventoryMutation.restoreLocationQty(tx, {
          productId: allocation.productId,
          sku: allocation.sku,
          warehouseCode: allocation.warehouseCode,
          locationId: allocation.locationId,
          locationCode: allocation.locationCode,
          inventoryLocationId: allocation.inventoryLocationId,
          qty: allocation.qty,
        })
      }
      if (order.pickAllocations.length) {
        await tx.outboundPickAllocation.updateMany({
          where: { outboundId: order.id, status: 'picked' },
          data: { status: 'cancelled', cancelledAt: new Date() },
        })
      }
      if (preDeductTotal > 0 && order.customerId) {
        await tx.customer.update({
          where: { id: order.customerId },
          data: { balance: { increment: preDeductTotal } },
        })
      }
      const transitioned = await tx.outboundOrder.updateMany({
        where: { id: BigInt(id), status: order.status },
        data: { status: 'cancelled' },
      })
      if (transitioned.count !== 1) {
        throw new BadRequestException('出库单状态已变化，取消操作已回滚，请刷新后重试')
      }
    })
    await this.pushOutboundStatusToOms(outboundNo)
    if (preDeductTotal > 0) {
      await this.pushOutboundRefundToOms(outboundNo, preDeductTotal)
    }
    return this.detail(id)
  }

  // ───────────── OMS P1：客户预约出库 / 物流回写 ─────────────


  replayOmsStatuses() {
    return this.omsHelper.replayOmsStatuses()
  }

  createFromOms(data: CreateOmsOutboundDto) {
    return this.omsHelper.createFromOms(data)
  }

  listByOmsCustomer(customerCode: string) {
    return this.omsHelper.listByOmsCustomer(customerCode)
  }

  listSkuOutboundsForOms(customerCode: string, sku: string) {
    return this.omsHelper.listSkuOutboundsForOms(customerCode, sku)
  }

  getByOutboundNoForOms(outboundNo: string) {
    return this.omsHelper.getByOutboundNoForOms(outboundNo)
  }

  downloadPodForOms(outboundNo: string, customerCode: string) {
    return this.omsHelper.downloadPodForOms(outboundNo, customerCode)
  }

  listLogisticsByOmsCustomer(customerCode: string) {
    return this.omsHelper.listLogisticsByOmsCustomer(customerCode)
  }

  private pushOutboundFeesToOms(
    outboundNo: string,
    charges: Parameters<OutboundOmsHelper['pushOutboundFeesToOms']>[1],
  ) {
    return this.omsHelper.pushOutboundFeesToOms(outboundNo, charges)
  }

  private pushOutboundRefundToOms(outboundNo: string, preDeductTotal: number) {
    return this.omsHelper.pushOutboundRefundToOms(outboundNo, preDeductTotal)
  }

  private pushOutboundStatusToOms(outboundNo: string, strict = false) {
    return this.omsHelper.pushOutboundStatusToOms(outboundNo, strict)
  }
}
