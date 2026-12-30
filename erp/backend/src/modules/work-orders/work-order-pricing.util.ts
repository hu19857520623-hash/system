import { BadRequestException } from '@nestjs/common'
import {
  WORK_ORDER_BILLING_MODE_LABELS,
  WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES,
  WORK_ORDER_SERVICE_LABELS,
  isWorkOrderBillingMode,
  isWorkOrderServiceType,
  type WorkOrderBillingMode,
  type WorkOrderServiceType,
} from '@erp/shared/work-orders'

export interface TemplateRuleLike {
  serviceType: string
  enabled: boolean
  billingMode: string
  unitPrice: number | null
  remark?: string | null
}

export interface TemplateLike {
  id: number
  templateName: string
  customerId: number | null
  warehouseCode: string
  currency: string
  effectiveAt: Date
  status: string
  version: number
  items: TemplateRuleLike[]
}

export interface WorkOrderPriceInput {
  serviceType: WorkOrderServiceType
  applyQty?: number | null
  actualQty?: number | null
  skuCount?: number | null
  photoCount?: number | null
  durationMinutes?: number | null
  manualQuoteAmount?: number | null
}

export interface WorkOrderPriceResult {
  templateId: number
  templateName: string
  templateVersion: number
  currency: string
  serviceType: WorkOrderServiceType
  serviceLabel: string
  billingMode: WorkOrderBillingMode
  billingModeLabel: string
  unitPrice: number | null
  billableQty: number
  qtySource: string
  amount: number | null
  isManualQuote: boolean
  formulaText: string
}

export function toMoneyCents(value: number | string | null | undefined): number {
  if (value === null || value === undefined || value === '') return Number.NaN
  const raw = typeof value === 'number' ? (Number.isFinite(value) ? value.toFixed(6) : '') : String(value).trim()
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return Number.NaN
  const negative = raw.startsWith('-')
  const [whole, frac = ''] = (negative ? raw.slice(1) : raw).split('.')
  const padded = frac.padEnd(3, '0')
  let cents = Number(whole) * 100 + Number(padded.slice(0, 2))
  if (Number(padded[2]) >= 5) cents += 1
  if (!Number.isSafeInteger(cents)) return Number.NaN
  return negative ? -cents : cents
}

export function roundMoney(value: number): number {
  const cents = toMoneyCents(value)
  if (!Number.isFinite(cents)) return 0
  return cents / 100
}

/**
 * 从候选启用模板中按优先级挑选当前生效模板：
 * 1. 指定客户 + 指定仓库 + 已到生效时间
 * 2. 全部客户(customerId=null) + 指定仓库 + 已到生效时间
 */
export function pickEffectiveTemplate(
  candidates: TemplateLike[],
  customerId: number,
  warehouseCode: string,
  now = new Date(),
): TemplateLike | null {
  const wh = String(warehouseCode || '').trim()
  const activeEffective = candidates.filter(
    (tpl) =>
      tpl.status === 'active'
      && tpl.warehouseCode === wh
      && tpl.effectiveAt.getTime() <= now.getTime(),
  )
  const customerSpecific = activeEffective
    .filter((tpl) => tpl.customerId === customerId)
    .sort((a, b) => b.effectiveAt.getTime() - a.effectiveAt.getTime() || b.id - a.id)[0]
  if (customerSpecific) return customerSpecific

  const globalDefault = activeEffective
    .filter((tpl) => tpl.customerId === null)
    .sort((a, b) => b.effectiveAt.getTime() - a.effectiveAt.getTime() || b.id - a.id)[0]
  return globalDefault || null
}

/**
 * 按模板与数量规则计算工单费用：
 * - 优先取 actualQty，没有实际数量时取 applyQty
 * - 模板缺失或该服务未启用/未定价时直接抛出明确异常，不允许静默按 0 元处理
 */
