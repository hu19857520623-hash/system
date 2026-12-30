import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { Prisma } from '@prisma/client'
import {
  WORK_ORDER_BILLING_MODES,
  WORK_ORDER_CURRENCIES,
  WORK_ORDER_LEDGER_CURRENCY,
  WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES,
  WORK_ORDER_SERVICE_TYPES,
  workOrderBillingModeLabel,
  workOrderServiceLabel,
} from '@erp/shared/work-orders'
import { PrismaService } from '../../common/prisma/prisma.service'
import { getPagination } from '../../common/dto/pagination.dto'
import { OperationLogService } from '../operation-log/operation-log.service'
import {
  FeeTemplateQueryDto,
  UpdateFeeTemplateStatusDto,
  UpsertFeeTemplateDto,
} from './dto/work-order.dto'
import {
  pickEffectiveTemplate,
  validateTemplateItems,
  type TemplateLike,
} from './work-order-pricing.util'

@Injectable()
export class WorkOrderFeeTemplateService {
  constructor(
    private prisma: PrismaService,
    private opLog: OperationLogService,
  ) {}

  async options(customerKeyword?: string) {
    const kw = String(customerKeyword || '').trim()
    const [warehouses, customers] = await Promise.all([
      this.prisma.warehouse.findMany({
        where: { status: 1 },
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
    ])
    return {
      warehouses,
      customers: customers.map((c) => ({
        id: Number(c.id),
        customerCode: c.customerCode,
        customerName: c.customerName,
        label: `${c.customerCode} ${c.customerName}`.trim(),
      })),
      serviceTypes: WORK_ORDER_SERVICE_TYPES,
      billingModes: WORK_ORDER_BILLING_MODES,
      allowedBillingModesByService: WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES,
      currencies: WORK_ORDER_CURRENCIES,
    }
  }

  async list(q: FeeTemplateQueryDto) {
    const { page, pageSize } = getPagination(q)
    const where: Prisma.VasFeeTemplateWhereInput = {}
    if (q.warehouseCode?.trim()) where.warehouseCode = q.warehouseCode.trim()
    if (q.status?.trim()) where.status = q.status.trim()
    if (q.customerScope === 'all_customers') {
      where.customerId = null
    } else if (q.customerId) {
      where.customerId = BigInt(q.customerId)
    }
    if (q.keyword?.trim()) {
      const kw = q.keyword.trim()
      where.OR = [
        { templateName: { contains: kw } },
        { warehouseCode: { contains: kw } },
        { remark: { contains: kw } },
      ]
    }

    const [rows, total] = await Promise.all([
      this.prisma.vasFeeTemplate.findMany({
        where,
        include: { items: { orderBy: { id: 'asc' } } },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: [{ status: 'asc' }, { id: 'desc' }],
      }),
      this.prisma.vasFeeTemplate.count({ where }),
    ])

    const [customerMap, warehouseMap] = await this.loadLookupMaps(
      rows.map((r) => (r.customerId != null ? Number(r.customerId) : null)),
      rows.map((r) => r.warehouseCode),
    )

    return {
      items: rows.map((r) => this.present(r, customerMap, warehouseMap)),
      total,
      page,
      pageSize,
    }
  }

  async detail(id: number) {
    const row = await this.prisma.vasFeeTemplate.findUnique({
      where: { id: BigInt(id) },
      include: { items: { orderBy: { id: 'asc' } } },
    })
    if (!row) throw new NotFoundException('工单收费模板不存在')
    const [customerMap, warehouseMap] = await this.loadLookupMaps(
      [row.customerId != null ? Number(row.customerId) : null],
      [row.warehouseCode],
    )
    return this.present(row, customerMap, warehouseMap)
  }

  async create(dto: UpsertFeeTemplateDto, userId?: number) {
    const normalized = await this.normalizeAndValidateUpsert(dto)
    const created = await this.prisma.$transaction(async (tx) => {
      if (normalized.status === 'active') {
        await this.assertNoActiveConflict(tx, normalized.customerId, normalized.warehouseCode)
      }
      const row = await tx.vasFeeTemplate.create({
        data: {
          templateName: normalized.templateName,
          customerId: normalized.customerId != null ? BigInt(normalized.customerId) : null,
          warehouseCode: normalized.warehouseCode,
          currency: normalized.currency,
          effectiveAt: normalized.effectiveAt,
          status: normalized.status,
          version: 1,
          remark: normalized.remark,
          createdBy: userId ? BigInt(userId) : null,
          updatedBy: userId ? BigInt(userId) : null,
          items: {
            create: normalized.items.map((item) => ({
              serviceType: item.serviceType,
              enabled: item.enabled,
              billingMode: item.billingMode,
              unitPrice: item.unitPrice != null ? new Prisma.Decimal(item.unitPrice) : null,
              remark: item.remark,
            })),
          },
        },
      })
      await this.opLog.log(
        {
          operatorId: userId,
          module: 'work_order_fee_template',
          action: 'work_order_fee_template_create',
          targetType: 'vas_fee_template',
          targetId: Number(row.id),
          detail: {
            templateName: normalized.templateName,
            customerId: normalized.customerId,
            warehouseCode: normalized.warehouseCode,
            currency: normalized.currency,
            status: normalized.status,
            version: 1,
          },
        },
        tx,
      )
      return row
    })
    return this.detail(Number(created.id))
  }

  async update(id: number, dto: UpsertFeeTemplateDto, userId?: number) {
    const normalized = await this.normalizeAndValidateUpsert(dto)
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.vasFeeTemplate.findUnique({ where: { id: BigInt(id) } })
      if (!existing) throw new NotFoundException('工单收费模板不存在')
      if (normalized.status === 'active') {
        await this.assertNoActiveConflict(tx, normalized.customerId, normalized.warehouseCode, id)
      }
      const nextVersion = existing.version + 1
      await tx.vasFeeTemplateItem.deleteMany({ where: { templateId: existing.id } })
      await tx.vasFeeTemplate.update({
        where: { id: existing.id },
        data: {
          templateName: normalized.templateName,
          customerId: normalized.customerId != null ? BigInt(normalized.customerId) : null,
          warehouseCode: normalized.warehouseCode,
          currency: normalized.currency,
          effectiveAt: normalized.effectiveAt,
          status: normalized.status,
          version: nextVersion,
          remark: normalized.remark,
          updatedBy: userId ? BigInt(userId) : null,
          items: {
            create: normalized.items.map((item) => ({
              serviceType: item.serviceType,
              enabled: item.enabled,
              billingMode: item.billingMode,
              unitPrice: item.unitPrice != null ? new Prisma.Decimal(item.unitPrice) : null,
              remark: item.remark,
            })),
          },
        },
      })
      await this.opLog.log(
        {
          operatorId: userId,
          module: 'work_order_fee_template',
          action: 'work_order_fee_template_update',
          targetType: 'vas_fee_template',
          targetId: id,
          detail: {
            templateName: normalized.templateName,
            customerId: normalized.customerId,
            warehouseCode: normalized.warehouseCode,
            currency: normalized.currency,
            fromStatus: existing.status,
            toStatus: normalized.status,
            fromVersion: existing.version,
            toVersion: nextVersion,
          },
        },
        tx,
      )
    })
    return this.detail(id)
  }

