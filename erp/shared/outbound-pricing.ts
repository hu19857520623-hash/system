/**
 * 出库价格模板、仓租模板与地区配送规则的权威共享计算模块。
 * 与原 OMS `src/data/feeTemplates.ts` 及 `server/outbound-pre-deduct.util.ts` 保持 100% 公式与口径一致。
 */

export interface SkuDimensions {
  lengthCm: number
  widthCm: number
  heightCm: number
  weightKg: number
}

export interface OutboundFeeLine {
  type: 'handling' | 'shipping'
  label: string
  amount: number
  detail: string
}

/** 物流目的地区代码（可扩展，不限于 JHB/CPT/DBN） */
export type ShippingRegion = string

export const DEFAULT_SHIPPING_REGION_CODES = ['jhb', 'cpt', 'dbn'] as const

export const SHIPPING_REGION_LABELS: Record<string, string> = {
  jhb: 'JHB 约翰内斯堡',
  cpt: 'CPT 开普敦',
  dbn: 'DBN 德班',
}

/** 地区模板：发往某地区时默认使用的配送方式（卡派 / 快递） */
export type RegionDispatchMethod = '卡派' | '快递'

export interface RegionDispatchRule {
  id: string
  /** 地区代码，如 jhb / cpt / pe */
  code: string
  /** 展示名称 */
  label: string
  shippingMethod: RegionDispatchMethod
  enabled: boolean
  remark?: string
}

export const DEFAULT_REGION_DISPATCH_RULES: RegionDispatchRule[] = [
  { id: 'rd-jhb', code: 'jhb', label: 'JHB 约翰内斯堡', shippingMethod: '卡派', enabled: true, remark: 'JHB 区内及周边大件' },
  { id: 'rd-cpt', code: 'cpt', label: 'CPT 开普敦', shippingMethod: '卡派', enabled: true, remark: '跨区发往开普敦' },
  { id: 'rd-dbn', code: 'dbn', label: 'DBN 德班', shippingMethod: '快递', enabled: true, remark: '德班方向小件快递' },
]

export function regionLabel(code: string, rules: RegionDispatchRule[] = DEFAULT_REGION_DISPATCH_RULES): string {
  return rules.find((r) => r.code === code)?.label ?? SHIPPING_REGION_LABELS[code] ?? code.toUpperCase()
}

export function regionDispatchLabel(rule: RegionDispatchRule): string {
  return `${rule.label} · ${rule.shippingMethod}`
}

export function findDispatchRuleForRegion(
  rules: RegionDispatchRule[],
  code: string,
): RegionDispatchRule | undefined {
  return rules.find((r) => r.enabled && r.code === code)
}

export function enabledDispatchRules(rules: RegionDispatchRule[]): RegionDispatchRule[] {
  return rules.filter((r) => r.enabled)
}

export function normalizeRegionDispatchRules(raw: unknown[]): RegionDispatchRule[] {
  return raw
    .map((item) => {
      const r = item as RegionDispatchRule & { region?: string }
      const code = String(r.code ?? r.region ?? '').toLowerCase().trim()
      const method: RegionDispatchMethod = r.shippingMethod === '快递' ? '快递' : '卡派'
      return {
        id: r.id || `rd-${code}-${Date.now()}`,
        code,
        label: r.label ?? SHIPPING_REGION_LABELS[code] ?? code.toUpperCase(),
        shippingMethod: method,
        enabled: r.enabled ?? true,
        remark: r.remark ?? undefined,
      }
    })
    .filter((r) => Boolean(r.code))
}

export const DEFAULT_VOLUMETRIC_RATIO = 4000

export interface ChannelShippingRule {
  mode: 'volume' | 'weight'
  /** 抛重比：体积重(kg) = 长×宽×高(cm³) ÷ 抛重比，与实重取大后为计费重 */
  volumetricRatio?: number
  ratePerCbm?: number
  ratePerKg?: number
  minCharge: number
}

export type RegionShippingRates = Record<'卡派' | '快递', ChannelShippingRule>

/** 自提费 — 按目的地区配置（每单 + 每件，含最低收费） */
export interface PickupRegionRule {
  perOrder: number
  perUnit: number
  minCharge: number
}