export function calculateWorkOrderFee(
  template: TemplateLike | null,
  input: WorkOrderPriceInput,
  mode: 'estimate' | 'complete',
): WorkOrderPriceResult {
  if (!isWorkOrderServiceType(input.serviceType)) {
    throw new BadRequestException('不支持的工单服务类型')
  }
  const serviceLabel = WORK_ORDER_SERVICE_LABELS[input.serviceType]
  if (!template) {
    throw new BadRequestException('当前客户在该仓库暂无生效中的工单收费模板，请联系仓库/财务配置后再提交')
  }
  const rule = template.items.find((item) => item.serviceType === input.serviceType)
  if (!rule || !rule.enabled) {
    throw new BadRequestException(`收费模板「${template.templateName}」未对「${serviceLabel}」启用定价，不允许提交`)
  }
  if (!isWorkOrderBillingMode(rule.billingMode)) {
    throw new BadRequestException(`收费模板「${template.templateName}」的计费方式配置无效`)
  }

  const billingMode = rule.billingMode
  const billingModeLabel = WORK_ORDER_BILLING_MODE_LABELS[billingMode]

  if (billingMode === 'manual_quote') {
    if (input.serviceType !== 'other_service') {
      throw new BadRequestException('仅「其它服务」支持人工报价')
    }
    if (mode === 'estimate') {
      return {
        templateId: template.id,
        templateName: template.templateName,
        templateVersion: template.version,
        currency: template.currency,
        serviceType: input.serviceType,
        serviceLabel,
        billingMode,
        billingModeLabel,
        unitPrice: null,
        billableQty: 1,
        qtySource: 'manual',
        amount: null,
        isManualQuote: true,
        formulaText: '人工报价（处理完成时由仓库确认最终金额）',
      }
    }
    const quoteCents = toMoneyCents(input.manualQuoteAmount)
    if (!Number.isFinite(quoteCents) || quoteCents <= 0) {
      throw new BadRequestException('「其它服务」采用人工报价，完成时必须填写大于 0 的确认金额')
    }
    const amount = quoteCents / 100
    return {
      templateId: template.id,
      templateName: template.templateName,
      templateVersion: template.version,
      currency: template.currency,
      serviceType: input.serviceType,
      serviceLabel,
      billingMode,
      billingModeLabel,
      unitPrice: amount,
      billableQty: 1,
      qtySource: 'manual',
      amount,
      isManualQuote: true,
      formulaText: `人工报价确认：${template.currency} ${amount.toFixed(2)}`,
    }
  }

  const unitPriceCents = rule.unitPrice != null ? toMoneyCents(rule.unitPrice) : Number.NaN
  if (!Number.isFinite(unitPriceCents) || unitPriceCents <= 0) {
    throw new BadRequestException(`收费模板「${template.templateName}」中「${serviceLabel}」未设置有效单价，不允许按 0 元提交`)
  }
  const unitPrice = unitPriceCents / 100

  const hasActual = input.actualQty != null && Number(input.actualQty) > 0
  const applyQty = Math.max(1, Math.floor(Number(input.applyQty || 1)))
  const actualQty = hasActual ? Math.floor(Number(input.actualQty)) : null

  let billableQty = 1
  let qtySource = 'apply'

  switch (billingMode) {
    case 'per_order':
      billableQty = 1
      qtySource = 'order'
      break
    case 'per_sku': {
      if (hasActual) {
        billableQty = actualQty!
        qtySource = 'actual'
      } else {
        const skuCount = Number(input.skuCount || 0)
        if (skuCount > 0) {
          billableQty = Math.floor(skuCount)
          qtySource = 'sku_count'
        } else {
          billableQty = applyQty
          qtySource = 'apply'
        }
      }
      break
    }
    case 'per_photo': {
      if (hasActual) {
        billableQty = actualQty!
        qtySource = 'actual'
      } else if (mode === 'complete' && Number(input.photoCount || 0) > 0) {
        billableQty = Math.floor(Number(input.photoCount))
        qtySource = 'photo_count'
      } else {
        billableQty = applyQty
        qtySource = 'apply'
      }
      break
    }
    case 'per_duration': {
      const duration = Number(input.durationMinutes || 0)
      if (Number.isFinite(duration) && duration > 0) {
        billableQty = Math.max(1, Math.ceil(duration))
        qtySource = 'duration'
      } else if (mode === 'complete') {
        throw new BadRequestException('当前服务采用「按时长（分钟）」计费，完成前必须填写大于 0 的视频时长（分钟）')
      } else {
        billableQty = applyQty
        qtySource = 'apply'
      }
      break
    }
    case 'per_time':
    case 'per_piece':
    default: {
      billableQty = actualQty ?? applyQty
      qtySource = hasActual ? 'actual' : 'apply'
      break
    }
  }

  const totalCents = unitPriceCents * billableQty
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    throw new BadRequestException('计费金额无效或超出支持范围，请核对单价与数量')
  }
  const amount = totalCents / 100
  return {
    templateId: template.id,
    templateName: template.templateName,
    templateVersion: template.version,
    currency: template.currency,
    serviceType: input.serviceType,
    serviceLabel,
    billingMode,
    billingModeLabel,
    unitPrice,
    billableQty,
    qtySource,
    amount,
    isManualQuote: false,
    formulaText: `${template.currency} ${unitPrice.toFixed(2)} × ${billableQty}（${billingModeLabel}）= ${template.currency} ${amount.toFixed(2)}`,
  }
}

