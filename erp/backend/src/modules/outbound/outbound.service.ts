import { renderPickListHtml } from '@erp/shared/outbound-pick-list'
import { catalogBaseSkuFromInternal, catalogSkuLookupKeys, toCatalogInternalSku } from '../../common/catalog-customer.util'
import { ERP_MASTER_PRODUCT_WHERE } from '../../common/product-source.util'
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { createHash, randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { PrismaService } from '../../common/prisma/prisma.service'
import { PermissionsService } from '../../common/permissions/permissions.service'
import { FileStoreService } from '../../common/file-store.service'
import { OperationLogService } from '../operation-log/operation-log.service'
import { BillingService } from '../billing/billing.service'
import { OutboundBillingService } from './outbound-billing.service'
import { InventoryMutationService } from '../../common/inventory/inventory-mutation.service'
import { PaginationDto, getPagination } from '../../common/dto/pagination.dto'
import { toCsv } from '../../common/csv.util'
import { readableDisplayText } from '../../common/display-text.util'
import {
  APPOINTMENT_LABELS,
  OUTBOUND_STATUSES,
  OUTBOUND_STATUS_LABELS,
  ORDER_EXCEPTION_LABELS,
  PICKING_PROBLEM_LABELS,
  PICK_SOURCE_LABELS,
  REVIEW_SOURCE_LABELS,
  barcodeMatchesProduct,
  canApplyDeliveryOutcome,
  cargoTypeLabel,
  formatPickerStationLabel,
  formatWorkDate,
  isPostShipStatus,
  normalizeScanCode,
  outboundPickBlockedReason,
  parseDeliveryOutcome,
  parseWorkDate,
  pdaPickerMismatchReason,
  resolveCargoType,
  summarizeRemark,
  summarizeSkus,
  type PickSource,
  type ReviewSource,
} from './outbound.policy'
import { isWarehouseStaffRole } from '@erp/shared/permissions.catalog'
import { buildOutboundNo, nextSeqFromNos, outboundNoPrefix } from '@erp/shared/wms-doc-no'
import { notifyOms } from '../../common/oms-notify.util'
import { erpFbaCodesForOmsWarehouse, outboundDestinationLabel } from './oms-warehouse.util'
import { toOmsLogisticsStatus, toOmsOutboundStatus } from './oms-status.util'
import { loadPlatformBarcodesByInternalSku, productScanFields } from '../../common/platform-barcode-lookup.util'
import {
  buildOutboundRemark,
  parseOmsOutboundMeta,
  parseOmsOutboundPreDeduct,
  parseOmsOutboundMeasure,
  parseOmsOutboundActualFees,
  resetOutboundRemarkForReissue,
  upsertOutboundMeasureInRemark,
  upsertOutboundActualFeesInRemark,
  parseStockSourceFromRemark,
  stripOmsSystemTags,
  type OmsOutboundMeasure,
  type OmsOutboundActualFees,
} from '../../common/oms-sync-meta.util'
import {
  computeOutboundCartonMeasures,
  sumOutboundCartonTotals,
  type OutboundCartonInput,
} from './outbound-measure.util'
import {
  calculateOutboundActualFees,
  resolveFeeTemplateSnapshot,
} from './outbound-fee-calc.util'
import { CreateOmsOutboundDto } from './dto/oms-outbound.dto'
import {
  OutboundLabelValidationError,
  decodeAttachmentBase64,
  filterMatchedSkuLabelAttachments,
  mergePdfBuffers,
  normalizeOmsOutboundAttachments,
  safePdfFilename,
  sortStoredLabels,
  type NormalizedOutboundAttachment,
  type OutboundAttachmentInput,
} from './outbound-label.util'

export type OutboundListQuery = PaginationDto & {
  keyword?: string
  status?: string
  warehouseCode?: string
  customerId?: string
  destType?: string
  /** OMS 履约目的仓 id：jhb1 / jhb3 / cpt1 … */
  destWarehouse?: string
  sku?: string
  createdFrom?: string
  createdTo?: string
  appointmentFrom?: string
  appointmentTo?: string
  logisticsProduct?: string
  carrier?: string
  pickerId?: string
  needsRelabel?: string
  isProblem?: string
  batchNo?: string
  platform?: string
  appointmentStatus?: string
  problemType?: string
  exceptionType?: string
}

const REVIEW_STATUSES = ['picked', 'reviewing']
const RELABEL_NOT_CONFIRMED = { needsRelabel: true, relabelConfirmedAt: null }

function outboundWorkStatus(order: { status: string; needsRelabel?: boolean; relabelConfirmedAt?: Date | null }) {
  if (REVIEW_STATUSES.includes(order.status) && order.needsRelabel && !order.relabelConfirmedAt) {
    return 'pending_relabel'
  }
  return order.status
}

function outboundWorkStatusFilter(status: string): Prisma.OutboundOrderWhereInput {
  // Older releases stored orders awaiting relabel as picked or reviewing.
  if (status === 'pending_relabel') {
    return { OR: [
      { status },
      { status: { in: REVIEW_STATUSES }, ...RELABEL_NOT_CONFIRMED },
    ] }
  }
  if (REVIEW_STATUSES.includes(status)) {
    return { status, OR: [{ needsRelabel: false }, { relabelConfirmedAt: { not: null } }] }
  }
  return { status }
}

export type OutboundRecipientPayload = {
  name: string
  province?: string
  city: string
  postalCode: string
  phone: string
  address1: string
  address2?: string
  email?: string
}

function normalizeRecipient(value: unknown): OutboundRecipientPayload | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const recipient = {
    name: String(raw.name || '').trim(),
    province: String(raw.province || '').trim() || undefined,
    city: String(raw.city || '').trim(),
    postalCode: String(raw.postalCode || '').trim(),
    phone: String(raw.phone || '').trim(),
    address1: String(raw.address1 || '').trim(),
    address2: String(raw.address2 || '').trim() || undefined,
    email: String(raw.email || '').trim() || undefined,
  }
  if (!recipient.name || !recipient.city || !recipient.postalCode || !recipient.phone || !recipient.address1) {
    throw new BadRequestException('一件代发缺少完整收件人姓名、城市、邮编、电话或地址')
  }
  return recipient
}

function parseRecipient(raw: string | null | undefined): OutboundRecipientPayload | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as OutboundRecipientPayload
  } catch {
    return null
  }
}

function idempotencyPayload(value: {
  customerCode: string
  warehouseCode?: string
  stockSource?: string
  items?: { sku: string; qty: number }[]
  preDeductTotal?: number
  recipient?: OutboundRecipientPayload | null
}) {
  const quantities=new Map<string,number>()
  for(const item of value.items||[]) {
    const sku=value.stockSource==='owned'?String(item.sku).trim():catalogBaseSkuFromInternal(String(item.sku).trim())
    quantities.set(sku,(quantities.get(sku)||0)+Math.floor(Number(item.qty)||0))
  }
  return JSON.stringify({
    customerCode: value.customerCode.trim(),
    warehouseCode: String(value.warehouseCode || 'WMS-JHB-01').trim(),
    stockSource: value.stockSource === 'owned' ? 'owned' : 'catalog',
    items: [...quantities].map(([sku,qty])=>({sku,qty})).sort((a,b)=>a.sku.localeCompare(b.sku)),
    preDeductTotal: Math.round((Number(value.preDeductTotal) || 0) * 100) / 100,
    recipient: value.recipient ? normalizeRecipient(value.recipient) : null,
  })
}

@Injectable()
export class OutboundService {
  private readonly logger = new Logger(OutboundService.name)

  constructor(
    private prisma: PrismaService,
    private billing: BillingService,
    private outboundBilling: OutboundBillingService,
    private inventoryMutation: InventoryMutationService,
    private files: FileStoreService,
    private opLog: OperationLogService,
    private permissions: PermissionsService = new PermissionsService(prisma),
  ) {}

