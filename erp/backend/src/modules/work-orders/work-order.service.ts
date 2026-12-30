import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { createHmac, timingSafeEqual } from 'crypto'
import * as path from 'path'
import {
  WORK_ORDER_CHARGE_TYPE_BY_SERVICE,
  WORK_ORDER_IMAGE_MAX_BYTES,
  WORK_ORDER_GENERAL_FILE_MAX_BYTES,
  WORK_ORDER_LEDGER_CURRENCY,
  WORK_ORDER_SERVICE_TYPES,
  WORK_ORDER_STATUSES,
  WORK_ORDER_VIDEO_MAX_BYTES,
  isWorkOrderServiceType,
  workOrderBillingModeLabel,
  workOrderServiceLabel,
  workOrderStatusLabel,
  type WorkOrderServiceType,
} from '@erp/shared/work-orders'
import { isWarehouseStaffRole } from '@erp/shared/permissions.catalog'
import { PrismaService } from '../../common/prisma/prisma.service'
import { FileStoreService } from '../../common/file-store.service'
import { nextDailyBusinessCode } from '../../common/daily-business-code.util'
import { getPagination } from '../../common/dto/pagination.dto'
import { readableDisplayText } from '../../common/display-text.util'
import { notifyOms } from '../../common/oms-notify.util'
import { BillingService } from '../billing/billing.service'
import { OperationLogService } from '../operation-log/operation-log.service'
import { WorkOrderFeeTemplateService } from './work-order-fee-template.service'
import {
  AssignWorkOrderDto,
  ClaimWorkOrderDto,
  CompleteWorkOrderDto,
  CreateOmsWorkOrderDto,
  RejectWorkOrderDto,
  UpdateWorkOrderProgressDto,
  WorkOrderEstimateDto,
  WorkOrderQueryDto,
} from './dto/work-order.dto'
import {
  calculateWorkOrderFee,
  validateCompletionByService,
  validateCreatePayloadByService,
  type WorkOrderPriceResult,
} from './work-order-pricing.util'

export type ErpActor = {
  userId: number
  roleCode: string
  realName?: string
  username?: string
}

export type UploadedFileLike = {
  originalname: string
  mimetype: string
  size: number
  buffer: Buffer
}

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-msvideo',
  'video/x-matroska',
  'video/mpeg',
])
const GENERAL_ALLOWED_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.txt', '.zip',
])

const UNRESTRICTED_WAREHOUSE_ROLES = new Set(['admin', 'warehouse_manager', 'finance'])

const STAGED_ATTACHMENT_TTL_MS = 30 * 60 * 1000

type StagedAttachmentPayload = {
  customerCode: string
  scene: 'customer_label' | 'customer_attachment'
  relativePath: string
  displayName: string
  mimeType: string
  fileSize: number
  exp: number
}

/** 还原 Multer/Busboy 默认以 latin1 解析的 UTF-8 中文文件名，避免乱码且防止二次解码。 */
export function decodeMultipartFilename(rawName?: string | null): string {
  const raw = String(rawName || 'file').trim()
  if (!raw) return 'file'
  const hasLatin1HighByte = /[\u0080-\u00ff]/.test(raw)
  const hasUnicodeAboveLatin1 = /[\u0100-\uffff]/.test(raw)
  if (hasLatin1HighByte && !hasUnicodeAboveLatin1) {
    const decoded = Buffer.from(raw, 'latin1').toString('utf8')
    if (decoded && !decoded.includes('\uFFFD')) {
      return decoded
    }
  }
  return raw
}

function stagedAttachmentSecret(): string {
  return String(process.env.OMS_INTERNAL_TOKEN || process.env.JWT_SECRET || 'vas-staged-attachment-secret').trim()
}

function signStagedAttachmentPayload(payload: StagedAttachmentPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', stagedAttachmentSecret()).update(encoded).digest('base64url')
  return `${encoded}.${sig}`
}

function verifyStagedAttachmentToken(token: string, expectedCustomerCode: string): StagedAttachmentPayload {
  const raw = String(token || '').trim()
  const dot = raw.lastIndexOf('.')
  if (dot <= 0) throw new BadRequestException('预上传附件凭证无效，请重新上传附件')
  const encoded = raw.slice(0, dot)
  const sig = raw.slice(dot + 1)
  const expectedSig = createHmac('sha256', stagedAttachmentSecret()).update(encoded).digest('base64url')
  const sigBuf = Buffer.from(sig, 'utf8')
  const expBuf = Buffer.from(expectedSig, 'utf8')
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    throw new BadRequestException('预上传附件凭证校验失败，请重新上传附件')
  }
  let parsed: StagedAttachmentPayload
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as StagedAttachmentPayload
  } catch {
    throw new BadRequestException('预上传附件凭证格式无效，请重新上传附件')
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.relativePath || !parsed.displayName) {
    throw new BadRequestException('预上传附件信息不完整，请重新上传附件')
  }
  if (parsed.exp < Date.now()) {
    throw new BadRequestException(`附件「${parsed.displayName}」预上传已过期，请重新上传`)
  }
  if (String(parsed.customerCode || '').toUpperCase() !== expectedCustomerCode.toUpperCase()) {
    throw new ForbiddenException('无权引用其他客户的预上传附件')
  }
  if (parsed.scene !== 'customer_label' && parsed.scene !== 'customer_attachment') {
    throw new BadRequestException('不支持的预上传附件类型')
  }
  return parsed
}

const LOG_ACTION_LABELS: Record<string, string> = {
  create: '客户提交工单',
  cancel: '客户取消工单',
  claim: '仓库领取工单',
  assign: '指派处理人',
  start: '开始处理',
  update_progress: '更新处理进度',
  upload_attachment: '上传附件',
  delete_attachment: '删除附件',
  complete: '完成工单并计费',
  reject: '驳回工单',
}

@Injectable()
export class WorkOrderService {
  constructor(
    private prisma: PrismaService,
    private fileStore: FileStoreService,
    private feeTemplates: WorkOrderFeeTemplateService,
    private billing: BillingService,
    private opLog: OperationLogService,
  ) {}

  async omsOptions(customerCode?: string) {
    const warehouses = await this.prisma.warehouse.findMany({
      where: { status: 1 },
      orderBy: [{ warehouseType: 'desc' }, { id: 'asc' }],
      select: { warehouseCode: true, warehouseName: true, warehouseType: true },
    })
    let customerId: number | null = null
    if (customerCode?.trim()) {
      const customer = await this.prisma.customer.findUnique({
        where: { customerCode: customerCode.trim().toUpperCase() },
        select: { id: true },
      })
      customerId = customer ? Number(customer.id) : null
    }
    return {
      warehouses,
      serviceTypes: WORK_ORDER_SERVICE_TYPES,
      statuses: WORK_ORDER_STATUSES,
      customerId,
      limits: {
        imageMaxBytes: WORK_ORDER_IMAGE_MAX_BYTES,
        videoMaxBytes: WORK_ORDER_VIDEO_MAX_BYTES,
        fileMaxBytes: WORK_ORDER_GENERAL_FILE_MAX_BYTES,
      },
    }
  }

  async estimateForOms(dto: WorkOrderEstimateDto) {
    const customer = await this.requireCustomerByCode(dto.customerCode)
    const warehouseCode = String(dto.warehouseCode || '').trim()
    if (!warehouseCode) throw new BadRequestException('请选择仓库')
    if (!isWorkOrderServiceType(dto.serviceType)) {
      throw new BadRequestException('请选择有效的工单服务类型')
    }
    const template = await this.feeTemplates.resolveEffectiveTemplate(Number(customer.id), warehouseCode)
    return calculateWorkOrderFee(
      template,
      {
        serviceType: dto.serviceType,
        applyQty: dto.applyQty ?? 1,
        skuCount: dto.skuCount,
        durationMinutes: dto.durationMinutes,
      },
      'estimate',
    )
  }

