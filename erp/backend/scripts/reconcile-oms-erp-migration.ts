/**
 * OMS -> ERP 价格模板、地区模板与客户账户迁移对账脚本（只读，不修改任何业务数据）
 * 用法：cd erp/backend && npx ts-node -r tsconfig-paths/register scripts/reconcile-oms-erp-migration.ts
 */
import { PrismaClient } from '@prisma/client'
import {
  DEFAULT_PRICE_TEMPLATES,
  DEFAULT_REGION_DISPATCH_RULES,
  DEFAULT_SHIPPING_REGION_CODES,
  computeAuthoritativeOutboundPreDeduct,
  normalizePriceTemplate,
  normalizeRegionDispatchRules,
  resolveCustomerPriceTemplateBindings,
  type PriceTemplate,
  type PriceTemplateByRegion,
  type RegionDispatchRule,
  type SkuDimensions,
} from '@erp/shared/outbound-pricing'

const prisma = new PrismaClient()

function parseJson<T>(val: unknown, fallback: T): T {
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

function stableJson(val: unknown): string {
  if (val == null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return `[${val.map(stableJson).join(',')}]`
  const keys = Object.keys(val as Record<string, unknown>).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson((val as Record<string, unknown>)[k])}`).join(',')}}`
}

async function main() {
  const issues: string[] = []

  // 1. 出库价格模板对账
  const [omsPtRows, erpPtRows] = await Promise.all([
    prisma.$queryRawUnsafe<
      Array<{
        id: string
        name: string
        regionCode: string
        warehouseId: string
        status: string
        handling: string
        shippingByRegion: string
        pickupByRegion: string
        updatedAt: string
      }>
    >('SELECT id, name, regionCode, warehouseId, status, handling, shippingByRegion, pickupByRegion, updatedAt FROM oms_pricetemplate ORDER BY id ASC'),
    prisma.erpOutboundPriceTemplate.findMany({ orderBy: { id: 'asc' } }),
  ])

  const omsTemplates: PriceTemplate[] = omsPtRows.map((r) =>
    normalizePriceTemplate({
      id: r.id,
      name: r.name,
      regionCode: r.regionCode,
      warehouseId: r.warehouseId,
      status: r.status === 'draft' ? 'draft' : 'active',
      handling: parseJson(r.handling, DEFAULT_PRICE_TEMPLATES[0].handling),
      shippingByRegion: parseJson(r.shippingByRegion, DEFAULT_PRICE_TEMPLATES[0].shippingByRegion),
      pickupByRegion: parseJson(r.pickupByRegion, DEFAULT_PRICE_TEMPLATES[0].pickupByRegion),
      updatedAt: r.updatedAt,
    }),
  )
  const erpTemplates: PriceTemplate[] = erpPtRows.map((r) =>
    normalizePriceTemplate({
      id: r.id,
      name: r.name,
      regionCode: r.regionCode,
      warehouseId: r.warehouseId,
      status: r.status === 'draft' ? 'draft' : 'active',
      handling: parseJson(r.handling, DEFAULT_PRICE_TEMPLATES[0].handling),
      shippingByRegion: parseJson(r.shippingByRegion, DEFAULT_PRICE_TEMPLATES[0].shippingByRegion),
      pickupByRegion: parseJson(r.pickupByRegion, DEFAULT_PRICE_TEMPLATES[0].pickupByRegion),
      updatedAt: r.updatedDate,
    }),
  )

  console.log(`[1] 出库价格模板: OMS=${omsTemplates.length}, ERP=${erpTemplates.length}`)
  if (omsTemplates.length !== erpTemplates.length) {
    issues.push(`出库价格模板数量不一致: OMS=${omsTemplates.length}, ERP=${erpTemplates.length}`)
  }
  const erpPtMap = new Map<string, PriceTemplate>(erpTemplates.map((t) => [t.id, t] as const))
  for (const ot of omsTemplates) {
    const et = erpPtMap.get(ot.id)
    if (!et) {
      issues.push(`ERP 缺失出库价格模板: ${ot.id}`)
      continue
    }
    const stripUpdated = (t: PriceTemplate) => ({ ...t, updatedAt: '' })
    if (stableJson(stripUpdated(ot)) !== stableJson(stripUpdated(et))) {
      issues.push(`出库价格模板内容差异: ${ot.id}`)
    }
  }

  // 2. 仓租模板对账
  const [omsStRows, erpStRows] = await Promise.all([
    prisma.$queryRawUnsafe<
      Array<{
        id: string
        name: string
        warehouseId: string
        status: string
        billingUnit: string
        pricePerCbmPerDay: number
        pricePerPiecePerDay: number
        minChargePerDay: number
        freeStorageDays: number
      }>
    >('SELECT id, name, warehouseId, status, billingUnit, pricePerCbmPerDay, pricePerPiecePerDay, minChargePerDay, freeStorageDays FROM oms_storagerenttemplate ORDER BY id ASC'),
    prisma.erpStorageRentTemplate.findMany({ orderBy: { id: 'asc' } }),
  ])
  console.log(`[2] 仓租模板: OMS=${omsStRows.length}, ERP=${erpStRows.length}`)
  if (omsStRows.length !== erpStRows.length) {
    issues.push(`仓租模板数量不一致: OMS=${omsStRows.length}, ERP=${erpStRows.length}`)
  }
  for (const os of omsStRows) {
    const es = erpStRows.find((r) => r.id === os.id)
    if (!es) {
      issues.push(`ERP 缺失仓租模板: ${os.id}`)
      continue
    }
    if (
      os.billingUnit !== es.billingUnit
      || Math.abs(Number(os.pricePerCbmPerDay) - Number(es.pricePerCbmPerDay)) > 1e-6
      || Math.abs(Number(os.pricePerPiecePerDay) - Number(es.pricePerPiecePerDay)) > 1e-6
      || Math.abs(Number(os.minChargePerDay) - Number(es.minChargePerDay)) > 1e-6
      || Number(os.freeStorageDays) !== Number(es.freeStorageDays)
    ) {
      issues.push(`仓租模板费率不一致: ${os.id}`)
    }
  }

  // 3. 地区配送规则对账
  const [omsRdRows, erpRdRows] = await Promise.all([
    prisma.$queryRawUnsafe<
      Array<{ id: string; code: string; label: string; shippingMethod: string; enabled: number | boolean; remark: string | null }>
    >('SELECT id, code, label, shippingMethod, enabled, remark FROM oms_regiondispatchrule ORDER BY id ASC'),
    prisma.erpRegionDispatchRule.findMany({ orderBy: { id: 'asc' } }),
  ])
  const omsRules: RegionDispatchRule[] = omsRdRows.length
    ? normalizeRegionDispatchRules(omsRdRows.map((r) => ({ ...r, enabled: Boolean(r.enabled) })))
    : DEFAULT_REGION_DISPATCH_RULES
  const erpRules: RegionDispatchRule[] = erpRdRows.length
    ? normalizeRegionDispatchRules(erpRdRows.map((r) => ({ ...r, enabled: Boolean(r.enabled), remark: r.remark ?? undefined })))
    : DEFAULT_REGION_DISPATCH_RULES

  console.log(`[3] 地区配送规则: OMS=${omsRdRows.length}, ERP=${erpRdRows.length}`)
  if (omsRdRows.length !== erpRdRows.length) {
    issues.push(`地区配送规则数量不一致: OMS=${omsRdRows.length}, ERP=${erpRdRows.length}`)
  }
  const erpRdMap = new Map<string, RegionDispatchRule>(erpRules.map((r) => [r.id, r] as const))
  for (const or of omsRules) {
    const er = erpRdMap.get(or.id)
    if (!er) {
      issues.push(`ERP 缺失地区规则: ${or.id} (${or.code})`)
    } else if (or.code !== er.code || or.shippingMethod !== er.shippingMethod || or.enabled !== er.enabled) {
      issues.push(`地区规则不一致: ${or.id}`)
    }
  }

  // 4. 客户账户与余额、绑定对账
  const [erpCustomers, omsCustomers, erpBindings] = await Promise.all([
    prisma.customer.findMany({
      select: { id: true, customerCode: true, customerName: true, balance: true, status: true },
      orderBy: { id: 'asc' },
    }),
    prisma.$queryRawUnsafe<
      Array<{
        id: string
        code: string
        name: string
        status: string
        email: string
        contactPhone: string | null
        priceTemplateId: string | null
        priceTemplateByRegion: string | null
        creditBalance: number | null
      }>
    >(
      `SELECT c.id, c.code, c.name, c.status, c.email, c.contactPhone, c.priceTemplateId, c.priceTemplateByRegion, b.creditBalance
       FROM oms_customeraccount c
       LEFT JOIN oms_billingaccount b ON b.customerId = c.id
       ORDER BY c.code ASC`,
    ),
    prisma.erpCustomerPriceTemplateBinding.findMany(),
  ])

  const erpByCode = new Map(erpCustomers.map((c) => [c.customerCode, c] as const))
  const omsByCode = new Map(omsCustomers.map((c) => [c.code, c] as const))
  const erpOnly = erpCustomers.filter((c) => !omsByCode.has(c.customerCode)).map((c) => c.customerCode)
  const omsOnly = omsCustomers.filter((c) => !erpByCode.has(c.code)).map((c) => c.code)

  let balanceDiffCount = 0
  let bindingDiffCount = 0
  let statusDiffCount = 0

  const erpBindingMap = new Map<string, PriceTemplateByRegion>()
  for (const b of erpBindings) {
    const cid = b.customerId.toString()
    const current = erpBindingMap.get(cid) ?? {}
    current[b.regionCode] = b.templateId
    erpBindingMap.set(cid, current)
  }

  for (const ec of erpCustomers) {
    const oc = omsByCode.get(ec.customerCode)
    if (!oc) continue
    const erpBal = Number(ec.balance)
    const omsBal = oc.creditBalance == null ? null : Number(oc.creditBalance)
    if (omsBal != null && Math.abs(erpBal - omsBal) > 0.01) {
      balanceDiffCount += 1
      issues.push(`客户余额差异 ${ec.customerCode}: ERP=${erpBal.toFixed(2)}, OMS=${omsBal.toFixed(2)}`)
    }
    const erpActive = ec.status === 1
    const omsActive = oc.status === 'active'
    if (erpActive !== omsActive) {
      statusDiffCount += 1
      console.warn(`  [提示] 状态差异 ${ec.customerCode}: ERP=${ec.status}, OMS=${oc.status}`)
    }
    const omsBind = resolveCustomerPriceTemplateBindings(
      parseJson<PriceTemplateByRegion | null>(oc.priceTemplateByRegion, null),
      oc.priceTemplateId,
    )
    const erpBind = resolveCustomerPriceTemplateBindings(erpBindingMap.get(ec.id.toString()) ?? null, null)
    if (stableJson(omsBind) !== stableJson(erpBind)) {
      bindingDiffCount += 1
      issues.push(`客户价格模板绑定差异 ${ec.customerCode}: OMS=${JSON.stringify(omsBind)}, ERP=${JSON.stringify(erpBind)}`)
    }
  }

  console.log(
    `[4] 客户主数据: ERP=${erpCustomers.length}, OMS=${omsCustomers.length}, ERP独有=${erpOnly.length}, OMS独有=${omsOnly.length}, 余额差异=${balanceDiffCount}, 状态差异=${statusDiffCount}, 绑定差异=${bindingDiffCount}`,
  )
  if (omsOnly.length > 0) {
    issues.push(`存在 OMS 独有客户未入 ERP: ${omsOnly.join(', ')}`)
  }

  // 5. 抽样试算对账（所有客户 × jhb/cpt/dbn × 卡派/快递/自提）
  const sampleItems = [
    { sku: 'RECON-SMALL', qty: 3 },
    { sku: 'RECON-BULKY', qty: 2 },
  ]
  const sampleDims = new Map<string, SkuDimensions>([
    ['RECON-SMALL', { lengthCm: 15, widthCm: 10, heightCm: 8, weightKg: 0.6 }],
    ['RECON-BULKY', { lengthCm: 50, widthCm: 40, heightCm: 35, weightKg: 3.5 }],
  ])
  let sampleTotalCases = 0
  let sampleMismatchCases = 0

  for (const ec of erpCustomers) {
    const oc = omsByCode.get(ec.customerCode)
    const omsBind = resolveCustomerPriceTemplateBindings(
      parseJson<PriceTemplateByRegion | null>(oc?.priceTemplateByRegion, null),
      oc?.priceTemplateId,
    )
    const erpBind = resolveCustomerPriceTemplateBindings(erpBindingMap.get(ec.id.toString()) ?? null, null)

    for (const region of DEFAULT_SHIPPING_REGION_CODES) {
      for (const method of ['卡派', '快递', '自提'] as const) {
        sampleTotalCases += 1
        const oldCalc = computeAuthoritativeOutboundPreDeduct({
          items: sampleItems,
          shippingMethod: method,
          destRegion: region,
          templates: omsTemplates.length ? omsTemplates : DEFAULT_PRICE_TEMPLATES,
          regionRules: omsRules,
          priceTemplateByRegion: omsBind,
          legacyPriceTemplateId: oc?.priceTemplateId,
          dimensionsBySku: sampleDims,
          nowIso: '2026-01-01T00:00:00.000Z',
        })
        const newCalc = computeAuthoritativeOutboundPreDeduct({
          items: sampleItems,
          shippingMethod: method,
          destRegion: region,
          templates: erpTemplates.length ? erpTemplates : DEFAULT_PRICE_TEMPLATES,
          regionRules: erpRules,
          priceTemplateByRegion: erpBind,
          legacyPriceTemplateId: erpBind.jhb ?? null,
          dimensionsBySku: sampleDims,
          nowIso: '2026-01-01T00:00:00.000Z',
        })
        if (
          !oldCalc
          || !newCalc
          || oldCalc.priceTemplateId !== newCalc.priceTemplateId
          || Math.abs(oldCalc.preDeductTotal - newCalc.preDeductTotal) > 0.001
          || oldCalc.destRegion !== newCalc.destRegion
        ) {
          sampleMismatchCases += 1
          issues.push(
            `抽样试算不一致 (${ec.customerCode}/${region}/${method}): OMS=${oldCalc?.priceTemplateId}:${oldCalc?.preDeductTotal}, ERP=${newCalc?.priceTemplateId}:${newCalc?.preDeductTotal}`,
          )
        }
      }
    }
  }

  console.log(`[5] 抽样试算对账: 总用例=${sampleTotalCases}, 不一致=${sampleMismatchCases}`)

  if (issues.length > 0) {
    console.error('\n❌ 对账发现以下差异:')
    for (const item of issues) console.error('  -', item)
    process.exit(1)
  }

  console.log('\n✅ 全部对账通过：价格模板、仓租模板、地区规则、客户绑定、余额与全量抽样试算结果 100% 一致！')
}

main()
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())