/** 出库价格模板 — 按收货地区独立维护，提交出库单时按 SKU 尺寸 + 目的地区预扣操作费 / 物流费 / 自提费 */
export interface PriceTemplate {
  id: string
  name: string
  /** 所属收货地区（jhb / cpt / dbn 或自定义地区） */
  regionCode: string
  warehouseId: string
  status: 'active' | 'draft'
  handling: {
    perOrderBase: number
    perUnit: number
    perSkuLine: number
  }
  /** 物流费 × 配送方式（卡派/快递），仅含本模板所属地区 */
  shippingByRegion: Record<string, RegionShippingRates>
  /** 自提费，仅含本模板所属地区 */
  pickupByRegion: Record<string, PickupRegionRule>
  /** 包材收费：原箱/客户自备是否免收，自定义纸箱规则 */
  packaging?: {
    originalCartonFree?: boolean
    customerCartonFree?: boolean
    customMode?: 'none' | 'fixed' | 'volume'
    customFixedAmount?: number
    customRatePerCbm?: number
  }
  updatedAt: string
}

/** 仓租模板 — 按库存体积 / 件数每日计费 */
export interface StorageRentTemplate {
  id: string
  name: string
  warehouseId: string
  status: 'active' | 'draft'
  billingUnit: 'volume' | 'piece'
  pricePerCbmPerDay: number
  pricePerPiecePerDay: number
  minChargePerDay: number
  freeStorageDays: number
  updatedAt: string
}

function truckRatePerKgFromCbm(ratePerCbm: number, ratio = DEFAULT_VOLUMETRIC_RATIO): number {
  return Math.round(((ratePerCbm * ratio) / 1_000_000) * 100) / 100
}