  async updateStatus(id: number, dto: UpdateFeeTemplateStatusDto, userId?: number) {
    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.vasFeeTemplate.findUnique({ where: { id: BigInt(id) } })
      if (!existing) throw new NotFoundException('工单收费模板不存在')
      if (existing.status === dto.status) return
      if (dto.status === 'active') {
        await this.assertNoActiveConflict(
          tx,
          existing.customerId != null ? Number(existing.customerId) : null,
          existing.warehouseCode,
          id,
        )
      }
      await tx.vasFeeTemplate.update({
        where: { id: existing.id },
        data: {
          status: dto.status,
          updatedBy: userId ? BigInt(userId) : null,
        },
      })
      await this.opLog.log(
        {
          operatorId: userId,
          module: 'work_order_fee_template',
          action: 'work_order_fee_template_status',
          targetType: 'vas_fee_template',
          targetId: id,
          detail: {
            templateName: existing.templateName,
            fromStatus: existing.status,
            toStatus: dto.status,
            version: existing.version,
          },
        },
        tx,
      )
    })
    return this.detail(id)
  }

  async resolveEffectiveTemplate(
    customerId: number,
    warehouseCode: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
    now = new Date(),
  ): Promise<TemplateLike | null> {
    const wh = String(warehouseCode || '').trim()
    if (!wh) return null
    const rows = await db.vasFeeTemplate.findMany({
      where: {
        warehouseCode: wh,
        status: 'active',
        OR: [{ customerId: BigInt(customerId) }, { customerId: null }],
      },
      include: { items: true },
    })
    const candidates: TemplateLike[] = rows.map((row) => ({
      id: Number(row.id),
      templateName: row.templateName,
      customerId: row.customerId != null ? Number(row.customerId) : null,
      warehouseCode: row.warehouseCode,
      currency: row.currency,
      effectiveAt: row.effectiveAt,
      status: row.status,
      version: row.version,
      items: row.items.map((item) => ({
        serviceType: item.serviceType,
        enabled: item.enabled,
        billingMode: item.billingMode,
        unitPrice: item.unitPrice != null ? Number(item.unitPrice) : null,
        remark: item.remark,
      })),
    }))
    return pickEffectiveTemplate(candidates, customerId, wh, now)
  }

  private async normalizeAndValidateUpsert(dto: UpsertFeeTemplateDto) {
    const templateName = String(dto.templateName || '').trim()
    if (!templateName) throw new BadRequestException('请填写模板名称')
    const warehouseCode = String(dto.warehouseCode || '').trim()
    if (!warehouseCode) throw new BadRequestException('请选择适用仓库')
    const warehouse = await this.prisma.warehouse.findUnique({ where: { warehouseCode } })
    if (!warehouse) throw new BadRequestException(`适用仓库 ${warehouseCode} 不存在`)

    const customerId = dto.customerId ? Number(dto.customerId) : null
    if (customerId != null) {
      const customer = await this.prisma.customer.findUnique({ where: { id: BigInt(customerId) } })
      if (!customer) throw new BadRequestException('指定的适用客户不存在')
    }

    const currency = String(dto.currency || WORK_ORDER_LEDGER_CURRENCY).trim().toUpperCase()
    if (currency !== WORK_ORDER_LEDGER_CURRENCY) {
      throw new BadRequestException('当前客户账本仅支持 CNY（人民币）结算，工单收费模板币种请使用 CNY')
    }

    const effectiveAt = new Date(dto.effectiveAt)
    if (!dto.effectiveAt || Number.isNaN(effectiveAt.getTime())) {
      throw new BadRequestException('请填写有效的生效时间')
    }

    validateTemplateItems(dto.items)

    return {
      templateName,
      customerId,
      warehouseCode,
      currency,
      effectiveAt,
      status: (dto.status || 'active') as 'active' | 'disabled',
      remark: dto.remark?.trim() || null,
      items: dto.items.map((item) => ({
        serviceType: item.serviceType,
        enabled: Boolean(item.enabled),
        billingMode: item.billingMode,
        unitPrice: item.billingMode === 'manual_quote' ? null : item.unitPrice != null ? Number(item.unitPrice) : null,
        remark: item.remark?.trim() || null,
      })),
    }
  }

  private async assertNoActiveConflict(
    tx: Prisma.TransactionClient,
    customerId: number | null,
    warehouseCode: string,
    excludeId?: number,
  ) {
    const conflict = await tx.vasFeeTemplate.findFirst({
      where: {
        warehouseCode,
        status: 'active',
        customerId: customerId != null ? BigInt(customerId) : null,
        ...(excludeId ? { id: { not: BigInt(excludeId) } } : {}),
      },
      select: { id: true, templateName: true },
    })
    if (conflict) {
      const scopeLabel = customerId != null ? '该客户' : '全部客户'
      throw new ConflictException(
        `${scopeLabel}在仓库 ${warehouseCode} 已存在启用中的收费模板「${conflict.templateName}」，同一客户同一仓库同时只能启用一个模板，请先停用原模板`,
      )
    }
  }

  private async loadLookupMaps(customerIds: (number | null)[], warehouseCodes: string[]) {
    const uniqueCustomers = [...new Set(customerIds.filter((id): id is number => id != null))]
    const uniqueWarehouses = [...new Set(warehouseCodes.filter(Boolean))]
    const [customers, warehouses] = await Promise.all([
      uniqueCustomers.length
        ? this.prisma.customer.findMany({
            where: { id: { in: uniqueCustomers.map((id) => BigInt(id)) } },
            select: { id: true, customerCode: true, customerName: true },
          })
        : [],
      uniqueWarehouses.length
        ? this.prisma.warehouse.findMany({
            where: { warehouseCode: { in: uniqueWarehouses } },
            select: { warehouseCode: true, warehouseName: true },
          })
        : [],
    ])
    return [
      new Map<number, { customerCode: string; customerName: string }>(
        customers.map((c) => [Number(c.id), c] as const),
      ),
      new Map<string, { warehouseCode: string; warehouseName: string }>(
        warehouses.map((w) => [w.warehouseCode, w] as const),
      ),
    ] as const
  }

  private present(
    row: any,
    customerMap: Map<number, { customerCode: string; customerName: string }>,
    warehouseMap: Map<string, { warehouseCode: string; warehouseName: string }>,
  ) {
    const customerId = row.customerId != null ? Number(row.customerId) : null
    const customer = customerId != null ? customerMap.get(customerId) : null
    const wh = warehouseMap.get(row.warehouseCode)
    return {
      id: Number(row.id),
      templateName: row.templateName,
      customerId,
      customerCode: customer?.customerCode || null,
      customerName: customer?.customerName || null,
      customerScopeLabel: customer ? `${customer.customerCode} ${customer.customerName}`.trim() : '全部客户',
      warehouseCode: row.warehouseCode,
      warehouseName: wh?.warehouseName || row.warehouseCode,
      currency: row.currency,
      effectiveAt: row.effectiveAt,
      status: row.status,
      statusLabel: row.status === 'active' ? '启用' : '停用',
      version: row.version,
      remark: row.remark || '',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      items: (row.items || []).map((item: any) => ({
        id: Number(item.id),
        serviceType: item.serviceType,
        serviceLabel: workOrderServiceLabel(item.serviceType),
        enabled: Boolean(item.enabled),
        billingMode: item.billingMode,
        billingModeLabel: workOrderBillingModeLabel(item.billingMode),
        unitPrice: item.unitPrice != null ? Number(item.unitPrice) : null,
        remark: item.remark || '',
      })),
    }
  }
}
