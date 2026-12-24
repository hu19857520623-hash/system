import { renderPickListHtml } from '@erp/shared/outbound-pick-list'
import { isWarehouseStaffRole } from '@erp/shared/permissions.catalog'
import { BadRequestException, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { toCsv } from '../../common/csv.util'
import { readableDisplayText } from '../../common/display-text.util'
import { getPagination } from '../../common/dto/pagination.dto'
import {
  parseOmsOutboundActualFees,
  parseOmsOutboundMeasure,
  parseOmsOutboundPreDeduct,
  stripOmsSystemTags,
} from '../../common/oms-sync-meta.util'
import { PermissionsService } from '../../common/permissions/permissions.service'
import { loadPlatformBarcodesByInternalSku, productScanFields } from '../../common/platform-barcode-lookup.util'
import { FileStoreService } from '../../common/file-store.service'
import { PrismaService } from '../../common/prisma/prisma.service'
import { erpFbaCodesForOmsWarehouse, outboundDestinationLabel } from './oms-warehouse.util'
import { OutboundAttachmentHelper } from './outbound-attachment.helper'
import {
  APPOINTMENT_LABELS,
  ORDER_EXCEPTION_LABELS,
  OUTBOUND_STATUSES,
  OUTBOUND_STATUS_LABELS,
  PICKING_PROBLEM_LABELS,
  PICK_SOURCE_LABELS,
  REVIEW_SOURCE_LABELS,
  cargoTypeLabel,
  formatPickerStationLabel,
  formatWorkDate,
  outboundPickBlockedReason,
  parseWorkDate,
  summarizeRemark,
  summarizeSkus,
} from './outbound.policy'
import {
  fmtOutboundTime,
  outboundWorkStatus,
  outboundWorkStatusFilter,
  parseRecipient,
  type OutboundListQuery,
} from './outbound-shared.util'

export class OutboundQueryHelper {
  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FileStoreService,
    private readonly permissions: PermissionsService,
    private readonly attachments: OutboundAttachmentHelper,
    private readonly callbacks: {
      buildListWhere?: (q: OutboundListQuery, opts?: { skipStatus?: boolean }) => any
      enrichOrders?: (rows: any[], db?: Prisma.TransactionClient) => Promise<any[]>
      detail?: (id: number, db?: Prisma.TransactionClient) => Promise<any>
    } = {},
  ) {}

  buildListWhere(q: OutboundListQuery, opts?: { skipStatus?: boolean }) {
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

  async enrichOrders(rows: any[], db: Prisma.TransactionClient = this.prisma) {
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
      reviewedAt: r.reviewedAt ? fmtOutboundTime(r.reviewedAt) : null,
      reviewSource: r.reviewSource || '',
      reviewSourceLabel: REVIEW_SOURCE_LABELS[r.reviewSource || ''] || '',
      pickSource: r.pickSource || '',
      pickSourceLabel: PICK_SOURCE_LABELS[r.pickSource || ''] || '',
      pickingStartedAt: r.pickingStartedAt ? fmtOutboundTime(r.pickingStartedAt) : null,
      pickedAt: r.pickedAt ? fmtOutboundTime(r.pickedAt) : null,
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
      relabelConfirmedAt: r.relabelConfirmedAt ? fmtOutboundTime(r.relabelConfirmedAt) : null,
      relabelPrintCount: r.relabelPrintCount ?? 0,
      remark: r.remark || '',
      customerRemark: stripOmsSystemTags(r.remark) || '',
      remarkSummary: summarizeRemark(stripOmsSystemTags(r.remark)),
      omsPreDeduct: parseOmsOutboundPreDeduct(r.remark),
      omsMeasure: parseOmsOutboundMeasure(r.remark),
      omsActualFees: parseOmsOutboundActualFees(r.remark),
      attachmentName: r.attachmentName || '',
      attachmentDownloadable: Boolean(r.attachmentPath && this.files.exists(r.attachmentPath)),
      attachments: this.attachments.mapAttachments(r.attachments),
      shippedAt: r.shippedAt ? fmtOutboundTime(r.shippedAt) : null,
      deliveredAt: r.deliveredAt ? fmtOutboundTime(r.deliveredAt) : null,
      podCode: r.podCode || '',
      podScannedAt: r.podScannedAt ? fmtOutboundTime(r.podScannedAt) : null,
      createdAt: fmtOutboundTime(r.createdAt),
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
          relabelScannedAt: i.relabelScannedAt ? fmtOutboundTime(i.relabelScannedAt) : null,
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
    const where = (this.callbacks.buildListWhere ?? ((query, opts) => this.buildListWhere(query, opts)))(q)
    const enrich = this.callbacks.enrichOrders ?? ((rows, db) => this.enrichOrders(rows, db))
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
        result.push(...await enrich(rows, tx))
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
    const enrich = this.callbacks.enrichOrders ?? ((rows, client) => this.enrichOrders(rows, client))
    const [item] = await enrich([row], db)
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

  suggestPickLocations(warehouseCode: string, sku: string, needQty: number, db: Prisma.TransactionClient = this.prisma) {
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
    const order = await (this.callbacks.detail ? this.callbacks.detail(id) : this.detail(id))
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
}