  async uploadStagedAttachmentFromOms(
    customerCode: string | null,
    scene: string,
    file: UploadedFileLike,
  ) {
    const customer = await this.requireCustomerByCode(customerCode || '')
    const allowedScenes = new Set(['customer_label', 'customer_attachment'])
    const resolvedScene = (allowedScenes.has(scene) ? scene : 'customer_attachment') as
      | 'customer_label'
      | 'customer_attachment'
    this.validateUploadedFile(resolvedScene, file)

    const displayName = path.basename(decodeMultipartFilename(file.originalname)).slice(0, 180) || 'attachment'
    const ext = path.extname(displayName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12)
    const diskName = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${resolvedScene}${ext}`
    const { relativePath } = this.fileStore.write(`work-orders/_staged/${customer.customerCode}`, diskName, file.buffer)
    const mimeType = file.mimetype || 'application/octet-stream'
    const payload: StagedAttachmentPayload = {
      customerCode: customer.customerCode,
      scene: resolvedScene,
      relativePath,
      displayName,
      mimeType,
      fileSize: file.size,
      exp: Date.now() + STAGED_ATTACHMENT_TTL_MS,
    }
    return {
      token: signStagedAttachmentPayload(payload),
      scene: resolvedScene,
      fileName: displayName,
      mimeType,
      fileSize: file.size,
    }
  }

  async createFromOms(dto: CreateOmsWorkOrderDto) {
    const customer = await this.requireCustomerByCode(dto.customerCode)
    const warehouseCode = String(dto.warehouseCode || '').trim()
    if (!warehouseCode) throw new BadRequestException('请选择仓库')
    const warehouse = await this.prisma.warehouse.findUnique({ where: { warehouseCode } })
    if (!warehouse || warehouse.status !== 1) throw new BadRequestException('所选仓库不可用')
    if (!isWorkOrderServiceType(dto.serviceType)) {
      throw new BadRequestException('请选择有效的工单服务类型')
    }

    const clientRequestId = String(dto.clientRequestId || '').trim() || null
    const verifiedStaged: StagedAttachmentPayload[] = []
    for (const item of dto.stagedAttachments || []) {
      const staged = verifyStagedAttachmentToken(item.token, customer.customerCode)
      if (!this.fileStore.exists(staged.relativePath)) {
        throw new BadRequestException(`附件「${staged.displayName}」已失效，请重新上传后再提交`)
      }
      verifiedStaged.push(staged)
    }

    const payload = dto.servicePayload && typeof dto.servicePayload === 'object' ? { ...dto.servicePayload } : {}
    const sku = String(dto.sku || payload.sku || '').trim() || null
    const boxNo = String(dto.boxNo || payload.boxNo || '').trim() || null
    const applyQty = Math.max(1, Math.floor(Number(dto.applyQty || payload.qty || 1)))

    validateCreatePayloadByService({
      serviceType: dto.serviceType,
      sku,
      boxNo,
      applyQty,
      servicePayload: payload,
      hasLabelAttachment: verifiedStaged.some((att) => att.scene === 'customer_label'),
    })

    const skuCount = this.inferSkuCount(dto.serviceType, sku, payload, dto.items)
    const durationMinutes = Number(payload.durationMinutes || 0) || null
    const writtenFinalPaths: string[] = []
    let existingOrderNo: string | null = null

    let createdWorkOrderNo: string
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        if (clientRequestId) {
          await tx.$queryRaw`SELECT id FROM customer WHERE id = ${customer.id} FOR UPDATE`
          const existing = await tx.vasWorkOrder.findFirst({
            where: { customerId: customer.id, clientRequestId },
            select: { workOrderNo: true },
          })
          if (existing) {
            existingOrderNo = existing.workOrderNo
            return existing
          }
        }

        const template = await this.feeTemplates.resolveEffectiveTemplate(Number(customer.id), warehouseCode, tx)
        const estimate = calculateWorkOrderFee(
          template,
          {
            serviceType: dto.serviceType as WorkOrderServiceType,
            applyQty,
            skuCount,
            durationMinutes,
          },
          'estimate',
        )

        const workOrderNo = await nextDailyBusinessCode(tx, 'TKL')
        const normalizedItems = this.buildOrderItems(dto.serviceType as WorkOrderServiceType, sku, boxNo, applyQty, payload, dto.items)
        const operatorName = String(dto.createdByOmsUser || customer.customerCode).trim()

        const order = await tx.vasWorkOrder.create({
          data: {
            workOrderNo,
            clientRequestId,
            customerId: customer.id,
            omsCustomerCode: customer.customerCode,
            warehouseCode,
            serviceType: dto.serviceType,
            status: 'pending',
            refType: dto.refType?.trim() || null,
            refNo: dto.refNo?.trim() || null,
            primarySku: sku || normalizedItems[0]?.sku || null,
            boxNo: boxNo || normalizedItems[0]?.boxNo || null,
            applyQty,
            servicePayload: payload as Prisma.InputJsonValue,
            customerRemark: dto.customerRemark?.trim() || null,
            estimatedCurrency: estimate.currency,
            estimatedAmount: estimate.amount != null ? new Prisma.Decimal(estimate.amount) : null,
            estimatedIsManualQuote: estimate.isManualQuote,
            estimatedPricingSnapshot: estimate as unknown as Prisma.InputJsonValue,
            templateId: BigInt(estimate.templateId),
            templateName: estimate.templateName,
            templateVersion: estimate.templateVersion,
            createdByOmsUser: operatorName,
            items: normalizedItems.length
              ? {
                  create: normalizedItems.map((item) => ({
                    sku: item.sku || null,
                    productName: item.productName || null,
                    locationCode: item.locationCode || null,
                    boxNo: item.boxNo || null,
                    applyQty: item.applyQty,
                    remark: item.remark || null,
                  })),
                }
              : undefined,
          },
        })

        for (const staged of verifiedStaged) {
          const content = this.fileStore.read(staged.relativePath)
          const ext = path.extname(staged.displayName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12)
          const diskName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${staged.scene}${ext}`
          const stored = this.fileStore.write(`work-orders/${workOrderNo}`, diskName, content)
          writtenFinalPaths.push(stored.relativePath)
          await tx.vasWorkOrderAttachment.create({
            data: {
              workOrderId: order.id,
              scene: staged.scene,
              fileName: staged.displayName,
              filePath: stored.relativePath,
              mimeType: staged.mimeType,
              fileSize: staged.fileSize,
              uploadedBySide: 'oms',
              uploadedByName: operatorName,
            },
          })
        }

        await this.appendLog(tx, {
          workOrderId: order.id,
          workOrderNo,
          operatorSide: 'oms',
          operatorName,
          action: 'create',
          fromStatus: null,
          toStatus: 'pending',
          remark: `提交「${workOrderServiceLabel(dto.serviceType)}」工单，预估费用：${estimate.formulaText}${verifiedStaged.length ? `，附带 ${verifiedStaged.length} 个附件` : ''}`,
          detail: {
            warehouseCode,
            serviceType: dto.serviceType,
            applyQty,
            estimate,
            attachmentCount: verifiedStaged.length,
          },
        })

        await this.opLog.log(
          {
            operatorName,
            module: 'work_order',
            action: 'work_order_create',
            targetType: 'vas_work_order',
            targetId: workOrderNo,
            detail: {
              customerCode: customer.customerCode,
              warehouseCode,
              serviceType: dto.serviceType,
              fromStatus: null,
              toStatus: 'pending',
              applyQty,
              estimatedAmount: estimate.amount,
              templateVersion: estimate.templateVersion,
              clientRequestId,
            },
          },
          tx,
        )

