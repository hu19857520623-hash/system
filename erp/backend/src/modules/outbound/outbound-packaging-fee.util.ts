import { BadRequestException } from '@nestjs/common'

export type PackagingFeeRule = {
  originalCartonFree?: boolean
  customerCartonFree?: boolean
  customMode?: 'none' | 'fixed' | 'volume'
  customFixedAmount?: number
  customRatePerCbm?: number
}

export type PackagingCartonInput = {
  packMode?: 'standard' | 'custom' | 'original' | 'customer' | string | null
  specCode?: string | null
  specName?: string | null
  unitPrice?: number | null
  lengthCm: number
  widthCm: number
  heightCm: number
  volumeCbm?: number
}

export type PackagingFeeLine = {
  type: 'packaging'
  label: string
  amount: number
  detail: string
  chargeType: 'packaging'
}

function round2(n: number) {
  return Math.round(n * 100) / 100
}

function money(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

export function normalizePackagingRule(raw?: PackagingFeeRule | null): PackagingFeeRule {
  const mode = raw?.customMode === 'fixed' || raw?.customMode === 'volume' ? raw.customMode : 'none'
  return {
    originalCartonFree: raw?.originalCartonFree !== false,
    customerCartonFree: raw?.customerCartonFree !== false,
    customMode: mode,
    customFixedAmount: money(raw?.customFixedAmount) ?? 0,
    customRatePerCbm: money(raw?.customRatePerCbm) ?? 0,
  }
}

export function calculatePackagingFees(params: {
  cartons: PackagingCartonInput[]
  skipPack?: boolean
  rule?: PackagingFeeRule | null
}): { lines: PackagingFeeLine[]; total: number } {
  const rule = normalizePackagingRule(params.rule)
  if (params.skipPack || !params.cartons.length) {
    return { lines: [], total: 0 }
  }

  const lines: PackagingFeeLine[] = []
  params.cartons.forEach((carton, index) => {
    const mode = String(carton.packMode || (carton.specCode ? 'standard' : 'custom')).trim() || 'custom'
    const cartonNo = index + 1
    if (mode === 'original') {
      if (!rule.originalCartonFree) {
        throw new BadRequestException('原箱发货未配置免收纸箱费，请先在出库收费模板中完成包材收费配置')
      }
      lines.push({
        type: 'packaging',
        label: '纸箱包材费',
        amount: 0,
        detail: `第 ${cartonNo} 箱 · 原箱发货 · 按模板免收纸箱费`,
        chargeType: 'packaging',
      })
      return
    }
    if (mode === 'customer') {
      if (!rule.customerCartonFree) {
        throw new BadRequestException('客户自备纸箱未配置免收纸箱费，请先在出库收费模板中完成包材收费配置')
      }
      lines.push({
        type: 'packaging',
        label: '纸箱包材费',
        amount: 0,
        detail: `第 ${cartonNo} 箱 · 客户自备纸箱 · 按模板免收纸箱费`,
        chargeType: 'packaging',
      })
      return
    }
    if (mode === 'standard') {
      const unitPrice = money(carton.unitPrice)
      if (!carton.specCode) throw new BadRequestException(`第 ${cartonNo} 箱请选择纸箱规格`)
      if (unitPrice == null) {
        throw new BadRequestException(`第 ${cartonNo} 箱纸箱规格 ${carton.specCode} 尚未配置收费单价`)
      }
      lines.push({
        type: 'packaging',
        label: '纸箱包材费',
        amount: round2(unitPrice),
        detail: `第 ${cartonNo} 箱 · ${carton.specName || carton.specCode} · ¥${round2(unitPrice).toFixed(2)}`,
        chargeType: 'packaging',
      })
      return
    }

    if (rule.customMode === 'fixed') {
      const amount = round2(rule.customFixedAmount || 0)
      lines.push({
        type: 'packaging',
        label: '纸箱包材费',
        amount,
        detail: `第 ${cartonNo} 箱 · 自定义尺寸 · 固定收费 ¥${amount.toFixed(2)}`,
        chargeType: 'packaging',
      })
      return
    }
    if (rule.customMode === 'volume') {
      const volume = Number(carton.volumeCbm) || (carton.lengthCm * carton.widthCm * carton.heightCm) / 1_000_000
      const amount = round2(volume * (rule.customRatePerCbm || 0))
      lines.push({
        type: 'packaging',
        label: '纸箱包材费',
        amount,
        detail: `第 ${cartonNo} 箱 · 自定义尺寸 · ${volume.toFixed(6)} m³ × ¥${(rule.customRatePerCbm || 0).toFixed(2)}/m³`,
        chargeType: 'packaging',
      })
      return
    }
    throw new BadRequestException(`第 ${cartonNo} 箱为自定义尺寸，请先在出库收费模板中配置自定义纸箱收费规则`)
  })

  const charged = lines.filter((line) => line.amount > 0)
  return { lines: charged.length ? charged : lines.filter((line) => line.amount === 0 && /免收/.test(line.detail)), total: round2(lines.reduce((sum, line) => sum + line.amount, 0)) }
}