export function validateTemplateItems(
  items: {
    serviceType: string
    enabled: boolean
    billingMode: string
    unitPrice?: number | null
    remark?: string | null
  }[],
) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new BadRequestException('请至少配置一项服务类型定价')
  }
  const seen = new Set<string>()
  let enabledCount = 0
  for (const item of items) {
    if (!isWorkOrderServiceType(item.serviceType)) {
      throw new BadRequestException(`无效的服务类型：${item.serviceType}`)
    }
    if (seen.has(item.serviceType)) {
      throw new BadRequestException(`服务类型重复：${WORK_ORDER_SERVICE_LABELS[item.serviceType]}`)
    }
    seen.add(item.serviceType)
    if (!isWorkOrderBillingMode(item.billingMode)) {
      throw new BadRequestException(`服务「${WORK_ORDER_SERVICE_LABELS[item.serviceType]}」的计费方式无效`)
    }
    const allowed = WORK_ORDER_SERVICE_ALLOWED_BILLING_MODES[item.serviceType]
    if (!allowed.includes(item.billingMode)) {
      throw new BadRequestException(
        `服务「${WORK_ORDER_SERVICE_LABELS[item.serviceType]}」不支持计费方式「${WORK_ORDER_BILLING_MODE_LABELS[item.billingMode]}」`,
      )
    }
    if (item.enabled) {
      enabledCount += 1
      if (item.billingMode !== 'manual_quote') {
        const price = Number(item.unitPrice)
        if (!Number.isFinite(price) || price <= 0) {
          throw new BadRequestException(`已启用的服务「${WORK_ORDER_SERVICE_LABELS[item.serviceType]}」必须填写大于 0 的单价`)
        }
      }
    }
  }
  if (enabledCount === 0) {
    throw new BadRequestException('请至少启用一项服务类型的定价')
  }
}

export interface CreatePayloadValidationInput {
  serviceType: WorkOrderServiceType
  sku?: string | null
  boxNo?: string | null
  applyQty?: number | null
  servicePayload?: Record<string, unknown> | null
  hasLabelAttachment?: boolean
}