  private runInTx<T>(
    tx: Prisma.TransactionClient | undefined,
    work: (client: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (tx) return work(tx)
    return this.prisma.$transaction(work, { timeout: 20000 })
  }

  private writeAttachment(fileName: string, contentBase64: string) {
    const buf = decodeAttachmentBase64(contentBase64)
    const storageName = fileName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    const { relativePath } = this.files.write(
      'outbound-attachments',
      `${Date.now()}_${randomUUID()}_${storageName}`,
      buf,
    )
    return {
      attachmentName: fileName,
      attachmentPath: relativePath,
      contentHash: createHash('sha256').update(buf).digest('hex'),
    }
  }

  private mapAttachments(rows: any[]) {
    return (rows || []).map((a) => ({
      id: Number(a.id),
      fileType: a.fileType,
      fileName: a.fileName,
      sku: a.sku || null,
      platformBarcode: a.platformBarcode || null,
      unitIndex: a.unitIndex ?? null,
      sourcePage: a.sourcePage ?? null,
      sourceRow: a.sourceRow ?? null,
      sourceColumn: a.sourceColumn ?? null,
      labelRole: a.labelRole || null,
      contentHash: a.contentHash || null,
      createdAt: this.fmtTime(a.createdAt),
      downloadable: Boolean(a.filePath && this.files.exists(a.filePath)),
    }))
  }

  private normalizeAttachmentInputs(
    attachments: OutboundAttachmentInput[] | undefined,
  ): NormalizedOutboundAttachment[] {
    try {
      return normalizeOmsOutboundAttachments(attachments)
    } catch (error) {
      if (error instanceof OutboundLabelValidationError) {
        throw new BadRequestException(error.message)
      }
      throw error
    }
  }

  private async persistAttachments(
    tx: any,
    outboundId: bigint,
    attachments: OutboundAttachmentInput[],
  ) {
    let first: { attachmentName: string; attachmentPath: string } | null = null
    for (const att of this.normalizeAttachmentInputs(attachments)) {
      const saved = this.writeAttachment(att.fileName, att.contentBase64)
      if (!first) first = saved
      await tx.outboundAttachment.create({
        data: {
          outboundId,
          fileType: att.fileType,
          fileName: saved.attachmentName,
          filePath: saved.attachmentPath,
          sku: att.sku,
          platformBarcode: att.platformBarcode,
          unitIndex: att.unitIndex,
          sourcePage: att.sourcePage,
          sourceRow: att.sourceRow,
          sourceColumn: att.sourceColumn,
          labelRole: att.labelRole,
          contentHash: att.contentHash || saved.contentHash,
        },
      })
    }
    return first
  }

  private fmtTime(d: Date | null | undefined) {
    if (!d) return ''
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  }

  private buildListWhere(q: OutboundListQuery, opts?: { skipStatus?: boolean }) {
    const where: any = {}
    if (q.warehouseCode && q.warehouseCode !== 'all') where.warehouseCode = q.warehouseCode
    if (q.customerId) where.customerId = BigInt(q.customerId)
    if (q.destType && q.destType !== 'all') where.destType = q.destType
    if (q.destWarehouse && q.destWarehouse !== 'all') {
      const fbaCodes = erpFbaCodesForOmsWarehouse(q.destWarehouse)
      if (fbaCodes?.length) where.fbaWarehouse = { in: fbaCodes }
    }
    if (q.logisticsProduct && q.logisticsProduct !== 'all') {
      where.logisticsProduct = q.logisticsProduct
    }
    const carrier = q.carrier?.trim()
    if (carrier) where.carrier = { contains: carrier }
    if (q.pickerId) where.pickerId = BigInt(q.pickerId)
    if (q.needsRelabel === 'true') where.needsRelabel = true
    if (q.needsRelabel === 'false') where.needsRelabel = false
    if (q.isProblem === 'true') where.isProblem = true
    if (q.isProblem === 'false') where.isProblem = false
    if (q.problemType && q.problemType !== 'all') where.problemType = q.problemType
    if (q.exceptionType && q.exceptionType !== 'all') where.exceptionType = q.exceptionType
    const batchNo = q.batchNo?.trim()
    if (batchNo) where.batchNo = { contains: batchNo }
    if (q.platform && q.platform !== 'all') where.platform = q.platform
    if (q.appointmentStatus && q.appointmentStatus !== 'all') {
      where.appointmentStatus = q.appointmentStatus
    }
    if (q.appointmentFrom || q.appointmentTo) {
      where.appointmentDate = {}
      const from = parseWorkDate(q.appointmentFrom)
      const to = parseWorkDate(q.appointmentTo)
      if (from) where.appointmentDate.gte = from
      if (to) where.appointmentDate.lte = to
    }
    if (q.createdFrom || q.createdTo) {
      where.createdAt = {}
      if (q.createdFrom) where.createdAt.gte = new Date(q.createdFrom)
      if (q.createdTo) {
        const end = new Date(q.createdTo)
        end.setHours(23, 59, 59, 999)
        where.createdAt.lte = end
      }
    }
    const sku = q.sku?.trim()
    if (sku) {
      where.items = { some: { sku: { contains: sku } } }
    }
    const kw = q.keyword?.trim()
    if (kw) {
      where.OR = [
        { outboundNo: { contains: kw } },
        { fbaNo: { contains: kw } },
        { trackingNo: { contains: kw } },
        { batchNo: { contains: kw } },
      ]
    }
    return q.status && !opts?.skipStatus ? { AND: [where, outboundWorkStatusFilter(q.status)] } : where
  }

  private async enrichOrders(rows: any[], db: Prisma.TransactionClient = this.prisma) {
    const customerIds = [...new Set(rows.map((r) => r.customerId).filter(Boolean))] as bigint[]
    const pickerIds = [...new Set(rows.map((r) => r.pickerId).filter(Boolean))] as bigint[]
    const reviewerIds = [...new Set(rows.map((r) => r.reviewerId).filter(Boolean))] as bigint[]
    const userIds = [...new Set([...pickerIds, ...reviewerIds])]
    const customers = customerIds.length
      ? await db.customer.findMany({ where: { id: { in: customerIds } } })
      : []
    const users = userIds.length
      ? await db.sysUser.findMany({ where: { id: { in: userIds } } })
      : []
    const custMap = new Map(
      customers.map((c) => [
        Number(c.id),
        { name: readableDisplayText(c.customerName, c.customerCode), code: c.customerCode },
      ]),
    )
    const userMap = new Map(
      users.map((u) => [
        Number(u.id),
        { name: u.realName || u.username, workstation: u.workstation || '' },
      ]),
    )
    const productIds = [...new Set(
      rows.flatMap((r) => (r.items || []).map((i: any) => i.productId).filter(Boolean)),
    )] as bigint[]
    const products = productIds.length
      ? await db.product.findMany({ where: { id: { in: productIds } } })
      : []
    const productMap = new Map(products.map((p) => [Number(p.id), p]))
    const platformBySku = await loadPlatformBarcodesByInternalSku(
      db,
      rows.flatMap((r) =>
        (r.items || []).flatMap((i: any) => {
          const product = productMap.get(Number(i.productId))
          return [i.sku, product?.sku, product?.customerSku]
        }),
      ).filter(Boolean),
    )
    return rows.map((r) => ({
      id: Number(r.id),
      outboundNo: r.outboundNo,
      customerId: r.customerId ? Number(r.customerId) : null,
      customerCode: r.customerId ? custMap.get(Number(r.customerId))?.code || '' : '',
      customerName: r.customerId ? custMap.get(Number(r.customerId))?.name || '—' : '—',
      destination: outboundDestinationLabel(r),
      warehouseCode: r.warehouseCode,
      destType: r.destType,
      fbaNo: r.fbaNo || '',
      sellerStoreName: r.sellerStoreName || '',
      takealotSellerId: r.takealotSellerId || '',
      takealotBookingRef: r.takealotBookingRef || '',
      recipient: parseRecipient(r.recipientJson),
      shipmentDueDate: formatWorkDate(r.shipmentDueDate),
      trackingNo: r.trackingNo || '',
      logisticsProduct: r.logisticsProduct || '',
      carrier: r.carrier || '',
      cargoType: r.cargoType || '',
      cargoTypeLabel: cargoTypeLabel(r.cargoType),
      fbaWarehouse: r.fbaWarehouse || '',
      pickerId: r.pickerId ? Number(r.pickerId) : null,
      pickerName: r.pickerId ? userMap.get(Number(r.pickerId))?.name || '—' : '',
      pickerWorkstation: r.pickerId ? userMap.get(Number(r.pickerId))?.workstation || '' : '',
      batchNo: r.batchNo || '',
      platform: r.platform || '',
      appointmentStatus: r.appointmentStatus || '',
      appointmentStatusLabel: APPOINTMENT_LABELS[r.appointmentStatus || ''] || r.appointmentStatus || '—',
      appointmentDate: formatWorkDate(r.appointmentDate),
      reviewerId: r.reviewerId ? Number(r.reviewerId) : null,
      reviewerName: r.reviewerId ? userMap.get(Number(r.reviewerId))?.name || '—' : '',
      reviewedAt: r.reviewedAt ? this.fmtTime(r.reviewedAt) : null,
      reviewSource: r.reviewSource || '',
      reviewSourceLabel: REVIEW_SOURCE_LABELS[r.reviewSource || ''] || '',
      pickSource: r.pickSource || '',
      pickSourceLabel: PICK_SOURCE_LABELS[r.pickSource || ''] || '',
      pickingStartedAt: r.pickingStartedAt ? this.fmtTime(r.pickingStartedAt) : null,
      pickedAt: r.pickedAt ? this.fmtTime(r.pickedAt) : null,
      isPalletized: !!r.isPalletized,
      palletInfo: r.palletInfo || '',
      isProblem: !!r.isProblem,
      problemType: r.problemType || '',
      problemTypeLabel: PICKING_PROBLEM_LABELS[r.problemType || ''] || r.problemType || '',
      exceptionType: r.exceptionType || '',
      exceptionTypeLabel: ORDER_EXCEPTION_LABELS[r.exceptionType || ''] || r.exceptionType || '',
      problemRemark: r.problemRemark || '',
      exceptionFromStatus: (r as { exceptionFromStatus?: string | null }).exceptionFromStatus || '',
      status: outboundWorkStatus(r),
      needsRelabel: r.needsRelabel,
      relabelConfirmedAt: r.relabelConfirmedAt ? this.fmtTime(r.relabelConfirmedAt) : null,
      relabelPrintCount: r.relabelPrintCount ?? 0,
      remark: r.remark || '',
      customerRemark: stripOmsSystemTags(r.remark) || '',
      remarkSummary: summarizeRemark(stripOmsSystemTags(r.remark)),
      omsPreDeduct: parseOmsOutboundPreDeduct(r.remark),
      omsMeasure: parseOmsOutboundMeasure(r.remark),
      omsActualFees: parseOmsOutboundActualFees(r.remark),
      attachmentName: r.attachmentName || '',
      attachmentDownloadable: Boolean(r.attachmentPath && this.files.exists(r.attachmentPath)),
      attachments: this.mapAttachments(r.attachments),
      shippedAt: r.shippedAt ? this.fmtTime(r.shippedAt) : null,
      deliveredAt: r.deliveredAt ? this.fmtTime(r.deliveredAt) : null,
      podCode: r.podCode || '',
      podScannedAt: r.podScannedAt ? this.fmtTime(r.podScannedAt) : null,
      createdAt: this.fmtTime(r.createdAt),
      items: (r.items || []).map((i: any) => {
        const product = productMap.get(Number(i.productId))
        const scan = productScanFields(i.sku, product, platformBySku)
        return {
          id: Number(i.id),
          productId: Number(i.productId),
          sku: i.sku,
          barcode: scan.barcode,
          platformBarcode: scan.platformBarcode,
          platformBarcodes: scan.platformBarcodes,
          productName: i.productName || '',
          qty: i.qty,
          needsRelabel: i.needsRelabel !== false,
          pickedQty: i.pickedQty ?? 0,
          locationCode: i.locationCode || '',
          oldBarcode: i.oldBarcode || '',
          newBarcode: i.newBarcode || '',
          relabelScannedAt: i.relabelScannedAt ? this.fmtTime(i.relabelScannedAt) : null,
        pickAllocations: (i.pickAllocations || []).map((a: any) => ({
          id: Number(a.id),
          locationCode: a.locationCode,
          qty: a.qty,
          status: a.status,
          inboundNo: a.inboundNo || '',
          batchNo: a.batchNo || '',
          costRmb: a.costRmb != null ? Number(a.costRmb) : null,
          seaFreightPerUnit: a.seaFreightPerUnit != null ? Number(a.seaFreightPerUnit) : null,
          unitCostRmb: a.unitCostRmb != null ? Number(a.unitCostRmb) : null,
        })),
      }
      }),
      totalQty: (r.items || []).reduce((s: number, i: any) => s + i.qty, 0),
      skuSummary: summarizeSkus(r.items || []),
    }))
  }

  async statusCounts(q: OutboundListQuery) {
    const base = this.buildListWhere(q, { skipStatus: true })
    const entries = await Promise.all([
      this.prisma.outboundOrder.count({ where: base }),
      ...OUTBOUND_STATUSES.map(async (status) => [
        status,
        await this.prisma.outboundOrder.count({ where: { AND: [base, outboundWorkStatusFilter(status)] } }),
      ] as const),
      this.prisma.outboundOrder.count({ where: { ...base, isProblem: true } }),
    ])
    const counts: Record<string, number> = { all: entries[0] as number }
    OUTBOUND_STATUSES.forEach((status, i) => {
      counts[status] = (entries[i + 1] as [string, number])[1]
    })
    counts.problem = entries[entries.length - 1] as number
    return counts
  }

  async list(q: OutboundListQuery) {
    const { page, pageSize } = getPagination(q, 50)
    const where = this.buildListWhere(q)
    const [rows, total] = await Promise.all([
      this.prisma.outboundOrder.findMany({
        where,
        include: {
          items: true,
          attachments: {
            where: { OR: [
              { fileType: { not: 'skuLabel' } },
              { labelRole: 'sourceDocument' },
              { labelRole: null, sku: null, unitIndex: null },
            ] },
            orderBy: { id: 'asc' },
          },
        },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { id: 'desc' },
      }),
      this.prisma.outboundOrder.count({ where }),
    ])
    return { items: await this.enrichOrders(rows), total, page, pageSize }
  }

  async exportList(q: OutboundListQuery) {
    const where = this.buildListWhere(q)
    const items = await this.prisma.$transaction(async tx => {
      const result: any[] = []
      let lastId: bigint | undefined
      // The order, its lines and display names share one read snapshot. Keyset
      // paging has no history cap and cannot silently return a partial file.
      for (;;) {
        const rows = await tx.outboundOrder.findMany({
          where: lastId == null ? where : { AND: [where, { id: { lt: lastId } }] },
          include: { items: true, attachments: { orderBy: { id: 'asc' } } },
          orderBy: { id: 'desc' },
          take: 500,
        })
        result.push(...await this.enrichOrders(rows, tx))
        if (rows.length < 500) break
        lastId = rows[rows.length - 1].id
      }
      return result
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60000 })
    const destLabel: Record<string, string> = { cpt: 'CPT自提', fba: 'FBA转运', local: '本地配送' }
    const headers = [
      '出库单号', '客户', '仓库', '目的地', '箱货类型', '目的仓', 'PO单号', '批次号', '平台', '预约状态', '预约送仓时间', 'SKU摘要', '件数', '状态',
      '物流产品', '承运商', '拣货员', '拣货来源', '复核人', '复核来源', '复核时间', '打托', '打托信息', '跟踪号', '换标', '问题件',
      'POD', '备注', '创建时间', '发运时间', '送达时间',
    ]
    const dataRows = items.map((r) => [
      r.outboundNo,
      r.customerName,
      r.warehouseCode,
      destLabel[r.destType] || r.destType,
      r.cargoTypeLabel || r.cargoType,
      r.fbaWarehouse,
      r.fbaNo,
      r.batchNo,
      r.platform,
      r.appointmentStatusLabel,
      r.appointmentDate || '',
      r.skuSummary,
      r.totalQty,
      OUTBOUND_STATUS_LABELS[r.status] || r.status,
      r.logisticsProduct,
      r.carrier,
      r.pickerName ? formatPickerStationLabel(r.pickerName, r.pickerWorkstation) : '',
      r.pickSourceLabel || '',
      r.reviewerName,
      r.reviewSourceLabel || '',
      r.reviewedAt || '',
      r.isPalletized ? '是' : '否',
      r.palletInfo,
      r.trackingNo,
      r.needsRelabel ? '是' : '否',
      r.isProblem ? '是' : '否',
      r.podCode || '',
      r.customerRemark || r.remark,
      r.createdAt,
      r.shippedAt || '',
      r.deliveredAt || '',
    ])
    return toCsv(headers, dataRows)
  }

  async detail(id: number, db: Prisma.TransactionClient = this.prisma) {
    const row = await db.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: {
        items: { include: { pickAllocations: { where: { status: { not: 'cancelled' } }, orderBy: { id: 'asc' } } } },
        attachments: { orderBy: { id: 'asc' } },
      },
    })
    if (!row) throw new NotFoundException('出库单不存在')
    const [item] = await this.enrichOrders([row], db)
    const pickStatus = row.status === 'exception' ? row.exceptionFromStatus : row.status
    const showSuggestions = pickStatus === 'pending_pick' || pickStatus === 'picking'
    const items = await Promise.all(item.items.map(async (line) => {
      if (!showSuggestions || line.pickAllocations.length || line.pickedQty > 0) {
        return { ...line, suggestedLocations: [], locationUncovered: 0 }
      }
      const plan = await this.suggestPickLocations(row.warehouseCode, line.sku, line.qty, db)
      return { ...line, suggestedLocations: plan.suggestions, locationUncovered: plan.uncovered }
    }))
    return { ...item, items }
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
      for (const line of lines) {
        const qty = Number(line.qty)
        if (qty <= 0) throw new BadRequestException(`${line.sku} 数量须大于 0`)
        const productId = BigInt(line.productId)
        const inv = await client.inventory.findUnique({
          where: { productId_warehouseCode: { productId, warehouseCode } },
        })
        if (!inv || inv.availableQty < qty) {
          throw new BadRequestException(`${line.sku} 可用库存不足（可用 ${inv?.availableQty ?? 0}，需要 ${qty}）`)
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

      for (const item of fullOrder.items) {
        const inv = await client.inventory.findUnique({
          where: {
            productId_warehouseCode: { productId: item.productId, warehouseCode },
          },
        })!
        await client.inventory.update({
          where: { id: inv!.id },
          data: {
            availableQty: inv!.availableQty - item.qty,
            lockedQty: inv!.lockedQty + item.qty,
          },
        })
      }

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

  async uploadAttachment(
    id: number,
    data: OutboundAttachmentInput,
  ) {
    const attachment = this.normalizeAttachmentInputs([data])[0]
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在')
    if (order.status === 'cancelled') throw new BadRequestException('已取消不可上传附件')
    const fileType = attachment.fileType
    if (fileType !== 'pod' && isPostShipStatus(order.status)) {
      throw new BadRequestException('当前状态不可上传该类型附件')
    }
    await this.prisma.$transaction(async (tx) => {
      const saved = await this.persistAttachments(tx, BigInt(id), [attachment])
      if (saved && !order.attachmentPath && fileType !== 'pod') {
        await tx.outboundOrder.update({
          where: { id: BigInt(id) },
          data: { attachmentName: saved.attachmentName, attachmentPath: saved.attachmentPath },
        })
      }
    })
    if (fileType === 'pod' && order.outboundNo) {
      await this.pushOutboundStatusToOms(order.outboundNo)
    }
    return this.detail(id)
  }

  async downloadPodAttachment(id: number) {
    const att = await this.prisma.outboundAttachment.findFirst({
      where: { outboundId: BigInt(id), fileType: 'pod' },
      orderBy: { id: 'desc' },
    })
    if (!att) throw new NotFoundException('该出库单暂无 POD 签收单')
    if (!att.filePath || !this.files.exists(att.filePath)) {
      throw new NotFoundException('POD 签收单文件不存在，可能未同步到本机或已被清理')
    }
    return { fileName: att.fileName, content: this.files.read(att.filePath) }
  }

  async downloadAttachment(id: number, attachmentId?: number) {
    if (attachmentId != null && Number.isFinite(attachmentId) && attachmentId > 0) {
      const att = await this.prisma.outboundAttachment.findFirst({
        where: { id: BigInt(attachmentId), outboundId: BigInt(id) },
      })
      if (!att) throw new NotFoundException('附件不存在')
      if (!att.filePath || !this.files.exists(att.filePath)) {
        throw new NotFoundException('附件文件不存在，可能未同步到本机或已被清理')
      }
      return { fileName: att.fileName, content: this.files.read(att.filePath) }
    }
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order?.attachmentPath) {
      const first = await this.prisma.outboundAttachment.findFirst({
        where: { outboundId: BigInt(id) },
        orderBy: { id: 'asc' },
      })
      if (!first) throw new NotFoundException('该出库单无附件')
      if (!first.filePath || !this.files.exists(first.filePath)) {
        throw new NotFoundException('附件文件不存在，可能未同步到本机或已被清理')
      }
      return { fileName: first.fileName, content: this.files.read(first.filePath) }
    }
    if (!this.files.exists(order.attachmentPath)) {
      throw new NotFoundException('附件文件不存在，可能未同步到本机或已被清理')
    }
    return {
      fileName: order.attachmentName || 'attachment',
      content: this.files.read(order.attachmentPath),
    }
  }

  private async getLabelOrder(id: number, sku?: string) {
    const order = await this.prisma.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: { items: { orderBy: { id: 'asc' } } },
    })
    if (!order) throw new NotFoundException('出库单不存在')
    const normalizedSku = String(sku || '').trim()
    if (sku != null && !normalizedSku) throw new BadRequestException('缺少 SKU')
    if (normalizedSku && !order.items.some((item) => item.sku === normalizedSku)) {
      throw new BadRequestException(`SKU ${normalizedSku} 不属于出库单 ${order.outboundNo}`)
    }
    return { order, sku: normalizedSku }
  }

  private async mergeStoredLabels(attachments: { filePath: string }[]) {
    try {
      return await mergePdfBuffers(attachments.map((attachment) => this.files.read(attachment.filePath)))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('pdf-lib dependency')) {
        throw new ServiceUnavailableException('标签合并组件暂不可用，请联系管理员')
      }
      this.logger.warn(`出库标签合并失败: ${message}`)
      throw new BadRequestException('标签 PDF 合并失败，请重新生成标签后再试')
    }
  }

  async downloadUnitLabel(id: number, sku: string, unitIndex: number) {
    const context = await this.getLabelOrder(id, sku)
    if (!Number.isInteger(unitIndex) || unitIndex < 1) {
      throw new BadRequestException('单件标签序号必须是大于等于 1 的整数')
    }
    const attachment = await this.prisma.outboundAttachment.findFirst({
      where: {
        outboundId: context.order.id,
        fileType: 'skuLabel',
        sku: context.sku,
        unitIndex,
      },
      orderBy: { id: 'asc' },
    })
    if (!attachment || attachment.labelRole === 'sourceDocument') {
      throw new NotFoundException(
        `出库单 ${context.order.outboundNo} 的 SKU ${context.sku} 不存在第 ${unitIndex} 张标签`,
      )
    }
    return {
      fileName: safePdfFilename(context.order.outboundNo, context.sku, `unit-${unitIndex}`),
      content: this.files.read(attachment.filePath),
    }
  }

  async downloadSkuLabels(id: number, sku: string) {
    const context = await this.getLabelOrder(id, sku)
    const storedAttachments = await this.prisma.outboundAttachment.findMany({
      where: {
        outboundId: context.order.id,
        fileType: 'skuLabel',
        sku: context.sku,
      },
    })
    const attachments = storedAttachments.filter(
      (attachment) =>
        attachment.labelRole !== 'sourceDocument'
        && attachment.unitIndex != null,
    )
    if (!attachments.length) {
      throw new NotFoundException(`出库单 ${context.order.outboundNo} 的 SKU ${context.sku} 暂无标签`)
    }
    const ordered = sortStoredLabels(attachments)
    return {
      fileName: safePdfFilename(context.order.outboundNo, context.sku, 'labels'),
      content: await this.mergeStoredLabels(ordered),
    }
  }

  async downloadOutboundLabels(id: number) {
    const context = await this.getLabelOrder(id)
    const storedAttachments = await this.prisma.outboundAttachment.findMany({
      where: {
        outboundId: context.order.id,
        fileType: 'skuLabel',
      },
    })
    const attachments = storedAttachments.filter(
      (attachment) =>
        attachment.labelRole !== 'sourceDocument'
        && attachment.sku != null
        && attachment.unitIndex != null,
    )
    if (!attachments.length) {
      throw new NotFoundException(`出库单 ${context.order.outboundNo} 暂无 SKU 标签`)
    }
    const lineSkus = context.order.items.map((item) => item.sku)
    const lineSkuSet = new Set(lineSkus)
    const invalid = attachments.find((attachment) => !attachment.sku || !lineSkuSet.has(attachment.sku))
    if (invalid) {
      throw new BadRequestException(`标签附件 ${invalid.id} 的 SKU 不属于当前出库单`)
    }
    const ordered = sortStoredLabels(attachments, lineSkus)
    return {
      fileName: safePdfFilename(context.order.outboundNo, 'labels'),
      content: await this.mergeStoredLabels(ordered),
    }
  }

  async pickers() {
    const rows = await this.prisma.sysUser.findMany({ where: { status: 1 },
      select: { id: true, username: true, realName: true, workstation: true, roleCode: true }, orderBy: { id: 'asc' } })
    const eligible: { id: number; name: string; workstation: string }[] = []
    // Reuse the same effective permission resolution as the API guard (custom > role > defaults).
    for (const row of rows) {
      if (isWarehouseStaffRole(row.roleCode) && await this.permissions.userHasPerm(Number(row.id), row.roleCode, 'outbound.pick')) {
        eligible.push({ id: Number(row.id), name: row.realName || row.username, workstation: row.workstation || '' })
      }
    }
    return { items: eligible, total: eligible.length }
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

  private suggestPickLocations(warehouseCode: string, sku: string, needQty: number, db: Prisma.TransactionClient = this.prisma) {
    return db.inventoryLocation.findMany({
      where: { warehouseCode, sku, qty: { gt: 0 } },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
    }).then((locs) => {
      const suggestions: { locationCode: string; pickQty: number; available: number }[] = []
      const byLocation = new Map<string, number>()
      for (const loc of locs) {
        byLocation.set(loc.locationCode, (byLocation.get(loc.locationCode) || 0) + loc.qty)
      }
      let remaining = needQty
      for (const [locationCode, available] of byLocation) {
        if (remaining <= 0) break
        const pickQty = Math.min(remaining, available)
        suggestions.push({ locationCode, pickQty, available })
        remaining -= pickQty
      }
      const primary = suggestions[0]?.locationCode || ''
      return { suggestions, primary, uncovered: Math.max(0, remaining) }
    })
  }

  async buildPickListHtml(id: number) {
    const order = await this.detail(id)
    const html = renderPickListHtml([order])

    return {
      fileName: `拣货清单_${order.outboundNo}.html`,
      content: Buffer.from(html, 'utf-8'),
      mimeType: 'text/html;charset=utf-8',
    }
  }

  async getPickSuggestions(id: number) {
    const order = await this.prisma.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: { items: true },
    })
    if (!order) throw new NotFoundException('出库单不存在')
    const blocked = outboundPickBlockedReason(order)
    if (blocked) throw new BadRequestException(blocked)

    const productIds = [...new Set(order.items.map((item) => item.productId))]
    const products = productIds.length
      ? await this.prisma.product.findMany({ where: { id: { in: productIds } } })
      : []
    const productMap = new Map(products.map((p) => [Number(p.id), p]))
    const platformBySku = await loadPlatformBarcodesByInternalSku(
      this.prisma,
      order.items.flatMap((item) => {
        const product = productMap.get(Number(item.productId))
        return [item.sku, product?.sku, product?.customerSku]
      }).filter(Boolean) as string[],
    )
    const items = await Promise.all(
      order.items.map(async (item) => {
        const pickQty = item.pickedQty && item.pickedQty > 0 ? item.pickedQty : item.qty
        const plan = await this.suggestPickLocations(order.warehouseCode, item.sku, pickQty)
        const product = productMap.get(Number(item.productId))
        const scan = productScanFields(item.sku, product, platformBySku)
        return {
          id: Number(item.id),
          sku: item.sku,
          barcode: scan.barcode,
          platformBarcode: scan.platformBarcode,
          platformBarcodes: scan.platformBarcodes,
          productName: item.productName || '',
          qty: item.qty,
          pickedQty: pickQty,
          locationCode: item.locationCode || plan.primary,
          suggestions: plan.suggestions,
          uncovered: plan.uncovered,
        }
      }),
    )
    return {
      outboundNo: order.outboundNo,
      warehouseCode: order.warehouseCode,
      items,
    }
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
        if (!current || current.status !== 'picking' || current.pickerId !== order.pickerId) throw new ConflictException('拣货状态或分配人员已变化，请核对原操作，勿重复扣减库位库存')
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
        where: { id: BigInt(id), status: 'picking' },
        data: {
          status: order.needsRelabel && !order.relabelConfirmedAt ? 'pending_relabel' : 'picked',
          pickedAt: new Date(),
          pickSource,
          pickerId: order.pickerId,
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

  async pack(
    id: number,
    payload?: {
      isPalletized?: boolean
      palletInfo?: string
      reviewSource?: ReviewSource
      skipPack?: boolean
      cartons?: OutboundCartonInput[]
      clientRequestId?: string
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
      if (outboundWorkStatus(order) === 'pending_relabel') throw new BadRequestException('请先完成换标，再提交复核')
      if (!REVIEW_STATUSES.includes(order.status)) {
        throw new BadRequestException('当前状态不可复核（需先完成拣货）')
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
        const computed = computeOutboundCartonMeasures(cartonsInput)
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
        const actualFees: OmsOutboundActualFees = {
          lines: lines.map(l => ({
            type: l.type,
            label: l.label,
            amount: l.amount,
            detail: l.detail,
            chargeType: l.chargeType,
          })),
          actualTotal: total,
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
          reviewedAt: new Date(),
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
      (payload?.cartons || []).map((c: any) => [Number(c.lengthCm), Number(c.widthCm), Number(c.heightCm), Number(c.grossWeightKg)])])).digest('hex')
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
    const order = await this.prisma.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: { items: true, pickAllocations: true },
    })
    if (!order) throw new NotFoundException('出库单不存在')
    if (restriction && order.customerId !== restriction.customerId) throw new NotFoundException('出库单不存在')
    if (restriction?.pendingOnly && order.status !== 'pending_pick') {
      throw new BadRequestException('仅待拣货的出库单可以撤回，仓库开始拣货后不能撤回')
    }
    if (isPostShipStatus(order.status)) throw new BadRequestException('已发运不可取消')
    if (order.status === 'cancelled') throw new BadRequestException('出库单已取消')
    const stockSource = parseStockSourceFromRemark(order.remark)
    const preDeduct = parseOmsOutboundPreDeduct(order.remark)
    const preDeductTotal = Math.max(0, Number(preDeduct?.preDeductTotal) || 0)

    await this.prisma.$transaction(async (tx) => {
      if (order.customerId) await tx.$queryRaw`SELECT id FROM customer WHERE id = ${order.customerId} FOR UPDATE`
      if (
        ['pending_pick', 'picking', 'picked', 'reviewing', 'pending_relabel', 'packed', 'exception'].includes(
          order.status,
        )
      ) {
        for (const item of order.items) {
          const inv = await tx.inventory.findUnique({
            where: {
              productId_warehouseCode: { productId: item.productId, warehouseCode: order.warehouseCode },
            },
          })
          if (inv) {
            await tx.inventory.update({
              where: { id: inv.id },
              data: {
                availableQty: inv.availableQty + item.qty,
                lockedQty: Math.max(0, inv.lockedQty - item.qty),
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
    await this.pushOutboundStatusToOms(order.outboundNo)
    if (preDeductTotal > 0) {
      await this.pushOutboundRefundToOms(order.outboundNo, preDeductTotal)
    }
    return this.detail(id)
  }

  // ───────────── OMS P1：客户预约出库 / 物流回写 ─────────────

  /** 把已有出库状态再推给 OMS（只发 outbound.status，不重放库存/退款）。 */
  async replayOmsStatuses(): Promise<{ outboundNo: string; omsStatus: string; ok: boolean }[]> {
    const rows = await this.prisma.outboundOrder.findMany({
      where: { customerId: { not: null } },
      select: { outboundNo: true },
      orderBy: { id: 'asc' },
    })
    const out: { outboundNo: string; omsStatus: string; ok: boolean }[] = []
    for (const row of rows) {
      const mapped = await this.getByOutboundNoForOms(row.outboundNo)
      if (!mapped.customerCode) continue
      const ok = await notifyOms(
        'outbound.status',
        mapped.customerCode,
        mapped as unknown as Record<string, unknown>,
      )
      out.push({ outboundNo: mapped.outboundNo, omsStatus: String(mapped.omsStatus), ok })
    }
    return out
  }

  private mapOutboundForOms(order: {
    id: bigint | number
    outboundNo: string
    customerId: bigint | null
    warehouseCode: string
    status: string
    trackingNo: string | null
    carrier: string | null
    logisticsProduct: string | null
    platform: string | null
    remark: string | null
    fbaNo: string | null
    fbaWarehouse: string | null
    sellerStoreName: string | null
    takealotSellerId: string | null
    takealotBookingRef: string | null
    recipientJson: string | null
    shipmentDueDate: Date | null
    appointmentDate: Date | null
    shippedAt: Date | null
    deliveredAt: Date | null
    podCode: string | null
    createdAt: Date
    updatedAt: Date
    items?: { sku: string; productName: string | null; qty: number; productId: bigint; needsRelabel?: boolean }[]
    attachments?: any[]
    customerName?: string | null
    customerCode?: string | null
    exceptionType?: string | null
    problemRemark?: string | null
  }) {
    const meta = parseOmsOutboundMeta(order.remark)
    const preDeduct = parseOmsOutboundPreDeduct(order.remark)
    const measure = parseOmsOutboundMeasure(order.remark)
    const actualFees = parseOmsOutboundActualFees(order.remark)
    const stockSource = parseStockSourceFromRemark(order.remark)
    const destination =
      meta.destination ||
      outboundDestinationLabel({
        fbaWarehouse: order.fbaWarehouse,
        platform: order.platform,
        destType: (order as { destType?: string }).destType,
      })
    return {
      id: Number(order.id),
      outboundNo: order.outboundNo,
      customerId: order.customerId ? Number(order.customerId) : null,
      customerCode: order.customerCode ?? null,
      customerName: readableDisplayText(order.customerName, order.customerCode ?? '') || null,
      warehouseCode: order.warehouseCode,
      status: order.status,
      omsStatus: toOmsOutboundStatus(order.status),
      exceptionCode: order.status === 'exception' ? order.exceptionType || null : null,
      exceptionReason: order.status === 'exception' ? order.problemRemark || null : null,
      trackingNo: order.trackingNo,
      carrier: order.carrier,
      logisticsProduct: order.logisticsProduct,
      shippingMethod: meta.shippingMethod || order.logisticsProduct,
      platform: order.platform,
      fbaNo: order.fbaNo,
      fbaWarehouse: order.fbaWarehouse,
      destination,
      source: meta.source || null,
      orderNo: meta.orderNo || null,
      destRegion: preDeduct?.destRegion || meta.destRegion || null,
      preDeduct: preDeduct || null,
      measure: measure || null,
      actualFees: actualFees || null,
      stockSource: stockSource || 'catalog',
      sellerStoreName: order.sellerStoreName,
      takealotSellerId: order.takealotSellerId,
      takealotBookingRef: order.takealotBookingRef,
      parcelCount: meta.parcelCount ? Number(meta.parcelCount) : null,
      recipient: parseRecipient(order.recipientJson),
      shipmentDueDate: formatWorkDate(order.shipmentDueDate),
      remark: stripOmsSystemTags(order.remark),
      appointmentDate: formatWorkDate(order.appointmentDate),
      shippedAt: order.shippedAt,
      deliveredAt: order.deliveredAt,
      podCode: order.podCode,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      attachments: this.mapAttachments(order.attachments || []),
      items: (order.items || []).map((i) => ({
        sku: i.sku,
        productName: i.productName,
        qty: i.qty,
        productId: Number(i.productId),
        needsRelabel: i.needsRelabel !== false,
      })),
    }
  }

  /** OMS：预约出库（锁仓存；货盘来源额外扣减客户持有量） */
  async createFromOms(data: CreateOmsOutboundDto) {
    const lines = Array.isArray(data.items) ? data.items : []
    if (!lines.length) throw new BadRequestException('请添加出库明细')
    const normalizedAttachments = this.normalizeAttachmentInputs(data.attachments)

    const customerCode = String(data.customerCode || '').trim()
    if (!customerCode) throw new BadRequestException('缺少客户编码')
    const customer = await this.prisma.customer.findUnique({ where: { customerCode } })
    if (!customer) throw new NotFoundException(`客户代码 ${customerCode} 不存在`)
    if (customer.status !== 1) throw new BadRequestException('客户已停用')

    const outboundNo = String(data.outboundNo || '').trim() || await this.allocateOutboundNo(customerCode)
    if (outboundNo.length > 30) {
      throw new BadRequestException(`出库单号最长 30 字符，当前 ${outboundNo.length} 字符`)
    }
    const existing = await this.prisma.outboundOrder.findUnique({
      where: { outboundNo },
      include: { items: true, attachments: { orderBy: { id: 'asc' } } },
    })
    if (existing) {
      const incomingPayload = idempotencyPayload({
        customerCode,
        warehouseCode: data.warehouseCode,
        stockSource: data.stockSource,
        items: data.items,
        preDeductTotal: data.preDeduct?.preDeductTotal,
        recipient: data.recipient ? normalizeRecipient(data.recipient) : null,
      })
      const existingPayload = idempotencyPayload({
        customerCode,
        warehouseCode: existing.warehouseCode,
        stockSource: parseStockSourceFromRemark(existing.remark) ?? undefined,
        items: existing.items,
        preDeductTotal: parseOmsOutboundPreDeduct(existing.remark)?.preDeductTotal,
        recipient: parseRecipient(existing.recipientJson),
      })
      if (incomingPayload !== existingPayload) {
        throw new ConflictException(`出库单号 ${outboundNo} 已存在，但请求载荷不一致`)
      }
      return {
        ...this.mapOutboundForOms({
          ...existing,
          customerCode,
          customerName: readableDisplayText(customer.customerName, customerCode),
        }),
        idempotent: true,
      }
    }

    const warehouseCode = String(data.warehouseCode || 'WMS-JHB-01').trim()
    const stockSource = data.stockSource === 'owned' ? 'owned' : 'catalog'
    const destType =
      data.destType ||
      (data.platform === 'Takealot' ? 'fba' : data.fbaWarehouse ? 'fba' : 'local')
    const shippingMethod = data.shippingMethod?.trim() || undefined
    const preDeduct = data.preDeduct && Array.isArray(data.preDeduct.lines) && data.preDeduct.lines.length
      ? {
          destRegion: data.preDeduct.destRegion?.trim() || undefined,
          priceTemplateId: data.preDeduct.priceTemplateId?.trim() || undefined,
          priceTemplateName: data.preDeduct.priceTemplateName?.trim() || undefined,
          preDeductTotal: Number(data.preDeduct.preDeductTotal) || 0,
          totalVolumeM3: data.preDeduct.totalVolumeM3,
          totalWeightKg: data.preDeduct.totalWeightKg,
          lines: data.preDeduct.lines.map(l => ({
            type: String(l.type || ''),
            label: String(l.label || ''),
            amount: Number(l.amount) || 0,
            detail: l.detail ? String(l.detail) : undefined,
          })),
          deductedAt: data.preDeduct.deductedAt?.trim() || undefined,
          templateSnapshot: data.preDeduct.templateSnapshot,
        }
      : null
    const preDeductTotal = Math.max(0, Number(preDeduct?.preDeductTotal) || 0)
    if (preDeductTotal > Number(customer.balance)) {
      throw new BadRequestException(
        `客户余额不足：需预扣 ¥${preDeductTotal.toFixed(2)}，当前余额 ¥${Number(customer.balance).toFixed(2)}`,
      )
    }
    const remark = buildOutboundRemark({
      customerCode,
      stockSource,
      userRemark: data.remark,
      meta: {
        destination: data.destination?.trim(),
        shippingMethod,
        source: data.source?.trim(),
        orderNo: data.orderNo?.trim(),
        destRegion: preDeduct?.destRegion,
        parcelCount: data.parcelCount ? String(data.parcelCount) : undefined,
      },
      preDeduct,
    })
    const resolved: { productId: bigint; sku: string; holdingSku: string; qty: number; productName: string; needsRelabel: boolean }[] = []
    for (const line of lines) {
      const sku = String(line.sku || '').trim()
      const qty = line.qty
      if (!sku || !Number.isSafeInteger(qty) || qty <= 0 || qty > 2147483647) throw new BadRequestException('请核对商品编码，出库数量须为有效正整数')
      const product = await this.prisma.product.findUnique({ where: { sku } })
        ?? (stockSource === 'catalog' ? await this.prisma.product.findFirst({ where: { AND: [ERP_MASTER_PRODUCT_WHERE, {sku:{in:catalogSkuLookupKeys(sku)}}] } }) : null)
      if (!product) throw new NotFoundException(`SKU ${sku} 不存在，请先完成入库建档`)
      let holdingSku=sku
      if(stockSource==='catalog') {
        const holdings=await this.prisma.customerSkuInventory.findMany({where:{customerId:customer.id,sku:{in:catalogSkuLookupKeys(sku)},quantity:{gt:0}}})
        if(holdings.length>1)throw new BadRequestException('商品有多份持有编码，请先核对后预约出库')
        if(!holdings.length)throw new BadRequestException(`客户持有库存不足：${sku} 当前没有可预约持有，请先核对货盘申购`)
        holdingSku=holdings[0].sku
      }
      const grouped=resolved.find(item=>item.productId===product.id)
      if(grouped){grouped.qty+=qty;if(!Number.isSafeInteger(grouped.qty)||grouped.qty>2147483647)throw new BadRequestException('合并后的商品数量超出支持范围');grouped.needsRelabel ||= line.needsRelabel!==false;continue}
      resolved.push({
        productId: product.id,
        sku: product.sku,
        holdingSku,
        qty,
        productName: line.productName || product.productName,
        needsRelabel: line.needsRelabel !== false,
      })
    }

    if (stockSource === 'catalog') {
      for (const line of resolved) {
        const holding = await this.prisma.customerSkuInventory.findUnique({
          where: { customerId_sku: { customerId: customer.id, sku: line.holdingSku } },
        })
        if (!holding || holding.quantity < line.qty) {
          throw new BadRequestException(
            `客户持有库存不足：${line.sku} 持有 ${holding?.quantity ?? 0}，需要 ${line.qty}（请先货盘申购）`,
          )
        }
      }
    }

    const matchedAttachments = filterMatchedSkuLabelAttachments(resolved, normalizedAttachments)

    const { created, fresh } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM customer WHERE id = ${customer.id} FOR UPDATE`
      const created = await this.create(
        {
          outboundNo,
          warehouseCode,
          customerId: Number(customer.id),
          destType,
          platform: data.platform,
          fbaNo: data.fbaNo?.trim() || data.poNumber?.trim() || undefined,
          fbaWarehouse: data.fbaWarehouse,
          sellerStoreName: data.sellerStoreName?.trim() || undefined,
          takealotSellerId: data.takealotSellerId?.trim() || undefined,
          takealotBookingRef: data.takealotBookingRef?.trim() || undefined,
          shipmentDueDate: data.shipmentDueDate,
          appointmentDate: data.appointmentDate,
          logisticsProduct: shippingMethod,
          remark,
          recipient: data.recipient,
          needsRelabel: resolved.some((l) => l.needsRelabel !== false),
          items: resolved.map((l) => ({
            productId: Number(l.productId),
            sku: l.sku,
            productName: l.productName,
            qty: l.qty,
            needsRelabel: l.needsRelabel !== false,
          })),
          attachments: matchedAttachments,
        },
        undefined,
        tx,
      )

      if (stockSource === 'catalog') {
        for (const line of resolved) {
          const holding = await tx.customerSkuInventory.findUnique({
            where: { customerId_sku: { customerId: customer.id, sku: line.holdingSku } },
          })
          if (!holding || holding.quantity < line.qty) {
            throw new BadRequestException(
              `客户持有库存不足：${line.sku} 持有 ${holding?.quantity ?? 0}，需要 ${line.qty}`,
            )
          }
          const consumed = await tx.customerSkuInventory.updateMany({
            where: { id: holding.id, quantity: { gte: line.qty } },
            data: { quantity: { decrement: line.qty } },
          })
          if (consumed.count !== 1) throw new BadRequestException('客户持有库存已变化，本次预约已回滚，请刷新后重试')
        }
      }
      if (preDeductTotal > 0) {
        const debited = await tx.customer.updateMany({
          where: {
            id: customer.id,
            status: 1,
            balance: { gte: preDeductTotal },
          },
          data: { balance: { decrement: preDeductTotal } },
        })
        if (debited.count !== 1) {
          throw new BadRequestException(
            `客户余额不足：需预扣 ¥${preDeductTotal.toFixed(2)}，当前余额 ¥${Number(customer.balance).toFixed(2)}`,
          )
        }
      }
      if (preDeduct?.lines?.length) {
        await this.billing.recordOutboundCharges({
          customerId: Number(customer.id),
          outboundNo,
          warehouseCode,
          source: 'erp',
          lines: preDeduct.lines,
        }, tx)
      }

      const fresh = await tx.outboundOrder.findUnique({
        where: { outboundNo },
        include: { items: true, attachments: { orderBy: { id: 'asc' } } },
      })
      return { created, fresh }
    }, { timeout: 20000 })

    return {
      ...this.mapOutboundForOms({
        ...fresh!,
        customerCode,
        customerName: readableDisplayText(customer.customerName, customerCode),
      }),
      idempotent: false,
      erpId: created?.id ?? Number(fresh!.id),
    }
  }

  async listByOmsCustomer(customerCode: string) {
    const code = customerCode.trim()
    if (!code) throw new BadRequestException('缺少客户编码')
    const customer = await this.prisma.customer.findUnique({ where: { customerCode: code } })
    if (!customer) throw new NotFoundException(`客户代码 ${code} 不存在`)
    const rows = await this.prisma.outboundOrder.findMany({
      where: { customerId: customer.id },
      include: { items: true, attachments: { orderBy: { id: 'asc' } } },
      orderBy: { id: 'desc' },
      take: 200,
    })
    return {
      items: rows.map((r) =>
        this.mapOutboundForOms({
          ...r,
          customerCode: code,
          customerName: readableDisplayText(customer.customerName, code),
        }),
      ),
      total: rows.length,
    }
  }

  /** OMS：按 SKU 查客户出库单（含明细数量与状态） */
  async listSkuOutboundsForOms(customerCode: string, sku: string) {
    const limit = 100
    const code = customerCode.trim()
    const skuCode = sku.trim()
    if (!code) throw new BadRequestException('缺少客户编码')
    if (!skuCode) throw new BadRequestException('缺少 SKU')
    const customer = await this.prisma.customer.findUnique({ where: { customerCode: code } })
    if (!customer) throw new NotFoundException(`客户代码 ${code} 不存在`)

    const rows = await this.prisma.outboundOrder.findMany({
      where: {
        customerId: customer.id,
        items: { some: { sku: skuCode } },
      },
      include: { items: true, attachments: { orderBy: { id: 'asc' } } },
      orderBy: { id: 'desc' },
      take: limit + 1,
    })

    return {
      items: rows.slice(0, limit).map((o) => {
        const qty = o.items.reduce(
          (sum, item) => item.sku === skuCode ? sum + (item.pickedQty || item.qty) : sum,
          0,
        )
        const omsStatus = toOmsOutboundStatus(o.status)
        return {
          outboundNo: o.outboundNo,
          outboundId: Number(o.id),
          sku: skuCode,
          qty,
          status: o.status,
          omsStatus,
          statusLabel: OUTBOUND_STATUS_LABELS[o.status] || omsStatus,
          refNo: o.fbaNo || null,
          fbaNo: o.fbaNo,
          fbaWarehouse: o.fbaWarehouse,
          warehouseCode: o.warehouseCode,
          destination: o.fbaWarehouse || o.destType?.toUpperCase() || '',
          platform: o.platform,
          trackingNo: o.trackingNo,
          appointmentDate: formatWorkDate(o.appointmentDate),
          attachments: this.mapAttachments(
            o.attachments.filter((attachment) => attachment.sku === skuCode),
          ),
          createdAt: o.createdAt,
          shippedAt: o.shippedAt,
          deliveredAt: o.deliveredAt,
        }
      }),
      total: Math.min(rows.length, limit),
      ...(rows.length > limit ? { hasMore: true } : {}),
    }
  }

  async getByOutboundNoForOms(outboundNo: string) {
    const no = outboundNo.trim()
    const row = await this.prisma.outboundOrder.findUnique({
      where: { outboundNo: no },
      include: { items: true, attachments: { orderBy: { id: 'asc' } } },
    })
    if (!row) throw new NotFoundException(`出库单 ${no} 不存在`)
    let customerCode: string | null = null
    let customerName: string | null = null
    if (row.customerId) {
      const c = await this.prisma.customer.findUnique({ where: { id: row.customerId } })
      customerCode = c?.customerCode ?? null
      customerName = readableDisplayText(c?.customerName, c?.customerCode) || null
    }
    return this.mapOutboundForOms({ ...row, customerCode, customerName })
  }

  /** OMS：下载 POD 签收单 */
  async downloadPodForOms(outboundNo: string, customerCode: string) {
    const no = String(outboundNo || '').trim()
    const code = String(customerCode || '').trim()
    if (!code) throw new BadRequestException('缺少客户代码')
    const order = await this.prisma.outboundOrder.findUnique({
      where: { outboundNo: no },
      include: {
        attachments: { where: { fileType: 'pod' }, orderBy: { id: 'desc' }, take: 1 },
      },
    })
    if (!order) throw new NotFoundException(`出库单 ${no} 不存在`)
    const customer = await this.prisma.customer.findUnique({
      where: { customerCode: code },
    })
    if (!customer || order.customerId !== customer.id) {
      throw new BadRequestException('客户编码与出库单不匹配')
    }
    const att = order.attachments[0]
    if (!att) throw new NotFoundException('该出库单暂无 POD 签收单')
    if (!att.filePath || !this.files.exists(att.filePath)) {
      throw new NotFoundException('POD 签收单文件不存在，可能未同步到本机或已被清理')
    }
    return { fileName: att.fileName, content: this.files.read(att.filePath) }
  }

  private async resolvePodStatus(order: {
    id: bigint
    status: string
    podCode: string | null
  }): Promise<'uploaded' | 'pending' | 'not_required'> {
    if (order.status === 'shipped' || order.status === 'exception') return 'pending'
    if (order.status === 'delivered') {
      const podAtt = await this.prisma.outboundAttachment.findFirst({
        where: { outboundId: order.id, fileType: 'pod' },
      })
      return podAtt ? 'uploaded' : 'pending'
    }
    return 'not_required'
  }

  private async pushOutboundFeesToOms(
    outboundNo: string,
    charges: Array<{
      chargeNo: string
      id?: number
      chargeType: string
      amount: number
      description: string
      bizRef?: string | null
    }>,
  ) {
    try {
      const mapped = await this.getByOutboundNoForOms(outboundNo)
      if (!mapped.customerCode) return true
      const row = await this.prisma.outboundOrder.findUnique({ where: { outboundNo } })
      const customer = row?.customerId
        ? await this.prisma.customer.findUnique({ where: { id: row.customerId } })
        : null
      return await notifyOms('outbound.fees', mapped.customerCode, {
        outboundNo,
        preDeduct: mapped.preDeduct,
        actualFees: mapped.actualFees,
        measure: mapped.measure,
        charges,
        balance: customer ? Number(customer.balance) : null,
        status: mapped.omsStatus,
      })
    } catch (err) {
      console.warn('[outbound] push fees to OMS skipped:', err)
      return false
    }
  }

  private async pushOutboundRefundToOms(outboundNo: string, preDeductTotal: number) {
    try {
      const mapped = await this.getByOutboundNoForOms(outboundNo)
      if (!mapped.customerCode) return
      const row = await this.prisma.outboundOrder.findUnique({ where: { outboundNo } })
      const customer = row?.customerId
        ? await this.prisma.customer.findUnique({ where: { id: row.customerId } })
        : null
      void notifyOms('outbound.refund', mapped.customerCode, {
        outboundNo,
        preDeductTotal,
        balance: customer ? Number(customer.balance) : null,
        reason: 'cancelled',
      })
    } catch (err) {
      console.warn('[outbound] push refund to OMS skipped:', err)
    }
  }

  private async pushOutboundStatusToOms(outboundNo: string, strict = false) {
    try {
      const mapped = await this.getByOutboundNoForOms(outboundNo)
      if (!mapped.customerCode) return true
      const notifications: Promise<boolean>[] = []
      notifications.push(notifyOms(
        'outbound.status',
        mapped.customerCode,
        mapped as unknown as Record<string, unknown>,
      ))
      if (isPostShipStatus(mapped.status) || mapped.status === 'exception') {
        const row = await this.prisma.outboundOrder.findUnique({
          where: { outboundNo },
          include: { attachments: { where: { fileType: 'pod' }, orderBy: { id: 'desc' }, take: 1 } },
        })
        const podAtt = row?.attachments[0]
        const podStatus = row ? await this.resolvePodStatus(row) : 'pending'
        notifications.push(notifyOms('logistics.update', mapped.customerCode, {
          id: `lg-erp-${mapped.id}`,
          refNo: mapped.outboundNo,
          outboundNo: mapped.outboundNo,
          carrier: mapped.carrier || mapped.logisticsProduct || '—',
          trackingNo: mapped.trackingNo || '—',
          status: toOmsLogisticsStatus(mapped.status),
          destination: mapped.platform || '—',
          updatedAt: new Date().toISOString(),
          podStatus,
          podCode: mapped.podCode,
          podFileName: podAtt?.fileName ?? null,
          podUploadedAt: podAtt?.createdAt.toISOString() ?? null,
          shippedAt: mapped.shippedAt,
          deliveredAt: mapped.deliveredAt,
        }))
      }
      if (mapped.status === 'shipped' || mapped.status === 'cancelled') {
        let inventoryItems: Array<Record<string, unknown>> = mapped.items
        if (mapped.stockSource === 'owned') {
          const rows = await this.prisma.inventory.findMany({
            where: {
              warehouseCode: mapped.warehouseCode,
              productId: { in: mapped.items.map(item => BigInt(item.productId)) },
            },
            select: { productId: true, availableQty: true, lockedQty: true },
          })
          const byProduct = new Map(rows.map(row => [row.productId.toString(), row]))
          inventoryItems = mapped.items.flatMap(item => {
            const inventory = byProduct.get(String(item.productId))
            return inventory ? [{ ...item, availableQty: inventory.availableQty, lockedQty: inventory.lockedQty }] : []
          })
        }
        notifications.push(notifyOms('inventory.changed', mapped.customerCode, {
          reason: 'outbound_' + mapped.status,
          outboundNo: mapped.outboundNo,
          stockSource: mapped.stockSource,
          warehouseCode: mapped.warehouseCode,
          items: inventoryItems,
        }))
      }
      const completed = Promise.all(notifications).then(results => results.every(Boolean))
      if (strict) return await completed
      void completed
      return true
    } catch (err) {
      console.warn('[outbound] push OMS skipped:', err)
      return false
    }
  }

  /** OMS：客户维度物流轨迹（已发运/已送达） */
  async listLogisticsByOmsCustomer(customerCode: string) {
    const code = customerCode.trim()
    const customer = await this.prisma.customer.findUnique({ where: { customerCode: code } })
    if (!customer) throw new NotFoundException(`客户代码 ${code} 不存在`)
    const rows = await this.prisma.outboundOrder.findMany({
      where: {
        customerId: customer.id,
        status: { in: ['shipped', 'delivered', 'partial_delivered', 'delivery_failed', 'exception'] },
      },
      include: { attachments: { where: { fileType: 'pod' }, take: 1 } },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    })
    return {
      items: await Promise.all(rows.map(async (r) => {
        const podAtt = r.attachments[0]
        return {
        id: `lg-erp-${Number(r.id)}`,
        refNo: r.fbaNo || r.outboundNo,
        outboundNo: r.outboundNo,
        carrier: r.carrier || r.logisticsProduct || '—',
        trackingNo: r.trackingNo || '—',
        status: toOmsLogisticsStatus(r.status),
        destination: r.fbaWarehouse || r.platform || r.destType || '—',
        updatedAt: (r.deliveredAt || r.shippedAt || r.updatedAt).toISOString(),
        podStatus: await this.resolvePodStatus(r),
        podCode: r.podCode,
        podFileName: podAtt?.fileName ?? null,
        podUploadedAt: podAtt?.createdAt.toISOString() ?? null,
        shippedAt: r.shippedAt,
        deliveredAt: r.deliveredAt,
        exceptionReason: r.problemRemark,
      }})),
      total: rows.length,
    }
  }
}
