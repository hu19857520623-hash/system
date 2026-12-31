import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import {
  DEFAULT_PRICE_TEMPLATES,
  DEFAULT_REGION_DISPATCH_RULES,
  DEFAULT_SHIPPING_REGION_CODES,
  DEFAULT_STORAGE_TEMPLATE,
  computeAuthoritativeOutboundPreDeduct,
  normalizePriceTemplate,
  normalizeRegionDispatchRules,
  resolveCustomerPriceTemplateBindings,
  syncPriceTemplateRegions,
  type PriceTemplate,
  type PriceTemplateByRegion,
  type RegionDispatchRule,
  type SkuDimensions,
  type StorageRentTemplate,
} from '@erp/shared/outbound-pricing'
import { PrismaService } from '../../common/prisma/prisma.service'
import { OperationLogService } from '../operation-log/operation-log.service'

export type OutboundPricingBundle = {
  priceTemplates: PriceTemplate[]
  storageTemplate: StorageRentTemplate
  regionDispatchRules: RegionDispatchRule[]
}

function todayDateStr(): string {
  return new Date().toISOString().slice(0, 10)
}

function parseJsonField<T>(val: unknown, fallback: T): T {
  if (val == null) return fallback
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T
    } catch {
      return fallback
    }
  }
  return val as T
}

function sortOrderForCode(code: string, idx: number): number {
  const c = code.toLowerCase().trim()
  if (c === 'jhb') return 1
  if (c === 'cpt') return 2
  if (c === 'dbn') return 3
  return 10 + idx
}

