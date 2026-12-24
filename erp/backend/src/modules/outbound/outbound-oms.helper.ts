import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { catalogSkuLookupKeys } from '../../common/catalog-customer.util'
import { readableDisplayText } from '../../common/display-text.util'
import { FileStoreService } from '../../common/file-store.service'
import { notifyOms } from '../../common/oms-notify.util'
import {
  buildOutboundRemark,
  parseOmsOutboundActualFees,
  parseOmsOutboundMeasure,
  parseOmsOutboundMeta,
  parseOmsOutboundPreDeduct,
  parseStockSourceFromRemark,
  stripOmsSystemTags,
} from '../../common/oms-sync-meta.util'
import { PrismaService } from '../../common/prisma/prisma.service'
import { ERP_MASTER_PRODUCT_WHERE } from '../../common/product-source.util'
import { BillingService } from '../billing/billing.service'
import { CreateOmsOutboundDto } from './dto/oms-outbound.dto'
import { toOmsLogisticsStatus, toOmsOutboundStatus } from './oms-status.util'
import { outboundDestinationLabel } from './oms-warehouse.util'
import { OutboundAttachmentHelper } from './outbound-attachment.helper'
import { filterMatchedSkuLabelAttachments } from './outbound-label.util'
import {
  OUTBOUND_STATUS_LABELS,
  formatWorkDate,
  isPostShipStatus,
} from './outbound.policy'
import {
  idempotencyPayload,
  normalizeRecipient,
  parseRecipient,
} from './outbound-shared.util'

export class OutboundOmsHelper {
  private readonly logger = new Logger(OutboundOmsHelper.name)

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly files: FileStoreService,
    private readonly attachments: OutboundAttachmentHelper,
    private readonly callbacks: {
      create: (data: any, operatorId?: number, tx?: Prisma.TransactionClient) => Promise<any>
      allocateOutboundNo: (customerCode?: string, customerId?: number | string | bigint | null, db?: Prisma.TransactionClient) => Promise<string>
      mapOutboundForOms?: (order: any) => any
      getByOutboundNoForOms?: (outboundNo: string) => Promise<any>
    },
  ) {}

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

  mapOutboundForOms(order: {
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
      attachments: this.attachments.mapAttachments(order.attachments || []),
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
    const normalizedAttachments = this.attachments.normalizeAttachmentInputs(data.attachments)

    const customerCode = String(data.customerCode || '').trim()
    if (!customerCode) throw new BadRequestException('缺少客户编码')
    const customer = await this.prisma.customer.findUnique({ where: { customerCode } })
    if (!customer) throw new NotFoundException(`客户代码 ${customerCode} 不存在`)
    if (customer.status !== 1) throw new BadRequestException('客户已停用')

    const outboundNo = String(data.outboundNo || '').trim() || await this.callbacks.allocateOutboundNo(customerCode)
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
      const created = await this.callbacks.create(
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

    const mapFn = this.callbacks.mapOutboundForOms ?? ((o: any) => this.mapOutboundForOms(o))
    return {
      ...mapFn({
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
          attachments: this.attachments.mapAttachments(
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



  async pushOutboundFeesToOms(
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
      const mapped = await (this.callbacks.getByOutboundNoForOms
        ? this.callbacks.getByOutboundNoForOms(outboundNo)
        : this.getByOutboundNoForOms(outboundNo))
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

  async pushOutboundRefundToOms(outboundNo: string, preDeductTotal: number) {
    try {
      const mapped = await (this.callbacks.getByOutboundNoForOms
        ? this.callbacks.getByOutboundNoForOms(outboundNo)
        : this.getByOutboundNoForOms(outboundNo))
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

  async pushOutboundStatusToOms(outboundNo: string, strict = false) {
    try {
      const mapped = await (this.callbacks.getByOutboundNoForOms
        ? this.callbacks.getByOutboundNoForOms(outboundNo)
        : this.getByOutboundNoForOms(outboundNo))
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
        const podStatus = row ? await this.attachments.resolvePodStatus(row) : 'pending'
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
        podStatus: await this.attachments.resolvePodStatus(r),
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