        return order
      })
      createdWorkOrderNo = created.workOrderNo
    } catch (err) {
      for (const filePath of writtenFinalPaths) {
        try { this.fileStore.remove(filePath) } catch { /* ignore cleanup */ }
      }
      if (
        clientRequestId
        && err instanceof Prisma.PrismaClientKnownRequestError
        && err.code === 'P2002'
      ) {
        const existing = await this.prisma.vasWorkOrder.findFirst({
          where: { customerId: customer.id, clientRequestId },
          select: { workOrderNo: true },
        })
        if (existing) {
          return this.detailByNoForOms(existing.workOrderNo, customer.customerCode)
        }
      }
      throw err
    }

    if (!existingOrderNo) {
      for (const staged of verifiedStaged) {
        try { this.fileStore.remove(staged.relativePath) } catch { /* ignore temp cleanup */ }
      }
    }

    return this.detailByNoForOms(createdWorkOrderNo, customer.customerCode)
  }

  async listForOms(customerCode: string | null, q: WorkOrderQueryDto) {
    const where = this.buildListWhere(q)
    if (customerCode?.trim()) {
      where.omsCustomerCode = customerCode.trim().toUpperCase()
    }
    return this.runListQuery(where, q)
  }

  async detailByNoForOms(workOrderNo: string, customerCode?: string | null) {
    const order = await this.prisma.vasWorkOrder.findUnique({
      where: { workOrderNo: String(workOrderNo || '').trim() },
      include: {
        items: { orderBy: { id: 'asc' } },
        attachments: { orderBy: { id: 'asc' } },
        fees: { orderBy: { id: 'asc' } },
        logs: { orderBy: { createdAt: 'desc' } },
      },
    })
    if (!order) throw new NotFoundException('工单不存在')
    if (customerCode?.trim() && order.omsCustomerCode.toUpperCase() !== customerCode.trim().toUpperCase()) {
      throw new ForbiddenException('无权查看其他客户的工单')
    }
    return this.presentDetail(order, false)
  }

  async cancelFromOms(workOrderNo: string, customerCode: string | null, operatorName?: string, remark?: string) {
    const no = String(workOrderNo || '').trim()
    const updated = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM vas_work_order WHERE work_order_no = ${no} FOR UPDATE
      `
      if (!rows.length) throw new NotFoundException('工单不存在')
      const order = await tx.vasWorkOrder.findUnique({ where: { id: rows[0].id } })
      if (!order) throw new NotFoundException('工单不存在')
      if (customerCode?.trim() && order.omsCustomerCode.toUpperCase() !== customerCode.trim().toUpperCase()) {
        throw new ForbiddenException('无权取消其他客户的工单')
      }
      if (order.status !== 'pending') {
        throw new ConflictException(`当前工单状态为「${workOrderStatusLabel(order.status)}」，仅「待处理」工单可取消`)
      }
      const actor = String(operatorName || order.omsCustomerCode).trim()
      const saved = await tx.vasWorkOrder.update({
        where: { id: order.id },
        data: { status: 'cancelled', cancelledAt: new Date() },
      })
      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'oms',
        operatorName: actor,
        action: 'cancel',
        fromStatus: 'pending',
        toStatus: 'cancelled',
        remark: remark?.trim() || '客户在 OMS 取消工单',
      })
      await this.opLog.log(
        {
          operatorName: actor,
          module: 'work_order',
          action: 'work_order_cancel',
          targetType: 'vas_work_order',
          targetId: order.workOrderNo,
          detail: { fromStatus: 'pending', toStatus: 'cancelled', remark: remark?.trim() || null },
        },
        tx,
      )
      return saved
    })
    return this.detailByNoForOms(updated.workOrderNo, customerCode)
  }

  async uploadAttachmentFromOms(
    workOrderNo: string,
    customerCode: string | null,
    scene: string,
    file: UploadedFileLike,
    operatorName?: string,
  ) {
    const allowedScenes = new Set(['customer_label', 'customer_attachment'])
    const resolvedScene = allowedScenes.has(scene) ? scene : 'customer_attachment'
    this.validateUploadedFile(resolvedScene, file)

    const no = String(workOrderNo || '').trim()
    const precheck = await this.prisma.vasWorkOrder.findUnique({
      where: { workOrderNo: no },
      select: { id: true, workOrderNo: true, omsCustomerCode: true, status: true },
    })
    if (!precheck) throw new NotFoundException('工单不存在')
    if (customerCode?.trim() && precheck.omsCustomerCode.toUpperCase() !== customerCode.trim().toUpperCase()) {
      throw new ForbiddenException('无权操作其他客户的工单')
    }
    if (precheck.status !== 'pending') {
      throw new ConflictException('仅待处理工单允许补充上传客户附件')
    }

    const stored = this.storeAttachmentFile(precheck.workOrderNo, resolvedScene, file)
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: bigint }[]>`
          SELECT id FROM vas_work_order WHERE work_order_no = ${no} FOR UPDATE
        `
        if (!rows.length) throw new NotFoundException('工单不存在')
        const order = await tx.vasWorkOrder.findUnique({ where: { id: rows[0].id } })
        if (!order) throw new NotFoundException('工单不存在')
        if (customerCode?.trim() && order.omsCustomerCode.toUpperCase() !== customerCode.trim().toUpperCase()) {
          throw new ForbiddenException('无权操作其他客户的工单')
        }
        if (order.status !== 'pending') {
          throw new ConflictException('仅待处理工单允许补充上传客户附件')
        }
        const actor = String(operatorName || order.omsCustomerCode).trim()
        const att = await tx.vasWorkOrderAttachment.create({
          data: {
            workOrderId: order.id,
            scene: resolvedScene,
            fileName: stored.displayName,
            filePath: stored.relativePath,
            mimeType: file.mimetype || 'application/octet-stream',
            fileSize: file.size,
            uploadedBySide: 'oms',
            uploadedByName: actor,
          },
        })
        await this.appendLog(tx, {
          workOrderId: order.id,
          workOrderNo: order.workOrderNo,
          operatorSide: 'oms',
          operatorName: actor,
          action: 'upload_attachment',
          fromStatus: order.status,
          toStatus: order.status,
          remark: `上传${resolvedScene === 'customer_label' ? '新标签' : '客户附件'}：${stored.displayName}`,
        })
        return att
      })
      return this.presentAttachment(created)
    } catch (err) {
      try { this.fileStore.remove(stored.relativePath) } catch { /* ignore cleanup */ }
      throw err
    }
  }

  async readAttachmentForOms(workOrderNo: string, attachmentId: number, customerCode?: string | null) {
    const order = await this.prisma.vasWorkOrder.findUnique({
      where: { workOrderNo: String(workOrderNo || '').trim() },
      select: { id: true, omsCustomerCode: true },
    })
    if (!order) throw new NotFoundException('工单不存在')
    if (customerCode?.trim() && order.omsCustomerCode.toUpperCase() !== customerCode.trim().toUpperCase()) {
      throw new ForbiddenException('无权访问其他客户的工单附件')
    }
    return this.loadAttachmentBinary(order.id, attachmentId)
  }

  // ─────────────── ERP 仓库处理接口 ───────────────

  async listForErp(q: WorkOrderQueryDto, actor: ErpActor) {
    const boundWarehouse = await this.resolveBoundWarehouseCode(actor)
    const where = this.buildListWhere(q)
    if (boundWarehouse) {
      if (q.warehouseCode?.trim() && q.warehouseCode.trim() !== boundWarehouse) {
        return {
          items: [],
          total: 0,
          page: getPagination(q).page,
          pageSize: getPagination(q).pageSize,
          boundWarehouseCode: boundWarehouse,
        }
      }
      where.warehouseCode = boundWarehouse
    }
    const result = await this.runListQuery(where, q)
    return { ...result, boundWarehouseCode: boundWarehouse }
  }

  async erpOptions(actor: ErpActor, customerKeyword?: string) {
    const boundWarehouse = await this.resolveBoundWarehouseCode(actor)
    const kw = String(customerKeyword || '').trim()
    const [warehouses, customers, assignees] = await Promise.all([
      this.prisma.warehouse.findMany({
        where: {
          status: 1,
          ...(boundWarehouse ? { warehouseCode: boundWarehouse } : {}),
        },
        orderBy: [{ warehouseType: 'desc' }, { id: 'asc' }],
        select: { warehouseCode: true, warehouseName: true, warehouseType: true },
      }),
      this.prisma.customer.findMany({
        where: {
          status: 1,
          ...(kw
            ? {
                OR: [
                  { customerCode: { contains: kw } },
                  { customerName: { contains: kw } },
                ],
              }
            : {}),
        },
        orderBy: { id: 'desc' },
        take: kw ? 100 : 500,
        select: { id: true, customerCode: true, customerName: true },
      }),
      this.listAssignees(boundWarehouse),
    ])
    return {
      boundWarehouseCode: boundWarehouse,
      warehouses,
      customers: customers.map((c) => ({
        id: Number(c.id),
        customerCode: c.customerCode,
        customerName: c.customerName,
        label: `${c.customerCode} ${c.customerName}`.trim(),
      })),
      assignees,
      serviceTypes: WORK_ORDER_SERVICE_TYPES,
      statuses: WORK_ORDER_STATUSES,
      limits: {
        imageMaxBytes: WORK_ORDER_IMAGE_MAX_BYTES,
        videoMaxBytes: WORK_ORDER_VIDEO_MAX_BYTES,
        fileMaxBytes: WORK_ORDER_GENERAL_FILE_MAX_BYTES,
      },
    }
  }

  async listAssignees(warehouseCode?: string | null) {
    const users = await this.prisma.sysUser.findMany({
      where: {
        status: 1,
        ...(warehouseCode ? { OR: [{ warehouseCode }, { warehouseCode: null }] } : {}),
      },
      select: { id: true, username: true, realName: true, roleCode: true, workstation: true, warehouseCode: true },
      orderBy: { id: 'asc' },
    })
    return users
      .filter((u) => isWarehouseStaffRole(u.roleCode) || u.roleCode === 'admin')
      .map((u) => ({
        id: Number(u.id),
        name: u.realName || u.username,
        username: u.username,
        roleCode: u.roleCode,
        workstation: u.workstation || null,
        warehouseCode: u.warehouseCode || null,
      }))
  }

  async detailForErp(id: number, actor: ErpActor) {
    const order = await this.prisma.vasWorkOrder.findUnique({
      where: { id: BigInt(id) },
      include: {
        items: { orderBy: { id: 'asc' } },
        attachments: { orderBy: { id: 'asc' } },
        fees: { orderBy: { id: 'asc' } },
        logs: { orderBy: { createdAt: 'desc' } },
      },
    })
    if (!order) throw new NotFoundException('工单不存在')
    await this.assertErpWarehouseAccess(order.warehouseCode, actor)
    return this.presentDetail(order, true)
  }

  async claim(id: number, dto: ClaimWorkOrderDto, actor: ErpActor) {
    const actorInfo = await this.loadActorUser(actor.userId)
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrderById(tx, id)
      await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
      if (!['pending', 'processing'].includes(order.status)) {
        throw new ConflictException(`工单当前状态为「${workOrderStatusLabel(order.status)}」，无法领取`)
      }
      const nextStatus = dto.startImmediately !== false && order.status === 'pending' ? 'processing' : order.status
      await tx.vasWorkOrder.update({
        where: { id: order.id },
        data: {
          assigneeId: BigInt(actor.userId),
          assigneeName: actorInfo.displayName,
          claimedAt: new Date(),
          status: nextStatus,
        },
      })
      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'erp',
        operatorId: actor.userId,
        operatorName: actorInfo.displayName,
        action: 'claim',
        fromStatus: order.status,
        toStatus: nextStatus,
        remark: dto.remark?.trim() || (nextStatus === 'processing' ? '领取工单并开始处理' : '领取工单'),
      })
      await this.opLog.log(
        {
          operatorId: actor.userId,
          operatorName: actorInfo.displayName,
          module: 'work_order',
          action: 'work_order_claim',
          targetType: 'vas_work_order',
          targetId: order.workOrderNo,
          detail: { fromStatus: order.status, toStatus: nextStatus, assigneeId: actor.userId },
        },
        tx,
      )
    })
    return this.detailForErp(id, actor)
  }

  async assign(id: number, dto: AssignWorkOrderDto, actor: ErpActor) {
    const [actorInfo, target] = await Promise.all([
      this.loadActorUser(actor.userId),
      this.prisma.sysUser.findUnique({
        where: { id: BigInt(dto.assigneeId) },
        select: { id: true, username: true, realName: true, status: true, warehouseCode: true },
      }),
    ])
    if (!target || target.status !== 1) throw new BadRequestException('指定的处理人不存在或已禁用')
    const assigneeName = target.realName || target.username

    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrderById(tx, id)
      await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
      if (!['pending', 'processing'].includes(order.status)) {
        throw new ConflictException(`工单当前状态为「${workOrderStatusLabel(order.status)}」，无法指派`)
      }
      if (target.warehouseCode && target.warehouseCode !== order.warehouseCode) {
        throw new BadRequestException(`处理人「${assigneeName}」所属仓库为 ${target.warehouseCode}，与工单仓库 ${order.warehouseCode} 不一致`)
      }
      const nextStatus = dto.startImmediately && order.status === 'pending' ? 'processing' : order.status
      await tx.vasWorkOrder.update({
        where: { id: order.id },
        data: {
          assigneeId: target.id,
          assigneeName,
          claimedAt: new Date(),
          status: nextStatus,
        },
      })
      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'erp',
        operatorId: actor.userId,
        operatorName: actorInfo.displayName,
        action: 'assign',
        fromStatus: order.status,
        toStatus: nextStatus,
        remark: dto.remark?.trim() || `指派给 ${assigneeName}`,
        detail: { assigneeId: Number(target.id), assigneeName },
      })
      await this.opLog.log(
        {
          operatorId: actor.userId,
          operatorName: actorInfo.displayName,
          module: 'work_order',
          action: 'work_order_assign',
          targetType: 'vas_work_order',
          targetId: order.workOrderNo,
          detail: { fromStatus: order.status, toStatus: nextStatus, assigneeId: Number(target.id), assigneeName },
        },
        tx,
      )
    })
    return this.detailForErp(id, actor)
  }

  async start(id: number, actor: ErpActor) {
    const actorInfo = await this.loadActorUser(actor.userId)
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrderById(tx, id)
      await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
      if (order.status !== 'pending') {
        throw new ConflictException(`当前工单状态为「${workOrderStatusLabel(order.status)}」，仅待处理工单可开始处理`)
      }
      await tx.vasWorkOrder.update({
        where: { id: order.id },
        data: {
          status: 'processing',
          assigneeId: order.assigneeId ?? BigInt(actor.userId),
          assigneeName: order.assigneeName || actorInfo.displayName,
          claimedAt: order.claimedAt ?? new Date(),
        },
      })
      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'erp',
        operatorId: actor.userId,
        operatorName: actorInfo.displayName,
        action: 'start',
        fromStatus: 'pending',
        toStatus: 'processing',
        remark: '开始处理工单',
      })
      await this.opLog.log(
        {
          operatorId: actor.userId,
          operatorName: actorInfo.displayName,
          module: 'work_order',
          action: 'work_order_start',
          targetType: 'vas_work_order',
          targetId: order.workOrderNo,
          detail: { fromStatus: 'pending', toStatus: 'processing' },
        },
        tx,
      )
    })
    return this.detailForErp(id, actor)
  }

  async updateProgress(id: number, dto: UpdateWorkOrderProgressDto, actor: ErpActor) {
    const actorInfo = await this.loadActorUser(actor.userId)
    await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrderById(tx, id)
      await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
      if (order.status !== 'processing') {
        throw new ConflictException('仅「处理中」状态的工单可保存处理进度，已完成或已关闭工单只读')
      }
      const nextPayload = this.mergeDurationPayload(order.servicePayload, dto.durationMinutes)
      await tx.vasWorkOrder.update({
        where: { id: order.id },
        data: {
          ...(dto.actualQty !== undefined ? { actualQty: dto.actualQty } : {}),
          ...(dto.resultSummary !== undefined ? { resultSummary: dto.resultSummary?.trim() || null } : {}),
          ...(dto.checkResult !== undefined ? { checkResult: dto.checkResult?.trim() || null } : {}),
          ...(dto.diffRemark !== undefined ? { diffRemark: dto.diffRemark?.trim() || null } : {}),
          ...(dto.durationMinutes !== undefined ? { servicePayload: nextPayload as Prisma.InputJsonValue } : {}),
        },
      })
      if (dto.actualQty !== undefined) {
        const orderItems = await tx.vasWorkOrderItem.findMany({
          where: { workOrderId: order.id },
          select: { id: true },
        })
        if (orderItems.length === 1) {
          await tx.vasWorkOrderItem.update({
            where: { id: orderItems[0].id },
            data: { actualQty: dto.actualQty },
          })
        }
      }
      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'erp',
        operatorId: actor.userId,
        operatorName: actorInfo.displayName,
        action: 'update_progress',
        fromStatus: 'processing',
        toStatus: 'processing',
        remark: '保存处理进度',
        detail: {
          actualQty: dto.actualQty ?? order.actualQty,
          checkResult: dto.checkResult ?? order.checkResult,
        },
      })
      await this.opLog.log(
        {
          operatorId: actor.userId,
          operatorName: actorInfo.displayName,
          module: 'work_order',
          action: 'work_order_progress',
          targetType: 'vas_work_order',
          targetId: order.workOrderNo,
          detail: { fromStatus: 'processing', toStatus: 'processing', actualQty: dto.actualQty ?? null },
        },
        tx,
      )
    })
    return this.detailForErp(id, actor)
  }

  async uploadAttachmentFromErp(id: number, scene: string, file: UploadedFileLike, actor: ErpActor) {
    const allowedScenes = new Set(['result_photo', 'result_video', 'result_attachment'])
    if (!allowedScenes.has(scene)) {
      throw new BadRequestException('不支持的回传附件类型')
    }
    this.validateUploadedFile(scene, file)
    const actorInfo = await this.loadActorUser(actor.userId)
    const precheck = await this.prisma.vasWorkOrder.findUnique({ where: { id: BigInt(id) } })
    if (!precheck) throw new NotFoundException('工单不存在')
    await this.assertErpWarehouseAccess(precheck.warehouseCode, actor, actorInfo.warehouseCode)
    if (precheck.status !== 'processing') {
      throw new ConflictException('仅「处理中」状态的工单可上传回传结果附件')
    }

    const stored = this.storeAttachmentFile(precheck.workOrderNo, scene, file)
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const order = await this.lockOrderById(tx, id)
        await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
        if (order.status !== 'processing') {
          throw new ConflictException('仅「处理中」状态的工单可上传回传结果附件')
        }
        const att = await tx.vasWorkOrderAttachment.create({
          data: {
            workOrderId: order.id,
            scene,
            fileName: stored.displayName,
            filePath: stored.relativePath,
            mimeType: file.mimetype || 'application/octet-stream',
            fileSize: file.size,
            uploadedBySide: 'erp',
            uploadedById: BigInt(actor.userId),
            uploadedByName: actorInfo.displayName,
          },
        })
        await this.appendLog(tx, {
          workOrderId: order.id,
          workOrderNo: order.workOrderNo,
          operatorSide: 'erp',
          operatorId: actor.userId,
          operatorName: actorInfo.displayName,
          action: 'upload_attachment',
          fromStatus: 'processing',
          toStatus: 'processing',
          remark: `上传回传${scene === 'result_photo' ? '照片' : scene === 'result_video' ? '视频' : '附件'}：${stored.displayName}`,
        })
        return att
      })
      return this.presentAttachment(created)
    } catch (err) {
      try { this.fileStore.remove(stored.relativePath) } catch { /* ignore cleanup */ }
      throw err
    }
  }

  async deleteAttachmentFromErp(id: number, attachmentId: number, actor: ErpActor) {
    const actorInfo = await this.loadActorUser(actor.userId)
    const removedFilePath = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrderById(tx, id)
      await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
      if (order.status !== 'processing') {
        throw new ConflictException('仅「处理中」状态的工单可删除回传附件')
      }
      const att = await tx.vasWorkOrderAttachment.findFirst({
        where: { id: BigInt(attachmentId), workOrderId: order.id },
      })
      if (!att) throw new NotFoundException('附件不存在')
      if (att.uploadedBySide !== 'erp') {
        throw new ForbiddenException('不能删除客户提交的原始附件')
      }
      await tx.vasWorkOrderAttachment.delete({ where: { id: att.id } })
      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'erp',
        operatorId: actor.userId,
        operatorName: actorInfo.displayName,
        action: 'delete_attachment',
        fromStatus: 'processing',
        toStatus: 'processing',
        remark: `删除回传附件：${att.fileName}`,
      })
      return att.filePath
    })
    try {
      this.fileStore.remove(removedFilePath)
    } catch {
      // ignore missing disk file
    }
    return { ok: true }
  }

  async readAttachmentForErp(id: number, attachmentId: number, actor: ErpActor) {
    const order = await this.prisma.vasWorkOrder.findUnique({
      where: { id: BigInt(id) },
      select: { id: true, warehouseCode: true },
    })
    if (!order) throw new NotFoundException('工单不存在')
    await this.assertErpWarehouseAccess(order.warehouseCode, actor)
    return this.loadAttachmentBinary(order.id, attachmentId)
  }

  async complete(id: number, dto: CompleteWorkOrderDto, actor: ErpActor) {
    const actorInfo = await this.loadActorUser(actor.userId)

    const completedMeta = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrderById(tx, id)
      await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
      if (order.status !== 'processing') {
        throw new ConflictException(`当前工单状态为「${workOrderStatusLabel(order.status)}」，仅「处理中」工单可完成`)
      }

      const [attachments, items] = await Promise.all([
        tx.vasWorkOrderAttachment.findMany({ where: { workOrderId: order.id } }),
        tx.vasWorkOrderItem.findMany({ where: { workOrderId: order.id } }),
      ])

      const finalActualQty = dto.actualQty !== undefined ? dto.actualQty : order.actualQty
      const finalResultSummary = dto.resultSummary !== undefined ? dto.resultSummary?.trim() || null : order.resultSummary
      const finalCheckResult = dto.checkResult !== undefined ? dto.checkResult?.trim() || null : order.checkResult
      const finalDiffRemark = dto.diffRemark !== undefined ? dto.diffRemark?.trim() || null : order.diffRemark
      const photoCount = attachments.filter((a) => a.scene === 'result_photo').length
      const videoCount = attachments.filter((a) => a.scene === 'result_video').length

      validateCompletionByService({
        serviceType: order.serviceType as WorkOrderServiceType,
        actualQty: finalActualQty,
        resultSummary: finalResultSummary,
        checkResult: finalCheckResult,
        diffRemark: finalDiffRemark,
        photoCount,
        videoCount,
      })

      const nextPayload = this.mergeDurationPayload(order.servicePayload, dto.durationMinutes)
      const durationMinutes = Number((nextPayload as Record<string, unknown>)?.durationMinutes || 0) || null
      const skuCount = this.inferSkuCount(
        order.serviceType as WorkOrderServiceType,
        order.primarySku,
        nextPayload as Record<string, unknown>,
        items.map((it) => ({ sku: it.sku || undefined })),
      )

      // 关键规则：修改模板会影响尚未完成计费的工单，因此完成计费时刻按当前生效模板最新版本计费并固化快照
      const activeTemplate = await this.feeTemplates.resolveEffectiveTemplate(
        Number(order.customerId),
        order.warehouseCode,
        tx,
      )
      const priceResult = calculateWorkOrderFee(
        activeTemplate,
        {
          serviceType: order.serviceType as WorkOrderServiceType,
          applyQty: order.applyQty,
          actualQty: finalActualQty,
          skuCount,
          photoCount,
          durationMinutes,
          manualQuoteAmount: dto.manualQuoteAmount,
        },
        'complete',
      )

      if (String(priceResult.currency || '').trim().toUpperCase() !== WORK_ORDER_LEDGER_CURRENCY) {
        throw new BadRequestException(
          `当前客户账本仅支持 ${WORK_ORDER_LEDGER_CURRENCY}（人民币）结算，模板「${priceResult.templateName}」币种为 ${priceResult.currency}，请先将生效收费模板调整为 ${WORK_ORDER_LEDGER_CURRENCY} 后再完成计费`,
        )
      }

      const finalAmount = Number(priceResult.amount ?? 0)
      if (!(finalAmount > 0)) {
        throw new BadRequestException('计费金额必须大于 0，请核对收费模板单价或人工报价金额')
      }

      const chargeType = WORK_ORDER_CHARGE_TYPE_BY_SERVICE[order.serviceType as WorkOrderServiceType] || 'vas_other'
      const chargeDesc = `增值服务工单 ${order.workOrderNo} · ${priceResult.serviceLabel} · ${priceResult.formulaText}${dto.feeRemark?.trim() ? ` · ${dto.feeRemark.trim()}` : ''}`
      const charge = await this.billing.createCharge(
        {
          customerId: Number(order.customerId),
          chargeType,
          source: 'wms',
          description: chargeDesc.slice(0, 500),
          amount: finalAmount,
          quantity: Math.max(1, Math.round(priceResult.billableQty)),
          unitPrice: priceResult.unitPrice ?? finalAmount,
          bizRef: order.workOrderNo,
          sourceRef: order.workOrderNo,
          warehouseCode: order.warehouseCode,
          operationType: 'work_order_complete',
          idempotencyKey: `vas:${order.workOrderNo}`,
          calcBasis: {
            workOrderNo: order.workOrderNo,
            serviceType: order.serviceType,
            serviceLabel: priceResult.serviceLabel,
            applyQty: order.applyQty,
            actualQty: finalActualQty,
            billableQty: priceResult.billableQty,
            qtySource: priceResult.qtySource,
            billingMode: priceResult.billingMode,
            currency: priceResult.currency,
            isManualQuote: priceResult.isManualQuote,
          },
          ruleSnapshot: {
            templateId: priceResult.templateId,
            templateName: priceResult.templateName,
            templateVersion: priceResult.templateVersion,
            billingMode: priceResult.billingMode,
            unitPrice: priceResult.unitPrice,
            currency: priceResult.currency,
          },
        },
        tx,
        false,
      )

      await tx.vasWorkOrderFee.create({
        data: {
          workOrderId: order.id,
          workOrderNo: order.workOrderNo,
          customerId: order.customerId,
          warehouseCode: order.warehouseCode,
          serviceType: order.serviceType,
          templateId: BigInt(priceResult.templateId),
          templateName: priceResult.templateName,
          templateVersion: priceResult.templateVersion,
          billingMode: priceResult.billingMode,
          currency: priceResult.currency,
          unitPrice: priceResult.unitPrice != null ? new Prisma.Decimal(priceResult.unitPrice) : null,
          billableQty: new Prisma.Decimal(priceResult.billableQty),
          qtySource: priceResult.qtySource,
          amount: new Prisma.Decimal(finalAmount),
          isManualQuote: priceResult.isManualQuote,
          billingChargeId: charge.id ? BigInt(charge.id) : null,
          chargeNo: charge.chargeNo || null,
          remark: dto.feeRemark?.trim() || null,
          createdBy: BigInt(actor.userId),
        },
      })

      await tx.vasWorkOrder.update({
        where: { id: order.id },
        data: {
          status: 'completed',
          actualQty: finalActualQty,
          resultSummary: finalResultSummary,
          checkResult: finalCheckResult,
          diffRemark: finalDiffRemark,
          servicePayload: nextPayload as Prisma.InputJsonValue,
          finalCurrency: priceResult.currency,
          finalAmount: new Prisma.Decimal(finalAmount),
          templateId: BigInt(priceResult.templateId),
          templateName: priceResult.templateName,
          templateVersion: priceResult.templateVersion,
          completedAt: new Date(),
          completedBy: BigInt(actor.userId),
        },
      })

      if (items.length === 1 && finalActualQty != null) {
        await tx.vasWorkOrderItem.update({
          where: { id: items[0].id },
          data: { actualQty: finalActualQty },
        })
      }

      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'erp',
        operatorId: actor.userId,
        operatorName: actorInfo.displayName,
        action: 'complete',
        fromStatus: 'processing',
        toStatus: 'completed',
        remark: `完成处理并生成费用（模板「${priceResult.templateName}」v${priceResult.templateVersion}）：${priceResult.formulaText}，费用单号 ${charge.chargeNo}`,
        detail: {
          actualQty: finalActualQty,
          fee: priceResult,
          chargeId: charge.id ?? null,
          chargeNo: charge.chargeNo,
        },
      })

      await this.opLog.log(
        {
          operatorId: actor.userId,
          operatorName: actorInfo.displayName,
          module: 'work_order',
          action: 'work_order_complete',
          targetType: 'vas_work_order',
          targetId: order.workOrderNo,
          detail: {
            fromStatus: 'processing',
            toStatus: 'completed',
            finalAmount,
            currency: priceResult.currency,
            templateId: priceResult.templateId,
            templateVersion: priceResult.templateVersion,
            chargeNo: charge.chargeNo,
          },
        },
        tx,
      )

      return {
        customerId: Number(order.customerId),
        customerCode: order.omsCustomerCode,
        workOrderNo: order.workOrderNo,
        serviceType: order.serviceType,
        serviceLabel: priceResult.serviceLabel,
        finalAmount,
        finalCurrency: priceResult.currency,
        chargeNo: charge.chargeNo || null,
      }
    })

    const billingSynced = await this.billing.pushCustomerBillingToOms(completedMeta.customerId)

    void notifyOms('work_order.status', completedMeta.customerCode, {
      workOrderNo: completedMeta.workOrderNo,
      status: 'completed',
      serviceType: completedMeta.serviceType,
      serviceLabel: completedMeta.serviceLabel,
      finalAmount: completedMeta.finalAmount,
      finalCurrency: completedMeta.finalCurrency,
      chargeNo: completedMeta.chargeNo,
    })

    const detail = await this.detailForErp(id, actor)
    return {
      ...detail,
      syncPending: !billingSynced,
      warning: billingSynced
        ? undefined
        : '工单已完成并入账，但 OMS 账务同步暂未完成（已进入重试队列），请稍后在同步日志核对',
    }
  }

  async reject(id: number, dto: RejectWorkOrderDto, actor: ErpActor) {
    const reason = String(dto.reason || '').trim()
    if (!reason) throw new BadRequestException('驳回工单必须填写驳回原因')
    const actorInfo = await this.loadActorUser(actor.userId)

    const rejectedMeta = await this.prisma.$transaction(async (tx) => {
      const order = await this.lockOrderById(tx, id)
      await this.assertErpWarehouseAccess(order.warehouseCode, actor, actorInfo.warehouseCode)
      if (!['pending', 'processing'].includes(order.status)) {
        throw new ConflictException(`当前工单状态为「${workOrderStatusLabel(order.status)}」，无法驳回`)
      }
      await tx.vasWorkOrder.update({
        where: { id: order.id },
        data: {
          status: 'rejected',
          rejectReason: reason,
          assigneeId: order.assigneeId ?? BigInt(actor.userId),
          assigneeName: order.assigneeName || actorInfo.displayName,
        },
      })
      await this.appendLog(tx, {
        workOrderId: order.id,
        workOrderNo: order.workOrderNo,
        operatorSide: 'erp',
        operatorId: actor.userId,
        operatorName: actorInfo.displayName,
        action: 'reject',
        fromStatus: order.status,
        toStatus: 'rejected',
        remark: `驳回原因：${reason}`,
        detail: { reason },
      })
      await this.opLog.log(
        {
          operatorId: actor.userId,
          operatorName: actorInfo.displayName,
          module: 'work_order',
          action: 'work_order_reject',
          targetType: 'vas_work_order',
          targetId: order.workOrderNo,
          detail: { fromStatus: order.status, toStatus: 'rejected', reason },
        },
        tx,
      )
      return {
        customerCode: order.omsCustomerCode,
        workOrderNo: order.workOrderNo,
        serviceType: order.serviceType,
        serviceLabel: workOrderServiceLabel(order.serviceType),
      }
    })

    void notifyOms('work_order.status', rejectedMeta.customerCode, {
      workOrderNo: rejectedMeta.workOrderNo,
      status: 'rejected',
      serviceType: rejectedMeta.serviceType,
      serviceLabel: rejectedMeta.serviceLabel,
      rejectReason: reason,
    })

    return this.detailForErp(id, actor)
  }

  // ─────────────── Helpers ───────────────

  private async resolveBoundWarehouseCode(actor: ErpActor): Promise<string | null> {
    if (UNRESTRICTED_WAREHOUSE_ROLES.has(actor.roleCode)) return null
    const user = await this.prisma.sysUser.findUnique({
      where: { id: BigInt(actor.userId) },
      select: { warehouseCode: true },
    })
    return user?.warehouseCode?.trim() || null
  }

  private async assertErpWarehouseAccess(
    orderWarehouseCode: string,
    actor: ErpActor,
    preloadedWarehouseCode?: string | null,
  ) {
    if (UNRESTRICTED_WAREHOUSE_ROLES.has(actor.roleCode)) return
    const bound = preloadedWarehouseCode !== undefined
      ? preloadedWarehouseCode
      : await this.resolveBoundWarehouseCode(actor)
    if (bound && bound !== orderWarehouseCode) {
      throw new ForbiddenException(`您当前绑定仓库为 ${bound}，无权查看或操作仓库 ${orderWarehouseCode} 的工单`)
    }
  }

  private async loadActorUser(userId: number) {
    const user = await this.prisma.sysUser.findUnique({
      where: { id: BigInt(userId) },
      select: { id: true, username: true, realName: true, roleCode: true, warehouseCode: true },
    })
    if (!user) throw new ForbiddenException('当前操作用户不存在')
    return {
      ...user,
      displayName: user.realName || user.username,
      warehouseCode: user.warehouseCode?.trim() || null,
    }
  }

  private async lockOrderById(tx: Prisma.TransactionClient, id: number) {
    const rows = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM vas_work_order WHERE id = ${BigInt(id)} FOR UPDATE
    `
    if (!rows.length) throw new NotFoundException('工单不存在')
    const order = await tx.vasWorkOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('工单不存在')
    return order
  }

  private async requireCustomerByCode(customerCode: string) {
    const code = String(customerCode || '').trim().toUpperCase()
    if (!code) throw new BadRequestException('缺少客户编码')
    const customer = await this.prisma.customer.findUnique({ where: { customerCode: code } })
    if (!customer) throw new NotFoundException(`客户 ${code} 不存在`)
    return customer
  }

  private buildListWhere(q: WorkOrderQueryDto): Prisma.VasWorkOrderWhereInput {
    const where: Prisma.VasWorkOrderWhereInput = {}
    if (q.workOrderNo?.trim()) where.workOrderNo = { contains: q.workOrderNo.trim() }
    if (q.serviceType?.trim()) where.serviceType = q.serviceType.trim()
    if (q.status?.trim()) where.status = q.status.trim()
    if (q.warehouseCode?.trim()) where.warehouseCode = q.warehouseCode.trim()
    if (q.customerCode?.trim()) where.omsCustomerCode = q.customerCode.trim().toUpperCase()
    if (q.customerId) where.customerId = BigInt(q.customerId)
    if (q.refOrSku?.trim()) {
      const token = q.refOrSku.trim()
      where.OR = [
        { refNo: { contains: token } },
        { primarySku: { contains: token } },
        { boxNo: { contains: token } },
        { items: { some: { OR: [{ sku: { contains: token } }, { boxNo: { contains: token } }, { locationCode: { contains: token } }] } } },
      ]
    }
    if (q.keyword?.trim()) {
      const kw = q.keyword.trim()
      const kwOr: Prisma.VasWorkOrderWhereInput[] = [
        { workOrderNo: { contains: kw } },
        { refNo: { contains: kw } },
        { primarySku: { contains: kw } },
        { boxNo: { contains: kw } },
        { omsCustomerCode: { contains: kw } },
        { items: { some: { OR: [{ sku: { contains: kw } }, { boxNo: { contains: kw } }, { locationCode: { contains: kw } }] } } },
      ]
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: kwOr }]
        delete where.OR
      } else {
        where.OR = kwOr
      }
    }
    if (q.dateFrom || q.dateTo) {
      const isoDateRe = /^\d{4}-\d{2}-\d{2}$/
      where.createdAt = {}
      if (q.dateFrom) {
        const from = String(q.dateFrom).trim()
        if (!isoDateRe.test(from)) throw new BadRequestException('请填写有效的开始日期')
        const parsed = new Date(`${from}T00:00:00.000+08:00`)
        if (Number.isNaN(parsed.getTime())) throw new BadRequestException('请填写有效的开始日期')
        where.createdAt.gte = parsed
      }
      if (q.dateTo) {
        const to = String(q.dateTo).trim()
        if (!isoDateRe.test(to)) throw new BadRequestException('请填写有效的结束日期')
        const parsed = new Date(`${to}T23:59:59.999+08:00`)
        if (Number.isNaN(parsed.getTime())) throw new BadRequestException('请填写有效的结束日期')
        where.createdAt.lte = parsed
      }
    }
    return where
  }

  private async runListQuery(where: Prisma.VasWorkOrderWhereInput, q: WorkOrderQueryDto) {
    const { page, pageSize } = getPagination(q)
    const [rows, total] = await Promise.all([
      this.prisma.vasWorkOrder.findMany({
        where,
        include: {
          items: { orderBy: { id: 'asc' }, take: 5 },
          _count: { select: { attachments: true, fees: true } },
        },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { id: 'desc' },
      }),
      this.prisma.vasWorkOrder.count({ where }),
    ])

    const customerIds = [...new Set(rows.map((r) => r.customerId))]
    const warehouseCodes = [...new Set(rows.map((r) => r.warehouseCode))]
    const [customers, warehouses] = await Promise.all([
      customerIds.length
        ? this.prisma.customer.findMany({
            where: { id: { in: customerIds } },
            select: { id: true, customerCode: true, customerName: true },
          })
        : [],
      warehouseCodes.length
        ? this.prisma.warehouse.findMany({
            where: { warehouseCode: { in: warehouseCodes } },
            select: { warehouseCode: true, warehouseName: true },
          })
        : [],
    ])
    const customerMap = new Map<number, { customerCode: string; customerName: string }>(
      customers.map((c) => [Number(c.id), c] as const),
    )
    const warehouseMap = new Map<string, { warehouseCode: string; warehouseName: string }>(
      warehouses.map((w) => [w.warehouseCode, w] as const),
    )

    return {
      items: rows.map((row) => this.presentSummary(row, customerMap, warehouseMap)),
      total,
      page,
      pageSize,
    }
  }

  private buildRelatedObjectSummary(row: any): string {
    const parts: string[] = []
    if (row.refNo) parts.push(`关联单:${row.refNo}`)
    if (row.primarySku) parts.push(`SKU:${row.primarySku}`)
    if (row.boxNo) parts.push(`箱号:${row.boxNo}`)
    const payload = (row.servicePayload || {}) as Record<string, unknown>
    if (row.serviceType === 'stocktake') {
      const scope = String(payload.stocktakeScope || '')
      if (scope === 'warehouse') parts.push('整仓盘点')
      else if (scope === 'location' && payload.locationCodes) parts.push(`库位:${payload.locationCodes}`)
      else if (scope === 'sku' && payload.skuList) parts.push(`SKU:${payload.skuList}`)
    }
    return parts.join(' / ') || '—'
  }

  private presentSummary(
    row: any,
    customerMap: Map<number, { customerCode: string; customerName: string }>,
    warehouseMap: Map<string, { warehouseCode: string; warehouseName: string }>,
  ) {
    const customer = customerMap.get(Number(row.customerId))
    const wh = warehouseMap.get(row.warehouseCode)
    return {
      id: Number(row.id),
      workOrderNo: row.workOrderNo,
      customerId: Number(row.customerId),
      customerCode: row.omsCustomerCode,
      customerName: readableDisplayText(customer?.customerName, row.omsCustomerCode),
      warehouseCode: row.warehouseCode,
      warehouseName: wh?.warehouseName || row.warehouseCode,
      serviceType: row.serviceType,
      serviceLabel: workOrderServiceLabel(row.serviceType),
      status: row.status,
      statusLabel: workOrderStatusLabel(row.status),
      refType: row.refType || null,
      refNo: row.refNo || null,
      primarySku: row.primarySku || null,
      boxNo: row.boxNo || null,
      relatedObject: this.buildRelatedObjectSummary(row),
      applyQty: row.applyQty,
      actualQty: row.actualQty,
      assigneeId: row.assigneeId ? Number(row.assigneeId) : null,
      assigneeName: row.assigneeName || null,
      estimatedCurrency: row.estimatedCurrency,
      estimatedAmount: row.estimatedAmount != null ? Number(row.estimatedAmount) : null,
      estimatedIsManualQuote: Boolean(row.estimatedIsManualQuote),
      finalCurrency: row.finalCurrency || null,
      finalAmount: row.finalAmount != null ? Number(row.finalAmount) : null,
      templateVersion: row.templateVersion ?? null,
      attachmentCount: row._count?.attachments ?? 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      completedAt: row.completedAt,
    }
  }

  private async presentDetail(order: any, includeLivePricingPreview: boolean) {
    const [customer, wh] = await Promise.all([
      this.prisma.customer.findUnique({
        where: { id: order.customerId },
        select: { customerCode: true, customerName: true },
      }),
      this.prisma.warehouse.findUnique({
        where: { warehouseCode: order.warehouseCode },
        select: { warehouseCode: true, warehouseName: true },
      }),
    ])

    let livePricingPreview: (WorkOrderPriceResult & { error?: string }) | { error: string } | null = null
    if (includeLivePricingPreview && ['pending', 'processing'].includes(order.status)) {
      try {
        const tpl = await this.feeTemplates.resolveEffectiveTemplate(Number(order.customerId), order.warehouseCode)
        const photoCount = (order.attachments || []).filter((a: any) => a.scene === 'result_photo').length
        const payload = (order.servicePayload || {}) as Record<string, unknown>
        const skuCount = this.inferSkuCount(
          order.serviceType as WorkOrderServiceType,
          order.primarySku,
          payload,
          order.items,
        )
        livePricingPreview = calculateWorkOrderFee(
          tpl,
          {
            serviceType: order.serviceType as WorkOrderServiceType,
            applyQty: order.applyQty,
            actualQty: order.actualQty,
            skuCount,
            photoCount,
            durationMinutes: Number(payload.durationMinutes || 0) || null,
          },
          'estimate',
        )
      } catch (err) {
        livePricingPreview = { error: err instanceof Error ? err.message : '当前无可用收费模板' }
      }
    }

    return {
      id: Number(order.id),
      workOrderNo: order.workOrderNo,
      customerId: Number(order.customerId),
      customerCode: order.omsCustomerCode,
      customerName: readableDisplayText(customer?.customerName, order.omsCustomerCode),
      warehouseCode: order.warehouseCode,
      warehouseName: wh?.warehouseName || order.warehouseCode,
      serviceType: order.serviceType,
      serviceLabel: workOrderServiceLabel(order.serviceType),
      status: order.status,
      statusLabel: workOrderStatusLabel(order.status),
      readOnly: ['completed', 'rejected', 'cancelled'].includes(order.status),
      refType: order.refType || null,
      refNo: order.refNo || null,
      primarySku: order.primarySku || null,
      boxNo: order.boxNo || null,
      relatedObject: this.buildRelatedObjectSummary(order),
      applyQty: order.applyQty,
      actualQty: order.actualQty,
      servicePayload: order.servicePayload || {},
      customerRemark: order.customerRemark || '',
      assigneeId: order.assigneeId ? Number(order.assigneeId) : null,
      assigneeName: order.assigneeName || null,
      claimedAt: order.claimedAt,
      resultSummary: order.resultSummary || '',
      checkResult: order.checkResult || '',
      diffRemark: order.diffRemark || '',
      rejectReason: order.rejectReason || '',
      estimatedCurrency: order.estimatedCurrency,
      estimatedAmount: order.estimatedAmount != null ? Number(order.estimatedAmount) : null,
      estimatedIsManualQuote: Boolean(order.estimatedIsManualQuote),
      estimatedPricingSnapshot: order.estimatedPricingSnapshot || null,
      finalCurrency: order.finalCurrency || null,
      finalAmount: order.finalAmount != null ? Number(order.finalAmount) : null,
      templateId: order.templateId ? Number(order.templateId) : null,
      templateName: order.templateName || null,
      templateVersion: order.templateVersion ?? null,
      completedAt: order.completedAt,
      cancelledAt: order.cancelledAt,
      createdByOmsUser: order.createdByOmsUser || null,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      livePricingPreview,
      items: (order.items || []).map((it: any) => ({
        id: Number(it.id),
        sku: it.sku || null,
        productName: it.productName || null,
        locationCode: it.locationCode || null,
        boxNo: it.boxNo || null,
        applyQty: it.applyQty,
        actualQty: it.actualQty,
        remark: it.remark || '',
      })),
      attachments: (order.attachments || []).map((att: any) => this.presentAttachment(att)),
      fees: (order.fees || []).map((f: any) => ({
        id: Number(f.id),
        workOrderNo: f.workOrderNo,
        serviceType: f.serviceType,
        serviceLabel: workOrderServiceLabel(f.serviceType),
        templateId: f.templateId ? Number(f.templateId) : null,
        templateName: f.templateName || null,
        templateVersion: f.templateVersion ?? null,
        billingMode: f.billingMode,
        billingModeLabel: workOrderBillingModeLabel(f.billingMode),
        currency: f.currency,
        unitPrice: f.unitPrice != null ? Number(f.unitPrice) : null,
        billableQty: Number(f.billableQty),
        qtySource: f.qtySource,
        amount: Number(f.amount),
        isManualQuote: Boolean(f.isManualQuote),
        billingChargeId: f.billingChargeId ? Number(f.billingChargeId) : null,
        chargeNo: f.chargeNo || null,
        remark: f.remark || '',
        createdAt: f.createdAt,
      })),
      logs: (order.logs || []).map((l: any) => ({
        id: Number(l.id),
        operatorSide: l.operatorSide,
        operatorId: l.operatorId ? Number(l.operatorId) : null,
        operatorName: l.operatorName,
        action: l.action,
        actionLabel: LOG_ACTION_LABELS[l.action] || l.action,
        fromStatus: l.fromStatus || null,
        fromStatusLabel: l.fromStatus ? workOrderStatusLabel(l.fromStatus) : '—',
        toStatus: l.toStatus || null,
        toStatusLabel: l.toStatus ? workOrderStatusLabel(l.toStatus) : '—',
        remark: l.remark || '',
        detail: l.detail || null,
        createdAt: l.createdAt,
      })),
    }
  }

  private presentAttachment(att: any) {
    return {
      id: Number(att.id),
      scene: att.scene,
      fileName: att.fileName,
      mimeType: att.mimeType,
      fileSize: att.fileSize,
      uploadedBySide: att.uploadedBySide,
      uploadedByName: att.uploadedByName || null,
      createdAt: att.createdAt,
    }
  }

  private validateUploadedFile(scene: string, file?: UploadedFileLike) {
    if (!file || !file.buffer || file.size <= 0) {
      throw new BadRequestException('请选择要上传的文件')
    }
    const mime = String(file.mimetype || '').toLowerCase()
    const ext = path.extname(String(file.originalname || '')).toLowerCase()

    if (scene === 'result_photo') {
      if (!IMAGE_MIMES.has(mime) && !['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) {
        throw new BadRequestException('照片仅支持 JPG / PNG / WEBP / GIF 图片格式')
      }
      if (file.size > WORK_ORDER_IMAGE_MAX_BYTES) {
        throw new BadRequestException('单张图片大小不能超过 5MB')
      }
      return
    }

    if (scene === 'result_video') {
      if (!VIDEO_MIMES.has(mime) && !['.mp4', '.mov', '.webm', '.avi', '.mkv'].includes(ext)) {
        throw new BadRequestException('视频仅支持 MP4 / MOV / WEBM / AVI / MKV 格式')
      }
      if (file.size > WORK_ORDER_VIDEO_MAX_BYTES) {
        throw new BadRequestException('单个视频大小不能超过 50MB')
      }
      return
    }

    if (!GENERAL_ALLOWED_EXTS.has(ext) && !IMAGE_MIMES.has(mime) && mime !== 'application/pdf') {
      throw new BadRequestException('不支持的附件格式（支持图片、PDF、Office、CSV、TXT、ZIP）')
    }
    if (file.size > WORK_ORDER_GENERAL_FILE_MAX_BYTES) {
      throw new BadRequestException('单个附件大小不能超过 5MB')
    }
  }

  private storeAttachmentFile(workOrderNo: string, scene: string, file: UploadedFileLike) {
    const decodedName = decodeMultipartFilename(file.originalname)
    const displayName = path.basename(decodedName).slice(0, 180) || 'attachment'
    const ext = path.extname(displayName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12)
    const diskName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${scene}${ext}`
    const { relativePath } = this.fileStore.write(`work-orders/${workOrderNo}`, diskName, file.buffer)
    return { displayName, relativePath }
  }

  private async loadAttachmentBinary(workOrderId: bigint, attachmentId: number) {
    const att = await this.prisma.vasWorkOrderAttachment.findFirst({
      where: { id: BigInt(attachmentId), workOrderId },
    })
    if (!att) throw new NotFoundException('附件不存在')
    const content = this.fileStore.read(att.filePath)
    return {
      fileName: att.fileName,
      mimeType: att.mimeType || 'application/octet-stream',
      content,
    }
  }

  private inferSkuCount(
    serviceType: WorkOrderServiceType,
    primarySku: string | null | undefined,
    payload: Record<string, unknown>,
    items?: { sku?: string | null }[],
  ): number {
    const skuSet = new Set<string>()
    if (primarySku?.trim()) skuSet.add(primarySku.trim().toUpperCase())
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item.sku?.trim()) skuSet.add(item.sku.trim().toUpperCase())
      }
    }
    if (serviceType === 'stocktake' && typeof payload.skuList === 'string') {
      for (const token of payload.skuList.split(/[\s,，;；\n]+/)) {
        if (token.trim()) skuSet.add(token.trim().toUpperCase())
      }
    }
    return skuSet.size
  }

  private buildOrderItems(
    serviceType: WorkOrderServiceType,
    sku: string | null,
    boxNo: string | null,
    applyQty: number,
    payload: Record<string, unknown>,
    explicitItems?: CreateOmsWorkOrderDto['items'],
  ) {
    if (explicitItems?.length) {
      return explicitItems.map((it) => ({
        sku: it.sku?.trim() || null,
        productName: it.productName?.trim() || null,
        locationCode: it.locationCode?.trim() || null,
        boxNo: it.boxNo?.trim() || null,
        applyQty: Math.max(1, Math.floor(Number(it.applyQty || 1))),
        remark: it.remark?.trim() || null,
      }))
    }
    if (serviceType === 'stocktake') {
      const scope = String(payload.stocktakeScope || '')
      if (scope === 'location' && typeof payload.locationCodes === 'string') {
        return payload.locationCodes
          .split(/[\s,，;；\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((locationCode) => ({ sku: null, productName: null, locationCode, boxNo: null, applyQty: 1, remark: null }))
      }
      if (scope === 'sku' && typeof payload.skuList === 'string') {
        return payload.skuList
          .split(/[\s,，;；\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => ({ sku: s, productName: null, locationCode: null, boxNo: null, applyQty: 1, remark: null }))
      }
    }
    if (sku || boxNo) {
      return [{ sku, productName: String(payload.productName || '').trim() || null, locationCode: null, boxNo, applyQty, remark: null }]
    }
    return []
  }

  private mergeDurationPayload(existing: unknown, durationMinutes?: number | null) {
    const base = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {}
    if (durationMinutes !== undefined && durationMinutes !== null) {
      base.durationMinutes = durationMinutes
    }
    return base
  }

  private async appendLog(
    tx: Prisma.TransactionClient,
    input: {
      workOrderId: bigint
      workOrderNo: string
      operatorSide: 'oms' | 'erp'
      operatorId?: number
      operatorName: string
      action: string
      fromStatus: string | null
      toStatus: string | null
      remark?: string
      detail?: Record<string, unknown>
    },
  ) {
    return tx.vasWorkOrderLog.create({
      data: {
        workOrderId: input.workOrderId,
        workOrderNo: input.workOrderNo,
        operatorSide: input.operatorSide,
        operatorId: input.operatorId ? BigInt(input.operatorId) : null,
        operatorName: input.operatorName,
        action: input.action,
        fromStatus: input.fromStatus,
        toStatus: input.toStatus,
        remark: input.remark || null,
        detail: input.detail ? (input.detail as Prisma.InputJsonValue) : undefined,
      },
    })
  }
}
