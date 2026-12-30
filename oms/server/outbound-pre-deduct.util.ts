import type { PrismaClient } from '@prisma/client'
import { fetchErpOutboundPricingBundle, useErpPricingSource } from './erpClient.js'
import {
  DEFAULT_PRICE_TEMPLATE,
  DEFAULT_PRICE_TEMPLATES,
  DEFAULT_REGION_DISPATCH_RULES,
  buildOutboundTemplateSnapshot,
  calculateOutboundPreDeduct,
  normalizePriceTemplate,
  normalizeRegionDispatchRules,
  resolveCustomerPriceTemplateBindings,
  warehouseIdToRegion,
  type PriceTemplate,
  type PriceTemplateByRegion,
  type RegionDispatchRule,
  type SkuDimensions,
} from '../src/data/feeTemplates.js'

export type AuthoritativePreDeduct = {
  destRegion: string
  priceTemplateId: string
  priceTemplateName: string
  preDeductTotal: number
  totalVolumeM3: number
  totalWeightKg: number
  lines: { type: string; label: string; amount: number; detail?: string }[]
  deductedAt: string
  templateSnapshot: ReturnType<typeof buildOutboundTemplateSnapshot>
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function parsePriceTemplateRow(row: {
  id: string
  name: string
  regionCode: string
  warehouseId: string
  status: string
  handling: string
  shippingByRegion: string
  pickupByRegion: string
  updatedAt: string
}): PriceTemplate {
  return normalizePriceTemplate({
    id: row.id,
    name: row.name,
    regionCode: row.regionCode,
    warehouseId: row.warehouseId,
    status: row.status === 'draft' ? 'draft' : 'active',
    handling: parseJsonSafe(row.handling, DEFAULT_PRICE_TEMPLATE.handling),
    shippingByRegion: parseJsonSafe(row.shippingByRegion, DEFAULT_PRICE_TEMPLATE.shippingByRegion),
    pickupByRegion: parseJsonSafe(row.pickupByRegion, DEFAULT_PRICE_TEMPLATE.pickupByRegion),
    updatedAt: row.updatedAt,
  })
}

export function selectAuthoritativePriceTemplate(params: {
  templates: PriceTemplate[]
  destRegion: string
  priceTemplateByRegion?: PriceTemplateByRegion | null
  legacyPriceTemplateId?: string | null
}): PriceTemplate {
  const region = params.destRegion.toLowerCase().trim() || 'jhb'
  const bindings = resolveCustomerPriceTemplateBindings(
    params.priceTemplateByRegion,
    params.legacyPriceTemplateId,
  )
  const boundId = bindings[region] || params.legacyPriceTemplateId || null
  if (boundId) {
    const exact = params.templates.find(t => t.id === boundId)
    if (exact) return exact
  }
  const activeRegion = params.templates.find(t => t.regionCode.toLowerCase() === region && t.status === 'active')
  if (activeRegion) return activeRegion
  const anyRegion = params.templates.find(t => t.regionCode.toLowerCase() === region)
  if (anyRegion) return anyRegion
  const activeAny = params.templates.find(t => t.status === 'active')
  if (activeAny) return activeAny
  return DEFAULT_PRICE_TEMPLATES.find(t => t.regionCode === region) ?? DEFAULT_PRICE_TEMPLATE
}

export function computeAuthoritativeOutboundPreDeduct(params: {
  items: { sku: string; qty: number }[]
  shippingMethod?: string
  destRegion?: string
  fbaWarehouse?: string
  templates: PriceTemplate[]
  regionRules?: RegionDispatchRule[]
  priceTemplateByRegion?: PriceTemplateByRegion | null
  legacyPriceTemplateId?: string | null
  dimensionsBySku: Map<string, SkuDimensions>
  nowIso?: string
}): AuthoritativePreDeduct | null {
  const validLines = (params.items || [])
    .map(item => ({ sku: String(item.sku || '').trim(), qty: Number(item.qty) || 0 }))
    .filter(item => item.sku && item.qty > 0)
  if (!validLines.length) return null

  const regionRules = params.regionRules?.length ? params.regionRules : DEFAULT_REGION_DISPATCH_RULES
  const rawRegion = String(params.destRegion || '').trim().toLowerCase()
  const destRegion = rawRegion || warehouseIdToRegion(String(params.fbaWarehouse || '').trim().toLowerCase()) || 'jhb'

  const matchedRule = regionRules.find(r => r.enabled && r.code.toLowerCase() === destRegion)
  const shippingMethod = String(params.shippingMethod || '').trim() || matchedRule?.shippingMethod || '卡派'

  const template = selectAuthoritativePriceTemplate({
    templates: params.templates,
    destRegion,
    priceTemplateByRegion: params.priceTemplateByRegion,
    legacyPriceTemplateId: params.legacyPriceTemplateId,
  })

  const calc = calculateOutboundPreDeduct(
    validLines,
    shippingMethod,
    destRegion,
    sku => params.dimensionsBySku.get(sku) ?? params.dimensionsBySku.get(sku.toUpperCase()),
    template,
    regionRules,
  )

  return {
    destRegion,
    priceTemplateId: template.id,
    priceTemplateName: template.name,
    preDeductTotal: calc.total,
    totalVolumeM3: calc.totalVolumeM3,
    totalWeightKg: calc.totalWeightKg,
    lines: calc.lines,
    deductedAt: params.nowIso ?? new Date().toISOString(),
    templateSnapshot: buildOutboundTemplateSnapshot(template, destRegion, shippingMethod),
  }
}

function validDims(lengthCm: unknown, widthCm: unknown, heightCm: unknown, weightKg: unknown): SkuDimensions | null {
  const l = Number(lengthCm)
  const w = Number(widthCm)
  const h = Number(heightCm)
  const wt = Number(weightKg)
  if (!(l > 0 && w > 0 && h > 0 && wt > 0)) return null
  return { lengthCm: l, widthCm: w, heightCm: h, weightKg: wt }
}

/**
 * Recompute outbound pre-deduction strictly from database templates & SKU dimensions.
 * Never trusts client-submitted fee amounts or templateSnapshot rates.
 */
export async function resolveServerOutboundPreDeduct(
  prisma: PrismaClient,
  params: {
    customerCode: string
    items: { sku: string; qty: number }[]
    shippingMethod?: string
    destRegion?: string
    fbaWarehouse?: string
  },
): Promise<AuthoritativePreDeduct | null> {
  const skus = [...new Set((params.items || []).map(i => String(i.sku || '').trim()).filter(Boolean))]
  if (!skus.length) return null

  const account = await prisma.customerAccount.findFirst({
    where: { code: params.customerCode },
    select: { id: true, priceTemplateId: true, priceTemplateByRegion: true },
  })

  let templates: PriceTemplate[]
  let regionRules: RegionDispatchRule[]
  let priceTemplateByRegion: PriceTemplateByRegion | null
  let legacyPriceTemplateId: string | null | undefined = account?.priceTemplateId

  if (useErpPricingSource()) {
    const erpBundle = await fetchErpOutboundPricingBundle(params.customerCode)
    templates = erpBundle.priceTemplates?.length
      ? erpBundle.priceTemplates.map(raw => normalizePriceTemplate(raw as Partial<PriceTemplate>))
      : DEFAULT_PRICE_TEMPLATES
    regionRules = erpBundle.regionDispatchRules?.length
      ? normalizeRegionDispatchRules(erpBundle.regionDispatchRules)
      : DEFAULT_REGION_DISPATCH_RULES
    priceTemplateByRegion = erpBundle.customerBindings ?? null
    legacyPriceTemplateId = erpBundle.customerPriceTemplateId ?? account?.priceTemplateId
  } else {
    const [templateRows, ruleRows] = await Promise.all([
      prisma.priceTemplate.findMany(),
      prisma.regionDispatchRule.findMany(),
    ])
    templates = templateRows.length
      ? templateRows.map(parsePriceTemplateRow)
      : DEFAULT_PRICE_TEMPLATES
    regionRules = ruleRows.length
      ? normalizeRegionDispatchRules(ruleRows)
      : DEFAULT_REGION_DISPATCH_RULES
    priceTemplateByRegion = parseJsonSafe<PriceTemplateByRegion | null>(
      account?.priceTemplateByRegion,
      null,
    )
  }

  const dimensionsBySku = new Map<string, SkuDimensions>()
  const omsProducts = await prisma.product.findMany({
    where: {
      ...(account?.id ? { OR: [{ customerId: account.id }, { customerId: null }] } : {}),
      AND: { OR: [{ internalSku: { in: skus } }, { customerSku: { in: skus } }] },
    },
    select: { internalSku: true, customerSku: true, lengthCm: true, widthCm: true, heightCm: true, weightKg: true, customerId: true },
  })
  // Prefer customer-owned dimensions over shared fallback rows
  omsProducts.sort((a, b) => (a.customerId ? 1 : 0) - (b.customerId ? 1 : 0))
  for (const p of omsProducts) {
    const dims = validDims(p.lengthCm, p.widthCm, p.heightCm, p.weightKg)
    if (!dims) continue
    if (p.customerSku) {
      dimensionsBySku.set(p.customerSku, dims)
      dimensionsBySku.set(p.customerSku.toUpperCase(), dims)
    }
    if (p.internalSku) {
      dimensionsBySku.set(p.internalSku, dims)
      dimensionsBySku.set(p.internalSku.toUpperCase(), dims)
    }
  }

  // Fill any missing SKU dimensions from ERP `product` table (shared catalog products)
  const missingSkus = skus.filter(sku => !dimensionsBySku.has(sku) && !dimensionsBySku.has(sku.toUpperCase()))
  if (missingSkus.length) {
    try {
      const placeholders = missingSkus.map(() => '?').join(', ')
      const erpRows = await prisma.$queryRawUnsafe<Array<{
        sku: string
        length_cm: unknown
        width_cm: unknown
        height_cm: unknown
        weight_kg: unknown
      }>>(
        `SELECT sku, length_cm, width_cm, height_cm, weight_kg FROM product WHERE sku IN (${placeholders})`,
        ...missingSkus,
      )
      for (const row of erpRows) {
        const dims = validDims(row.length_cm, row.width_cm, row.height_cm, row.weight_kg)
        if (!dims || !row.sku) continue
        dimensionsBySku.set(row.sku, dims)
        dimensionsBySku.set(row.sku.toUpperCase(), dims)
      }
    } catch {
      // Fallback to default dimensions inside calculateOutboundPreDeduct if ERP table is absent in isolated tests
    }
  }

  return computeAuthoritativeOutboundPreDeduct({
    items: params.items,
    shippingMethod: params.shippingMethod,
    destRegion: params.destRegion,
    fbaWarehouse: params.fbaWarehouse,
    templates,
    regionRules,
    priceTemplateByRegion,
    legacyPriceTemplateId,
    dimensionsBySku,
  })
}