@Injectable()
export class OutboundPricingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opLog: OperationLogService,
  ) {}

  async getBundle(): Promise<OutboundPricingBundle> {
    const [ptRows, stRows, rdRows] = await Promise.all([
      this.prisma.erpOutboundPriceTemplate.findMany({ orderBy: { id: 'asc' } }),
      this.prisma.erpStorageRentTemplate.findMany({ orderBy: { id: 'asc' } }),
      this.prisma.erpRegionDispatchRule.findMany({ orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
    ])

    const regionDispatchRules: RegionDispatchRule[] = rdRows.length
      ? normalizeRegionDispatchRules(
          rdRows.map((r) => ({
            id: r.id,
            code: r.code,
            label: r.label,
            shippingMethod: r.shippingMethod,
            enabled: r.enabled,
            remark: r.remark ?? undefined,
          })),
        )
      : [...DEFAULT_REGION_DISPATCH_RULES]

    const priceTemplates: PriceTemplate[] = ptRows.length
      ? ptRows.map((row) =>
          normalizePriceTemplate({
            id: row.id,
            name: row.name,
            regionCode: row.regionCode,
            warehouseId: row.warehouseId,
            status: row.status === 'draft' ? 'draft' : 'active',
            handling: parseJsonField(row.handling, DEFAULT_PRICE_TEMPLATES[0].handling),
            shippingByRegion: parseJsonField(
              row.shippingByRegion,
              DEFAULT_PRICE_TEMPLATES[0].shippingByRegion,
            ),
            pickupByRegion: parseJsonField(
              row.pickupByRegion,
              DEFAULT_PRICE_TEMPLATES[0].pickupByRegion,
            ),
            packaging: parseJsonField((row as any).packaging, DEFAULT_PRICE_TEMPLATES[0].packaging),
            updatedAt: row.updatedDate || row.updatedAt.toISOString().slice(0, 10),
          }),
        )
      : DEFAULT_PRICE_TEMPLATES.map((t) => normalizePriceTemplate(t))

    const stRow = stRows[0]
    const storageTemplate: StorageRentTemplate = stRow
      ? {
          id: stRow.id,
          name: stRow.name,
          warehouseId: stRow.warehouseId,
          status: stRow.status === 'draft' ? 'draft' : 'active',
          billingUnit: stRow.billingUnit === 'piece' ? 'piece' : 'volume',
          pricePerCbmPerDay: Number(stRow.pricePerCbmPerDay) || 0,
          pricePerPiecePerDay: Number(stRow.pricePerPiecePerDay) || 0,
          minChargePerDay: Number(stRow.minChargePerDay) || 0,
          freeStorageDays: Number(stRow.freeStorageDays) || 0,
          updatedAt: stRow.updatedDate || stRow.updatedAt.toISOString().slice(0, 10),
        }
      : { ...DEFAULT_STORAGE_TEMPLATE }

    return {
      priceTemplates,
      storageTemplate,
      regionDispatchRules,
    }
  }

  async saveBundle(
    body: {
      priceTemplates?: Partial<PriceTemplate>[]
      storageTemplate?: Partial<StorageRentTemplate>
      regionDispatchRules?: Partial<RegionDispatchRule>[]
    },
    operatorId?: number,
  ): Promise<OutboundPricingBundle> {
    const current = await this.getBundle()
    const nowDate = todayDateStr()

    const rules: RegionDispatchRule[] = body.regionDispatchRules?.length
      ? normalizeRegionDispatchRules(body.regionDispatchRules)
      : current.regionDispatchRules

    const templates: PriceTemplate[] = (body.priceTemplates?.length
      ? body.priceTemplates
      : current.priceTemplates
    ).map((raw) => {
      const normalized = normalizePriceTemplate({
        ...raw,
        id: String(raw.id || '').trim() || `pt-${(raw.regionCode || 'jhb').toLowerCase()}-${Date.now()}`,
        name: String(raw.name || '').trim() || '未命名模板',
        updatedAt: nowDate,
      })
      return syncPriceTemplateRegions(normalized, rules)
    })

    const storageRaw = body.storageTemplate ?? current.storageTemplate
    const storage: StorageRentTemplate = {
      id: String(storageRaw.id || DEFAULT_STORAGE_TEMPLATE.id).trim() || DEFAULT_STORAGE_TEMPLATE.id,
      name: String(storageRaw.name || DEFAULT_STORAGE_TEMPLATE.name).trim(),
      warehouseId: String(storageRaw.warehouseId || 'jhb').trim() || 'jhb',
      status: storageRaw.status === 'draft' ? 'draft' : 'active',
      billingUnit: storageRaw.billingUnit === 'piece' ? 'piece' : 'volume',
      pricePerCbmPerDay: Math.max(0, Number(storageRaw.pricePerCbmPerDay) || 0),
      pricePerPiecePerDay: Math.max(0, Number(storageRaw.pricePerPiecePerDay) || 0),
      minChargePerDay: Math.max(0, Number(storageRaw.minChargePerDay) || 0),
      freeStorageDays: Math.max(0, Math.floor(Number(storageRaw.freeStorageDays) || 0)),
      updatedAt: nowDate,
    }

    await this.prisma.$transaction(async (tx) => {
      for (const tpl of templates) {
        const data = {
          name: tpl.name,
          regionCode: tpl.regionCode,
          warehouseId: tpl.warehouseId,
          status: tpl.status,
          handling: tpl.handling as unknown as Prisma.InputJsonValue,
          shippingByRegion: tpl.shippingByRegion as unknown as Prisma.InputJsonValue,
          pickupByRegion: tpl.pickupByRegion as unknown as Prisma.InputJsonValue,
          packaging: (tpl.packaging || {}) as unknown as Prisma.InputJsonValue,
          updatedDate: nowDate,
          updatedBy: operatorId ? BigInt(operatorId) : undefined,
        }
        await tx.erpOutboundPriceTemplate.upsert({
          where: { id: tpl.id },
          create: {
            id: tpl.id,
            ...data,
            createdBy: operatorId ? BigInt(operatorId) : undefined,
          },
          update: data,
        })
      }

      await tx.erpStorageRentTemplate.upsert({
        where: { id: storage.id },
        create: {
          id: storage.id,
          name: storage.name,
          warehouseId: storage.warehouseId,
          status: storage.status,
          billingUnit: storage.billingUnit,
          pricePerCbmPerDay: storage.pricePerCbmPerDay,
          pricePerPiecePerDay: storage.pricePerPiecePerDay,
          minChargePerDay: storage.minChargePerDay,
          freeStorageDays: storage.freeStorageDays,
          updatedDate: nowDate,
          updatedBy: operatorId ? BigInt(operatorId) : undefined,
        },
        update: {
          name: storage.name,
          warehouseId: storage.warehouseId,
          status: storage.status,
          billingUnit: storage.billingUnit,
          pricePerCbmPerDay: storage.pricePerCbmPerDay,
          pricePerPiecePerDay: storage.pricePerPiecePerDay,
          minChargePerDay: storage.minChargePerDay,
          freeStorageDays: storage.freeStorageDays,
          updatedDate: nowDate,
          updatedBy: operatorId ? BigInt(operatorId) : undefined,
        },
      })

      for (let i = 0; i < rules.length; i += 1) {
        const r = rules[i]
        const data = {
          code: r.code,
          label: r.label,
          shippingMethod: r.shippingMethod,
          enabled: Boolean(r.enabled),
          remark: r.remark ?? null,
          sortOrder: sortOrderForCode(r.code, i),
          updatedBy: operatorId ? BigInt(operatorId) : undefined,
        }
        await tx.erpRegionDispatchRule.upsert({
          where: { id: r.id },
          create: { id: r.id, ...data },
          update: data,
        })
      }

      await this.opLog.log(
        {
          operatorId,
          module: 'outbound_price_template',
          action: 'outbound_price_template_save',
          targetType: 'outbound_pricing_bundle',
          targetId: `templates:${templates.length},regions:${rules.length}`,
          detail: {
            priceTemplateIds: templates.map((t) => t.id),
            storageTemplateId: storage.id,
            regionRuleIds: rules.map((r) => r.id),
          },
        },
        tx,
      )
    })

    return this.getBundle()
  }

  async upsertPriceTemplate(
    raw: Partial<PriceTemplate>,
    operatorId?: number,
  ): Promise<OutboundPricingBundle> {
    const name = String(raw.name || '').trim()
    if (!name) throw new BadRequestException('模板名称不能为空')
    const regionCode = String(raw.regionCode || '').trim().toLowerCase()
    if (!regionCode) throw new BadRequestException('所属地区不能为空')

    const bundle = await this.getBundle()
    const nowDate = todayDateStr()
    const id = String(raw.id || '').trim() || `pt-${regionCode}-${Date.now()}`
    const normalized = syncPriceTemplateRegions(
      normalizePriceTemplate({
        ...raw,
        id,
        name,
        regionCode,
        updatedAt: nowDate,
      }),
      bundle.regionDispatchRules,
    )

    await this.prisma.$transaction(async (tx) => {
      const data = {
        name: normalized.name,
        regionCode: normalized.regionCode,
        warehouseId: normalized.warehouseId,
        status: normalized.status,
        handling: normalized.handling as unknown as Prisma.InputJsonValue,
        shippingByRegion: normalized.shippingByRegion as unknown as Prisma.InputJsonValue,
        pickupByRegion: normalized.pickupByRegion as unknown as Prisma.InputJsonValue,
        packaging: (normalized.packaging || {}) as unknown as Prisma.InputJsonValue,
        updatedDate: nowDate,
        updatedBy: operatorId ? BigInt(operatorId) : undefined,
      }
      await tx.erpOutboundPriceTemplate.upsert({
        where: { id: normalized.id },
        create: {
          id: normalized.id,
          ...data,
          createdBy: operatorId ? BigInt(operatorId) : undefined,
        },
        update: data,
      })

      await this.opLog.log(
        {
          operatorId,
          module: 'outbound_price_template',
          action: 'outbound_price_template_save',
          targetType: 'erp_outbound_price_template',
          targetId: normalized.id,
          detail: {
            name: normalized.name,
            regionCode: normalized.regionCode,
            status: normalized.status,
          },
        },
        tx,
      )
    })

    return this.getBundle()
  }

  async deletePriceTemplate(id: string, operatorId?: number): Promise<OutboundPricingBundle> {
    const cleanId = String(id || '').trim()
    if (!cleanId) throw new BadRequestException('缺少模板 ID')

    const existing = await this.prisma.erpOutboundPriceTemplate.findUnique({ where: { id: cleanId } })
    if (!existing) throw new NotFoundException('价格模板不存在')

    const sameRegionCount = await this.prisma.erpOutboundPriceTemplate.count({
      where: { regionCode: existing.regionCode },
    })
    if (sameRegionCount <= 1) {
      throw new BadRequestException('每个地区至少需保留一个价格模板，无法删除最后一个模板')
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.erpOutboundPriceTemplate.delete({ where: { id: cleanId } })
      await this.opLog.log(
        {
          operatorId,
          module: 'outbound_price_template',
          action: 'outbound_price_template_delete',
          targetType: 'erp_outbound_price_template',
          targetId: cleanId,
          detail: { name: existing.name, regionCode: existing.regionCode },
        },
        tx,
      )
    })

    return this.getBundle()
  }

  async saveStorageTemplate(
    raw: Partial<StorageRentTemplate>,
    operatorId?: number,
  ): Promise<OutboundPricingBundle> {
    const nowDate = todayDateStr()
    const id = String(raw.id || DEFAULT_STORAGE_TEMPLATE.id).trim() || DEFAULT_STORAGE_TEMPLATE.id
    const name = String(raw.name || '').trim()
    if (!name) throw new BadRequestException('仓租模板名称不能为空')

    const data = {
      name,
      warehouseId: String(raw.warehouseId || 'jhb').trim() || 'jhb',
      status: raw.status === 'draft' ? 'draft' : 'active',
      billingUnit: raw.billingUnit === 'piece' ? 'piece' : 'volume',
      pricePerCbmPerDay: Math.max(0, Number(raw.pricePerCbmPerDay) || 0),
      pricePerPiecePerDay: Math.max(0, Number(raw.pricePerPiecePerDay) || 0),
      minChargePerDay: Math.max(0, Number(raw.minChargePerDay) || 0),
      freeStorageDays: Math.max(0, Math.floor(Number(raw.freeStorageDays) || 0)),
      updatedDate: nowDate,
      updatedBy: operatorId ? BigInt(operatorId) : undefined,
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.erpStorageRentTemplate.upsert({
        where: { id },
        create: { id, ...data },
        update: data,
      })
      await this.opLog.log(
        {
          operatorId,
          module: 'outbound_price_template',
          action: 'storage_rent_template_save',
          targetType: 'erp_storage_rent_template',
          targetId: id,
          detail: { name, billingUnit: data.billingUnit },
        },
        tx,
      )
    })

    return this.getBundle()
  }

  async saveRegionRules(
    rawRules: Partial<RegionDispatchRule>[],
    operatorId?: number,
  ): Promise<OutboundPricingBundle> {
    if (!Array.isArray(rawRules) || !rawRules.length) {
      throw new BadRequestException('地区配送规则不能为空')
    }
    const rules = normalizeRegionDispatchRules(rawRules)
    if (!rules.length) throw new BadRequestException('至少需要一条有效的地区配送规则')

    const seenCodes = new Set<string>()
    for (const r of rules) {
      if (seenCodes.has(r.code)) {
        throw new BadRequestException(`地区代码 "${r.code}" 重复，请检查后再保存`)
      }
      seenCodes.add(r.code)
    }

    const existingTemplates = await this.prisma.erpOutboundPriceTemplate.findMany()

    await this.prisma.$transaction(async (tx) => {
      for (let i = 0; i < rules.length; i += 1) {
        const r = rules[i]
        const data = {
          code: r.code,
          label: r.label,
          shippingMethod: r.shippingMethod,
          enabled: Boolean(r.enabled),
          remark: r.remark ?? null,
          sortOrder: sortOrderForCode(r.code, i),
          updatedBy: operatorId ? BigInt(operatorId) : undefined,
        }
        await tx.erpRegionDispatchRule.upsert({
          where: { id: r.id },
          create: { id: r.id, ...data },
          update: data,
        })
      }

      for (const row of existingTemplates) {
        const normalized = normalizePriceTemplate({
          id: row.id,
          name: row.name,
          regionCode: row.regionCode,
          warehouseId: row.warehouseId,
          status: row.status === 'draft' ? 'draft' : 'active',
          handling: parseJsonField(row.handling, DEFAULT_PRICE_TEMPLATES[0].handling),
          shippingByRegion: parseJsonField(
            row.shippingByRegion,
            DEFAULT_PRICE_TEMPLATES[0].shippingByRegion,
          ),
          pickupByRegion: parseJsonField(
            row.pickupByRegion,
            DEFAULT_PRICE_TEMPLATES[0].pickupByRegion,
          ),
          packaging: parseJsonField((row as any).packaging, DEFAULT_PRICE_TEMPLATES[0].packaging),
          updatedAt: row.updatedDate,
        })
        const synced = syncPriceTemplateRegions(normalized, rules)
        await tx.erpOutboundPriceTemplate.update({
          where: { id: row.id },
          data: {
            shippingByRegion: synced.shippingByRegion as unknown as Prisma.InputJsonValue,
            pickupByRegion: synced.pickupByRegion as unknown as Prisma.InputJsonValue,
          },
        })
      }

      await this.opLog.log(
        {
          operatorId,
          module: 'outbound_price_template',
          action: 'region_dispatch_rule_save',
          targetType: 'erp_region_dispatch_rule',
          targetId: `count:${rules.length}`,
          detail: { codes: rules.map((r) => ({ id: r.id, code: r.code, method: r.shippingMethod, enabled: r.enabled })) },
        },
        tx,
      )
    })

    return this.getBundle()
  }

  async deleteRegionRule(id: string, operatorId?: number): Promise<OutboundPricingBundle> {
    const cleanId = String(id || '').trim()
    if (!cleanId) throw new BadRequestException('缺少地区规则 ID')

    const existing = await this.prisma.erpRegionDispatchRule.findUnique({ where: { id: cleanId } })
    if (!existing) throw new NotFoundException('地区规则不存在')

    await this.prisma.$transaction(async (tx) => {
      await tx.erpRegionDispatchRule.delete({ where: { id: cleanId } })
      await this.opLog.log(
        {
          operatorId,
          module: 'outbound_price_template',
          action: 'region_dispatch_rule_delete',
          targetType: 'erp_region_dispatch_rule',
          targetId: cleanId,
          detail: { code: existing.code, label: existing.label },
        },
        tx,
      )
    })

    return this.getBundle()
  }

  async getCustomerPriceBindingsByCustomerId(
    customerId: bigint,
  ): Promise<Record<string, string | null>> {
    const rows = await this.prisma.erpCustomerPriceTemplateBinding.findMany({
      where: { customerId },
    })
    if (rows.length > 0) {
      const rawMap: PriceTemplateByRegion = {}
      for (const r of rows) rawMap[r.regionCode] = r.templateId
      return resolveCustomerPriceTemplateBindings(rawMap, null)
    }

    // 兜底兼容：如尚未回填绑定记录，按旧 OMS 字段语义解析
    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { customerCode: true },
    })
    if (!customer) return resolveCustomerPriceTemplateBindings(null, null)
    return this.fallbackOmsCustomerBindings(customer.customerCode)
  }

  async getCustomerPriceBindingsByCode(
    customerCode: string,
  ): Promise<{
    customerCode: string
    priceTemplateId: string | null
    priceTemplateByRegion: Record<string, string | null>
  }> {
    const code = String(customerCode || '').trim()
    if (!code) {
      return {
        customerCode: '',
        priceTemplateId: null,
        priceTemplateByRegion: resolveCustomerPriceTemplateBindings(null, null),
      }
    }

    const customer = await this.prisma.customer.findUnique({
      where: { customerCode: code },
      select: { id: true, customerCode: true },
    })
    if (!customer) {
      const fallback = await this.fallbackOmsCustomerBindings(code)
      return {
        customerCode: code,
        priceTemplateId: fallback.jhb ?? null,
        priceTemplateByRegion: fallback,
      }
    }

    const bindings = await this.getCustomerPriceBindingsByCustomerId(customer.id)
    return {
      customerCode: customer.customerCode,
      priceTemplateId: bindings.jhb ?? null,
      priceTemplateByRegion: bindings,
    }
  }

  async getAllCustomerBindingsByCode(): Promise<Record<string, Record<string, string | null>>> {
    const [customers, rows] = await Promise.all([
      this.prisma.customer.findMany({ select: { id: true, customerCode: true } }),
      this.prisma.erpCustomerPriceTemplateBinding.findMany(),
    ])
    const idToCode = new Map<string, string>(
      customers.map((c) => [c.id.toString(), c.customerCode] as const),
    )
    const rawByCode = new Map<string, PriceTemplateByRegion>()
    for (const r of rows) {
      const code = idToCode.get(r.customerId.toString())
      if (!code) continue
      const current = rawByCode.get(code) ?? {}
      current[r.regionCode] = r.templateId
      rawByCode.set(code, current)
    }
    const result: Record<string, Record<string, string | null>> = {}
    for (const [code, raw] of rawByCode.entries()) {
      result[code] = resolveCustomerPriceTemplateBindings(raw, null)
    }
    return result
  }

  async getOmsBundle(customerCode?: string) {
    const bundle = await this.getBundle()
    if (customerCode?.trim()) {
      const customerBindings = await this.getCustomerPriceBindingsByCode(customerCode.trim())
      return {
        ...bundle,
        customerBindings: customerBindings.priceTemplateByRegion,
        customerPriceTemplateId: customerBindings.priceTemplateId,
      }
    }
    const allCustomerBindings = await this.getAllCustomerBindingsByCode()
    return {
      ...bundle,
      customerBindingsByCode: allCustomerBindings,
    }
  }

  async simulateOutboundPreDeduct(params: {
    customerCode?: string
    templateId?: string
    destRegion?: string
    fbaWarehouse?: string
    shippingMethod?: string
    items: Array<{
      sku: string
      qty: number
      lengthCm?: number
      widthCm?: number
      heightCm?: number
      weightKg?: number
    }>
  }) {
    if (!Array.isArray(params.items) || !params.items.length) {
      throw new BadRequestException('请至少提供一条试算商品明细')
    }
    const bundle = await this.getBundle()
    let priceTemplateByRegion: PriceTemplateByRegion | null = null
    let legacyPriceTemplateId: string | null = null

    if (params.templateId?.trim()) {
      const targetRegion = String(params.destRegion || 'jhb').trim().toLowerCase() || 'jhb'
      priceTemplateByRegion = { [targetRegion]: params.templateId.trim() }
      legacyPriceTemplateId = params.templateId.trim()
    } else if (params.customerCode?.trim()) {
      const bound = await this.getCustomerPriceBindingsByCode(params.customerCode.trim())
      priceTemplateByRegion = bound.priceTemplateByRegion
      legacyPriceTemplateId = bound.priceTemplateId
    }

    const dimensionsBySku = new Map<string, SkuDimensions>()
    const needLookupSkus: string[] = []
    for (const item of params.items) {
      const sku = String(item.sku || '').trim()
      if (!sku) continue
      const l = Number(item.lengthCm)
      const w = Number(item.widthCm)
      const h = Number(item.heightCm)
      const wt = Number(item.weightKg)
      if (l > 0 && w > 0 && h > 0 && wt > 0) {
        const d = { lengthCm: l, widthCm: w, heightCm: h, weightKg: wt }
        dimensionsBySku.set(sku, d)
        dimensionsBySku.set(sku.toUpperCase(), d)
      } else {
        needLookupSkus.push(sku)
      }
    }

    if (needLookupSkus.length) {
      const products = await this.prisma.product.findMany({
        where: { sku: { in: needLookupSkus } },
        select: { sku: true, lengthCm: true, widthCm: true, heightCm: true, weightKg: true },
      })
      for (const p of products) {
        const l = Number(p.lengthCm)
        const w = Number(p.widthCm)
        const h = Number(p.heightCm)
        const wt = Number(p.weightKg)
        if (l > 0 && w > 0 && h > 0 && wt > 0) {
          const d = { lengthCm: l, widthCm: w, heightCm: h, weightKg: wt }
          dimensionsBySku.set(p.sku, d)
          dimensionsBySku.set(p.sku.toUpperCase(), d)
        }
      }
    }

    const result = computeAuthoritativeOutboundPreDeduct({
      items: params.items.map((i) => ({ sku: String(i.sku || '').trim(), qty: Number(i.qty) || 0 })),
      shippingMethod: params.shippingMethod,
      destRegion: params.destRegion,
      fbaWarehouse: params.fbaWarehouse,
      templates: bundle.priceTemplates,
      regionRules: bundle.regionDispatchRules,
      priceTemplateByRegion,
      legacyPriceTemplateId,
      dimensionsBySku,
    })

    if (!result) throw new BadRequestException('试算明细无效，请检查 SKU 与数量')
    return result
  }

  private async fallbackOmsCustomerBindings(
    customerCode: string,
  ): Promise<Record<string, string | null>> {
    try {
      const rows = await this.prisma.$queryRawUnsafe<
        Array<{ priceTemplateId: string | null; priceTemplateByRegion: string | null }>
      >(
        `SELECT priceTemplateId, priceTemplateByRegion FROM \`oms_customeraccount\` WHERE code = ? LIMIT 1`,
        customerCode,
      )
      const row = rows[0]
      if (!row) return resolveCustomerPriceTemplateBindings(null, null)
      const parsed = parseJsonField<PriceTemplateByRegion | null>(row.priceTemplateByRegion, null)
      return resolveCustomerPriceTemplateBindings(parsed, row.priceTemplateId)
    } catch {
      return resolveCustomerPriceTemplateBindings(null, null)
    }
  }
}

export { DEFAULT_SHIPPING_REGION_CODES }
