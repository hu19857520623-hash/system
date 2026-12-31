import type { OmsOutboundFeeTemplateSnapshot } from '../../common/oms-sync-meta.util'

export type OutboundActualFeeLine = {
  type: 'handling' | 'shipping' | 'packaging'
  label: string
  amount: number
  detail: string
  chargeType: 'handling' | 'outbound_ship' | 'packaging'
}

const DEFAULT_VOLUMETRIC_RATIO = 4000

const DEFAULT_SNAPSHOT: OmsOutboundFeeTemplateSnapshot = {
  handling: { perOrderBase: 8, perUnit: 1.2, perSkuLine: 2 },
  shipping: { mode: 'weight', volumetricRatio: DEFAULT_VOLUMETRIC_RATIO, ratePerKg: 2.32, minCharge: 30 },
  pickup: { perOrder: 12, perUnit: 0.8, minCharge: 10 },
  shippingMethod: '卡派',
  destRegion: 'jhb',
}

function billingWeightKg(totalVolumeM3: number, totalWeightKg: number, ratio: number): number {
  const r = ratio > 0 ? ratio : DEFAULT_VOLUMETRIC_RATIO
  return Math.max(totalWeightKg, (totalVolumeM3 * 1_000_000) / r)
}

export function resolveFeeTemplateSnapshot(
  preDeductSnapshot?: OmsOutboundFeeTemplateSnapshot | null,
  meta?: { shippingMethod?: string; destRegion?: string },
): OmsOutboundFeeTemplateSnapshot {
  if (preDeductSnapshot?.handling && preDeductSnapshot?.shipping) {
    return {
      ...DEFAULT_SNAPSHOT,
      ...preDeductSnapshot,
      shippingMethod: preDeductSnapshot.shippingMethod || meta?.shippingMethod || DEFAULT_SNAPSHOT.shippingMethod,
      destRegion: preDeductSnapshot.destRegion || meta?.destRegion || DEFAULT_SNAPSHOT.destRegion,
      packaging: preDeductSnapshot.packaging,
    }
  }
  return {
    ...DEFAULT_SNAPSHOT,
    shippingMethod: meta?.shippingMethod || DEFAULT_SNAPSHOT.shippingMethod,
    destRegion: meta?.destRegion || DEFAULT_SNAPSHOT.destRegion,
  }
}

export function calculateOutboundActualFees(params: {
  totalVolumeM3: number
  totalWeightKg: number
  totalQty: number
  skuLineCount: number
  snapshot: OmsOutboundFeeTemplateSnapshot
}): { lines: OutboundActualFeeLine[]; total: number } {
  const { totalVolumeM3, totalWeightKg, totalQty, skuLineCount, snapshot } = params
  const destRegion = (snapshot.destRegion || 'jhb').toUpperCase()
  const shippingMethod = snapshot.shippingMethod || '卡派'
  const pickupOnly = shippingMethod === '自提'

  const handlingAmount = round2(
    snapshot.handling.perOrderBase
    + snapshot.handling.perUnit * totalQty
    + snapshot.handling.perSkuLine * skuLineCount,
  )

  const lines: OutboundActualFeeLine[] = [{
    type: 'handling',
    label: '操作费',
    amount: handlingAmount,
    detail: `实测 · 基础 ¥${snapshot.handling.perOrderBase} + ${totalQty} 件 × ¥${snapshot.handling.perUnit} + ${skuLineCount} SKU × ¥${snapshot.handling.perSkuLine}`,
    chargeType: 'handling',
  }]

  if (pickupOnly) {
    const pickup = snapshot.pickup || DEFAULT_SNAPSHOT.pickup!
    const amount = round2(Math.max(pickup.minCharge, pickup.perOrder + pickup.perUnit * totalQty))
    lines.push({
      type: 'shipping',
      label: '自提费',
      amount,
      detail: `实测 · ${destRegion} · 自提 · 基础 ¥${pickup.perOrder} + ${totalQty} 件 × ¥${pickup.perUnit}`,
      chargeType: 'outbound_ship',
    })
  } else {
    const channel = shippingMethod === '卡派' ? '卡派' : '快递'
    const rule = snapshot.shipping
    const ratio = Number.isFinite(rule.volumetricRatio) && (rule.volumetricRatio ?? 0) > 0
      ? rule.volumetricRatio! : DEFAULT_VOLUMETRIC_RATIO
    const billKg = billingWeightKg(totalVolumeM3, totalWeightKg, ratio)
    // Legacy volume templates use an equivalent kg rate, then the same weight comparison.
    const ratePerKg = rule.ratePerKg ?? (rule.mode === 'volume' && rule.ratePerCbm != null
      ? round2(rule.ratePerCbm * ratio / 1_000_000) : 0)
    const weightCharge = billKg * ratePerKg
    const amount = round2(Math.max(rule.minCharge, weightCharge))
    const detail = `实测 · ${destRegion} · ${channel} · 实重 ${totalWeightKg.toFixed(2)} kg / 抛重 ${(totalVolumeM3 * 1_000_000 / ratio).toFixed(2)} kg（抛重比 ${ratio}），取大计费 ${billKg.toFixed(2)} kg × ¥${ratePerKg}/kg = ¥${round2(weightCharge).toFixed(2)}；最低收费 ¥${rule.minCharge.toFixed(2)}，应收 ¥${amount.toFixed(2)}`
    lines.push({
      type: 'shipping',
      label: '物流费',
      amount,
      detail,
      chargeType: 'outbound_ship',
    })
  }

  return { lines, total: round2(lines.reduce((s, l) => s + l.amount, 0)) }
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}