export function validateCreatePayloadByService(input: CreatePayloadValidationInput) {
  const payload = input.servicePayload || {}
  const str = (key: string) => String(payload[key] ?? '').trim()
  const sku = String(input.sku || str('sku')).trim()
  const boxNo = String(input.boxNo || str('boxNo')).trim()
  const qty = Number(input.applyQty)

  switch (input.serviceType) {
    case 'replace_label': {
      if (!sku) throw new BadRequestException('「更换标签」必须填写 SKU')
      if (!Number.isInteger(qty) || qty <= 0) throw new BadRequestException('「更换标签」必须填写大于 0 的数量')
      if (!str('operationNote')) throw new BadRequestException('「更换标签」必须填写操作说明')
      if (!str('labelRequirement') && !input.hasLabelAttachment) {
        throw new BadRequestException('「更换标签」请填写标签要求或上传新标签文件')
      }
      break
    }
    case 'inspect_sku':
    case 'verify_sku':
    case 'repack_outer': {
      const label = WORK_ORDER_SERVICE_LABELS[input.serviceType]
      if (!sku) throw new BadRequestException(`「${label}」必须填写 SKU`)
      if (!Number.isInteger(qty) || qty <= 0) throw new BadRequestException(`「${label}」必须填写大于 0 的数量`)
      if (!str('operationNote')) throw new BadRequestException(`「${label}」必须填写操作说明`)
      break
    }
    case 'stocktake': {
      const scope = str('stocktakeScope')
      if (!['warehouse', 'location', 'sku'].includes(scope)) {
        throw new BadRequestException('「盘点」必须选择盘点范围（仓库 / 库位 / SKU）')
      }
      if (scope === 'location' && !str('locationCodes')) {
        throw new BadRequestException('按库位盘点时请填写盘点库位')
      }
      if (scope === 'sku' && !sku && !str('skuList')) {
        throw new BadRequestException('按 SKU 盘点时请填写盘点 SKU')
      }
      break
    }
    case 'take_photo':
    case 'take_video': {
      const label = WORK_ORDER_SERVICE_LABELS[input.serviceType]
      if (!sku && !boxNo) throw new BadRequestException(`「${label}」必须填写 SKU 或箱号`)
      if (!str('shootRequirement')) throw new BadRequestException(`「${label}」必须填写拍摄要求`)
      if (!Number.isInteger(qty) || qty <= 0) throw new BadRequestException(`「${label}」必须填写大于 0 的数量`)
      break
    }
    case 'other_service': {
      if (!str('serviceDescription')) throw new BadRequestException('「其它服务」必须填写服务说明')
      if (!Number.isInteger(qty) || qty <= 0) throw new BadRequestException('「其它服务」必须填写大于 0 的数量')
      break
    }
  }
}

export interface CompletionValidationInput {
  serviceType: WorkOrderServiceType
  actualQty?: number | null
  resultSummary?: string | null
  checkResult?: string | null
  diffRemark?: string | null
  photoCount: number
  videoCount: number
}

export function validateCompletionByService(input: CompletionValidationInput) {
  switch (input.serviceType) {
    case 'take_photo':
      if (input.photoCount <= 0) {
        throw new BadRequestException('「拍照」工单完成前必须上传至少 1 张回传照片')
      }
      break
    case 'take_video':
      if (input.videoCount <= 0) {
        throw new BadRequestException('「拍视频」工单完成前必须上传至少 1 个回传视频')
      }
      break
    case 'stocktake':
    case 'inspect_sku':
    case 'verify_sku':
      if (!String(input.checkResult || '').trim()) {
        throw new BadRequestException(`「${WORK_ORDER_SERVICE_LABELS[input.serviceType]}」工单完成前必须填写核对结果`)
      }
      if (!String(input.diffRemark || '').trim()) {
        throw new BadRequestException(`「${WORK_ORDER_SERVICE_LABELS[input.serviceType]}」工单完成前必须填写差异说明（无差异请填“无差异”）`)
      }
      break
    case 'replace_label':
    case 'repack_outer':
      if (input.actualQty == null || !Number.isInteger(Number(input.actualQty)) || Number(input.actualQty) <= 0) {
        throw new BadRequestException(`「${WORK_ORDER_SERVICE_LABELS[input.serviceType]}」工单完成前必须填写大于 0 的实际处理数量`)
      }
      break
    case 'other_service':
      if (!String(input.resultSummary || '').trim()) {
        throw new BadRequestException('「其它服务」工单完成前必须填写处理结果')
      }
      break
  }
}