/** 收费配置值清洗：缺失、负数、NaN/Infinity 一律按 0（免费）处理，不把非法值带进金额。 */
function amount0(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function regionRates(
  truckCbm: number,
  truckMin: number,
  expressKg: number,
  expressMin: number,
  volumetricRatio = DEFAULT_VOLUMETRIC_RATIO,
): RegionShippingRates {
  return {
    卡派: {
      mode: 'weight',
      volumetricRatio,
      ratePerKg: truckRatePerKgFromCbm(truckCbm, volumetricRatio),
      minCharge: truckMin,
    },
    快递: {
      mode: 'weight',
      volumetricRatio,
      ratePerKg: expressKg,
      minCharge: expressMin,
    },
  }
}

function pickupRule(perOrder: number, perUnit: number, minCharge: number): PickupRegionRule {
  return { perOrder, perUnit, minCharge }
}

function createRegionPriceTemplate(
  id: string,
  name: string,
  regionCode: string,
  handling: PriceTemplate['handling'],
  truckCbm: number,
  truckMin: number,
  expressKg: number,
  expressMin: number,
  pickup: PickupRegionRule,
  status: 'active' | 'draft' = 'active',
): PriceTemplate {
  return {
    id,
    name,
    regionCode,
    warehouseId: 'jhb',
    status,
    handling,
    shippingByRegion: { [regionCode]: regionRates(truckCbm, truckMin, expressKg, expressMin) },
    pickupByRegion: { [regionCode]: pickup },
    updatedAt: '2026-07-01',
  }
}

const STD_HANDLING = { perOrderBase: 8, perUnit: 1.2, perSkuLine: 2 }
const VIP_HANDLING = { perOrderBase: 6, perUnit: 1.0, perSkuLine: 1.5 }

export const DEFAULT_PRICE_TEMPLATE = createRegionPriceTemplate(
  'pt-jhb-std',
  'JHB 标准价',
  'jhb',
  STD_HANDLING,
  580,
  30,
  16,
  22,
  pickupRule(12, 0.8, 10),
)

export const DEFAULT_PRICE_TEMPLATE_VIP = createRegionPriceTemplate(
  'pt-jhb-vip',
  'JHB VIP价',
  'jhb',
  VIP_HANDLING,
  520,
  28,
  14,
  20,
  pickupRule(8, 0.5, 8),
)

export const DEFAULT_PRICE_TEMPLATES: PriceTemplate[] = [
  DEFAULT_PRICE_TEMPLATE,
  DEFAULT_PRICE_TEMPLATE_VIP,
  createRegionPriceTemplate('pt-cpt-std', 'CPT 标准价', 'cpt', STD_HANDLING, 720, 35, 20, 28, pickupRule(18, 1.0, 15)),
  createRegionPriceTemplate('pt-cpt-vip', 'CPT VIP价', 'cpt', VIP_HANDLING, 680, 32, 18, 25, pickupRule(12, 0.7, 10)),
  createRegionPriceTemplate('pt-dbn-std', 'DBN 标准价', 'dbn', STD_HANDLING, 650, 32, 18, 25, pickupRule(15, 0.9, 12)),
  createRegionPriceTemplate('pt-dbn-vip', 'DBN VIP价', 'dbn', VIP_HANDLING, 600, 30, 16, 22, pickupRule(10, 0.6, 9)),
]

/** 客户按收货地区绑定的价格模板 ID */
export type PriceTemplateByRegion = Partial<Record<string, string | null>>

export function emptyPriceTemplateByRegion(): Record<string, string | null> {
  return Object.fromEntries(DEFAULT_SHIPPING_REGION_CODES.map((c) => [c, null]))
}

/**
 * 解析客户在各地区的模板绑定（严格保持与原 OMS 现网一致：jhb/cpt/dbn + 兼容旧版单一 priceTemplateId）
 */
export function resolveCustomerPriceTemplateBindings(
  priceTemplateByRegion?: PriceTemplateByRegion | null,
  legacyPriceTemplateId?: string | null,
): Record<string, string | null> {
  const result = emptyPriceTemplateByRegion()
  if (priceTemplateByRegion) {
    for (const code of DEFAULT_SHIPPING_REGION_CODES) {
      if (priceTemplateByRegion[code]) result[code] = priceTemplateByRegion[code]!
    }
  }
  const hasAny = DEFAULT_SHIPPING_REGION_CODES.some((c) => result[c])
  if (!hasAny && legacyPriceTemplateId) {
    for (const code of DEFAULT_SHIPPING_REGION_CODES) {
      result[code] = legacyPriceTemplateId
    }
  }
  return result
}

export function inferTemplateRegionCode(raw: Partial<PriceTemplate>): string {
  if (raw.regionCode) return raw.regionCode.toLowerCase()
  const id = (raw.id ?? '').toLowerCase()
  if (id.includes('cpt')) return 'cpt'
  if (id.includes('dbn')) return 'dbn'
  return 'jhb'
}

export const DEFAULT_STORAGE_TEMPLATE: StorageRentTemplate = {
  id: 'st-jhb-default',
  name: 'jhb1 标准仓租',
  warehouseId: 'jhb',
  status: 'active',
  billingUnit: 'volume',
  pricePerCbmPerDay: 2.8,
  pricePerPiecePerDay: 0.06,
  minChargePerDay: 5,
  freeStorageDays: 30,
  updatedAt: '2026-07-01',
}

/** Takealot 目的仓 ID → 计费地区代码 */
export function warehouseIdToRegion(warehouseId: string): string {
  if (warehouseId.startsWith('cpt')) return 'cpt'
  if (warehouseId.startsWith('dbn')) return 'dbn'
  return 'jhb'
}

export function defaultRegionShippingRates(): RegionShippingRates {
  return regionRates(650, 32, 18, 25)
}

export function defaultPickupRegionRule(): PickupRegionRule {
  return pickupRule(15, 0.8, 10)
}

export function calcSkuVolumeM3(d: SkuDimensions, qty: number): number {
  return ((d.lengthCm * d.widthCm * d.heightCm) / 1_000_000) * qty
}

export function calcSkuWeightKg(d: SkuDimensions, qty: number): number {
  return d.weightKg * qty
}

/** 计费重 = max(实重 kg, 体积 cm³ ÷ 抛重比) */
export function calcBillingWeightKg(
  totalVolumeM3: number,
  totalWeightKg: number,
  volumetricRatio = DEFAULT_VOLUMETRIC_RATIO,
): number {
  const ratio = volumetricRatio > 0 ? volumetricRatio : DEFAULT_VOLUMETRIC_RATIO
  const volumetricWeightKg = (totalVolumeM3 * 1_000_000) / ratio
  return Math.max(totalWeightKg, volumetricWeightKg)
}

export function normalizeChannelShippingRule(rule: ChannelShippingRule): ChannelShippingRule {
  const ratio =
    Number.isFinite(rule.volumetricRatio) && (rule.volumetricRatio ?? 0) > 0
      ? rule.volumetricRatio!
      : DEFAULT_VOLUMETRIC_RATIO
  if (rule.mode === 'volume' && rule.ratePerCbm != null) {
    return {
      mode: 'weight',
      volumetricRatio: ratio,
      ratePerKg: amount0(rule.ratePerKg ?? truckRatePerKgFromCbm(amount0(rule.ratePerCbm), ratio)),
      minCharge: amount0(rule.minCharge),
    }
  }
  return {
    ...rule,
    mode: 'weight',
    volumetricRatio: ratio,
    ratePerKg: amount0(rule.ratePerKg),
    minCharge: amount0(rule.minCharge),
  }
}

function normalizeRegionShippingRates(rates: RegionShippingRates): RegionShippingRates {
  const truck = normalizeChannelShippingRule(rates['卡派'])
  const express = normalizeChannelShippingRule(rates['快递'])
  const sharedRatio = truck.volumetricRatio ?? DEFAULT_VOLUMETRIC_RATIO
  return {
    卡派: { ...truck, volumetricRatio: sharedRatio },
    快递: { ...express, volumetricRatio: sharedRatio },
  }
}

/** 估算单 SKU 日仓租（用于库存侧展示） */
export function estimateDailyStorageRent(
  dims: SkuDimensions,
  qty: number,
  template: StorageRentTemplate = DEFAULT_STORAGE_TEMPLATE,
): number {
  const perCbm = amount0(template.pricePerCbmPerDay)
  const perPiece = amount0(template.pricePerPiecePerDay)
  const minDaily = amount0(template.minChargePerDay)
  let rent = 0
  if (template.billingUnit === 'volume') {
    rent = calcSkuVolumeM3(dims, qty) * perCbm
  } else {
    rent = qty * perPiece
  }
  return Math.max(minDaily, rent)
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

export function calculateOutboundPreDeduct(
  lines: { sku: string; qty: number }[],
  shippingMethod: string,
  destRegion: string,
  getDimensions: (sku: string) => SkuDimensions | undefined,
  priceTemplate: PriceTemplate = DEFAULT_PRICE_TEMPLATE,
  regionRules: RegionDispatchRule[] = DEFAULT_REGION_DISPATCH_RULES,
): {
  lines: OutboundFeeLine[]
  total: number
  totalVolumeM3: number
  totalWeightKg: number
  destRegion: string
  pickupOnly: boolean
} {
  let totalVolumeM3 = 0
  let totalWeightKg = 0
  let totalQty = 0

  for (const line of lines) {
    const dims = getDimensions(line.sku) ?? { lengthCm: 10, widthCm: 10, heightCm: 10, weightKg: 0.5 }
    totalVolumeM3 += calcSkuVolumeM3(dims, line.qty)
    totalWeightKg += calcSkuWeightKg(dims, line.qty)
    totalQty += line.qty
  }

  const feeLines: OutboundFeeLine[] = []
  const destRegionLabel = regionLabel(destRegion, regionRules)

  const handlingBase = amount0(priceTemplate.handling.perOrderBase)
  const handlingPerUnit = amount0(priceTemplate.handling.perUnit)
  const handlingPerLine = amount0(priceTemplate.handling.perSkuLine)
  const handling = handlingBase + handlingPerUnit * totalQty + handlingPerLine * lines.length

  feeLines.push({
    type: 'handling',
    label: '操作费',
    amount: round2(handling),
    detail: `基础 ¥${handlingBase} + ${totalQty} 件 × ¥${handlingPerUnit} + ${lines.length} SKU × ¥${handlingPerLine}`,
  })

  const pickupOnly = shippingMethod === '自提'

  if (pickupOnly) {
    const pickupRuleItem = priceTemplate.pickupByRegion?.[destRegion] ?? defaultPickupRegionRule()
    const pickup = Math.max(
      amount0(pickupRuleItem.minCharge),
      amount0(pickupRuleItem.perOrder) + amount0(pickupRuleItem.perUnit) * totalQty,
    )
    feeLines.push({
      type: 'shipping',
      label: '自提费',
      amount: round2(pickup),
      detail: `${destRegionLabel} · 自提 · 基础 ¥${pickupRuleItem.perOrder} + ${totalQty} 件 × ¥${pickupRuleItem.perUnit}`,
    })
  } else {
    const channel = (shippingMethod === '卡派' ? '卡派' : '快递') as '卡派' | '快递'
    const rates = priceTemplate.shippingByRegion[destRegion] ?? defaultRegionShippingRates()
    const channelRule = normalizeChannelShippingRule(rates[channel] ?? rates['快递'])

    const ratio =
      channelRule.volumetricRatio ??
      rates['卡派']?.volumetricRatio ??
      DEFAULT_VOLUMETRIC_RATIO

    const billKg = calcBillingWeightKg(totalVolumeM3, totalWeightKg, ratio)
    const volumetricKg = (totalVolumeM3 * 1_000_000) / ratio
    const ratePerKg = channelRule.ratePerKg ?? 0
    const weightCharge = billKg * ratePerKg
    const shipping = Math.max(channelRule.minCharge, weightCharge)
    const shippingDetail = `${destRegionLabel} · ${channel} · 实重 ${totalWeightKg.toFixed(2)} kg / 抛重 ${volumetricKg.toFixed(2)} kg（抛重比 ${ratio}），取大计费 ${billKg.toFixed(2)} kg × ¥${ratePerKg}/kg = ¥${round2(weightCharge).toFixed(2)}；最低收费 ¥${channelRule.minCharge.toFixed(2)}，应收 ¥${round2(shipping).toFixed(2)}`

    feeLines.push({
      type: 'shipping',
      label: '物流费',
      amount: round2(shipping),
      detail: shippingDetail,
    })
  }

  const total = round2(feeLines.reduce((s, f) => s + f.amount, 0))
  return { lines: feeLines, total, totalVolumeM3, totalWeightKg, destRegion, pickupOnly }
}

/** 生成 ERP 实算所需的价格模板快照 */
export function buildOutboundTemplateSnapshot(
  priceTemplate: PriceTemplate,
  destRegion: string,
  shippingMethod: string,
) {
  const pickupOnly = shippingMethod === '自提'
  const channel = (shippingMethod === '卡派' ? '卡派' : '快递') as '卡派' | '快递'
  const rates = priceTemplate.shippingByRegion[destRegion] ?? defaultRegionShippingRates()
  const channelRule = normalizeChannelShippingRule(rates[channel] ?? rates['快递'])
  const pickup = priceTemplate.pickupByRegion?.[destRegion] ?? defaultPickupRegionRule()
  return {
    handling: {
      perOrderBase: amount0(priceTemplate.handling.perOrderBase),
      perUnit: amount0(priceTemplate.handling.perUnit),
      perSkuLine: amount0(priceTemplate.handling.perSkuLine),
    },
    shipping: pickupOnly
      ? { mode: 'volume' as const, ratePerCbm: 0, minCharge: 0 }
      : {
          mode: channelRule.mode,
          volumetricRatio: channelRule.volumetricRatio ?? rates['卡派']?.volumetricRatio ?? DEFAULT_VOLUMETRIC_RATIO,
          ratePerCbm: channelRule.ratePerCbm,
          ratePerKg: channelRule.ratePerKg,
          minCharge: channelRule.minCharge,
        },
    packaging: priceTemplate.packaging,
    pickup: {
      perOrder: amount0(pickup.perOrder),
      perUnit: amount0(pickup.perUnit),
      minCharge: amount0(pickup.minCharge),
    },
    shippingMethod,
    destRegion,
  }
}

/** 同步价格模板中的地区费率（仅维护模板所属地区） */
export function syncPriceTemplateRegions(
  priceTemplate: PriceTemplate,
  rules: RegionDispatchRule[],
): PriceTemplate {
  const regionCode = inferTemplateRegionCode(priceTemplate)
  const shippingByRegion = { ...priceTemplate.shippingByRegion }
  const pickupByRegion = { ...(priceTemplate.pickupByRegion ?? {}) }
  const rule = rules.find((r) => r.enabled && r.code === regionCode)
  if (rule) {
    if (!shippingByRegion[regionCode]) {
      shippingByRegion[regionCode] = defaultRegionShippingRates()
    }
    if (!pickupByRegion[regionCode]) {
      pickupByRegion[regionCode] = defaultPickupRegionRule()
    }
  }
  return { ...priceTemplate, regionCode, shippingByRegion, pickupByRegion }
}

/** 兼容旧版结构并规范化价格模板 */
export function normalizePriceTemplate(raw: Partial<PriceTemplate> & { shippingChannels?: unknown }): PriceTemplate {
  const regionCode = inferTemplateRegionCode(raw)
  const base = { ...DEFAULT_PRICE_TEMPLATE, ...raw, regionCode }
  const legacyShipping = raw.shippingByRegion ?? DEFAULT_PRICE_TEMPLATE.shippingByRegion
  const legacyPickup = raw.pickupByRegion ?? DEFAULT_PRICE_TEMPLATE.pickupByRegion
  const regionShipping = legacyShipping[regionCode] ?? defaultRegionShippingRates()
  const pickup = legacyPickup?.[regionCode] ?? defaultPickupRegionRule()
  return {
    ...base,
    status: base.status === 'draft' ? 'draft' : 'active',
    handling: {
      perOrderBase: amount0(base.handling?.perOrderBase),
      perUnit: amount0(base.handling?.perUnit),
      perSkuLine: amount0(base.handling?.perSkuLine),
    },
    shippingByRegion: {
      [regionCode]: normalizeRegionShippingRates(regionShipping),
    },
    pickupByRegion: {
      [regionCode]: {
        perOrder: amount0(pickup.perOrder),
        perUnit: amount0(pickup.perUnit),
        minCharge: amount0(pickup.minCharge),
      },
    },
    packaging: {
      originalCartonFree: raw.packaging?.originalCartonFree !== false,
      customerCartonFree: raw.packaging?.customerCartonFree !== false,
      customMode: raw.packaging?.customMode === 'fixed' || raw.packaging?.customMode === 'volume' ? raw.packaging.customMode : 'none',
      customFixedAmount: amount0(raw.packaging?.customFixedAmount),
      customRatePerCbm: amount0(raw.packaging?.customRatePerCbm),
    },
  }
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
    const exact = params.templates.find((t) => t.id === boundId)
    if (exact) return exact
  }
  const activeRegion = params.templates.find((t) => t.regionCode.toLowerCase() === region && t.status === 'active')
  if (activeRegion) return activeRegion
  const anyRegion = params.templates.find((t) => t.regionCode.toLowerCase() === region)
  if (anyRegion) return anyRegion
  const activeAny = params.templates.find((t) => t.status === 'active')
  if (activeAny) return activeAny
  return DEFAULT_PRICE_TEMPLATES.find((t) => t.regionCode === region) ?? DEFAULT_PRICE_TEMPLATE
}

export type AuthoritativePreDeduct = {
  destRegion: string
  priceTemplateId: string
  priceTemplateName: string
  preDeductTotal: number
  totalVolumeM3: number
  totalWeightKg: number
  lines: OutboundFeeLine[]
  deductedAt: string
  templateSnapshot: ReturnType<typeof buildOutboundTemplateSnapshot>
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
    .map((item) => ({ sku: String(item.sku || '').trim(), qty: Number(item.qty) || 0 }))
    .filter((item) => item.sku && item.qty > 0)
  if (!validLines.length) return null

  const regionRules = params.regionRules?.length ? params.regionRules : DEFAULT_REGION_DISPATCH_RULES
  const rawRegion = String(params.destRegion || '').trim().toLowerCase()
  const destRegion = rawRegion || warehouseIdToRegion(String(params.fbaWarehouse || '').trim().toLowerCase()) || 'jhb'

  const matchedRule = regionRules.find((r) => r.enabled && r.code.toLowerCase() === destRegion)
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
    (sku) => params.dimensionsBySku.get(sku) ?? params.dimensionsBySku.get(sku.toUpperCase()),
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
