import {
  calculateWorkOrderFee,
  pickEffectiveTemplate,
  roundMoney,
  toMoneyCents,
  validateCompletionByService,
  validateCreatePayloadByService,
  validateTemplateItems,
  type TemplateLike,
} from './work-order-pricing.util'

function makeTemplate(overrides: Partial<TemplateLike> = {}): TemplateLike {
  return {
    id: 1,
    templateName: 'JHB 标准模板',
    customerId: null,
    warehouseCode: 'WMS-JHB-01',
    currency: 'CNY',
    effectiveAt: new Date('2026-01-01T00:00:00Z'),
    status: 'active',
    version: 1,
    items: [
      { serviceType: 'other_service', enabled: true, billingMode: 'manual_quote', unitPrice: null },
      { serviceType: 'replace_label', enabled: true, billingMode: 'per_piece', unitPrice: 2.5 },
      { serviceType: 'stocktake', enabled: true, billingMode: 'per_sku', unitPrice: 10 },
      { serviceType: 'inspect_sku', enabled: true, billingMode: 'per_piece', unitPrice: 1.5 },
      { serviceType: 'take_photo', enabled: true, billingMode: 'per_photo', unitPrice: 5 },
      { serviceType: 'take_video', enabled: true, billingMode: 'per_duration', unitPrice: 20 },
      { serviceType: 'repack_outer', enabled: true, billingMode: 'per_order', unitPrice: 30 },
      { serviceType: 'verify_sku', enabled: false, billingMode: 'per_piece', unitPrice: 3 },
    ],
    ...overrides,
  }
}

describe('work-order-pricing.util', () => {
  it('prefers customer-specific active effective template over global template', () => {
    const now = new Date('2026-12-29T00:00:00Z')
    const globalTpl = makeTemplate({ id: 1, customerId: null })
    const customerTpl = makeTemplate({ id: 2, customerId: 10, templateName: 'VIP 专属模板', version: 2 })
    const futureTpl = makeTemplate({ id: 3, customerId: 10, effectiveAt: new Date('2027-01-01T00:00:00Z') })
    const disabledTpl = makeTemplate({ id: 4, customerId: 10, status: 'disabled' })

    expect(pickEffectiveTemplate([globalTpl, futureTpl, disabledTpl], 10, 'WMS-JHB-01', now)?.id).toBe(1)
    expect(pickEffectiveTemplate([globalTpl, customerTpl, futureTpl], 10, 'WMS-JHB-01', now)?.id).toBe(2)
    expect(pickEffectiveTemplate([globalTpl], 10, 'LW-SZ-01', now)).toBeNull()
  })

  it('rejects missing template, disabled service, or zero price (no silent 0 yuan)', () => {
    const tpl = makeTemplate()
    expect(() => calculateWorkOrderFee(null, { serviceType: 'replace_label', applyQty: 5 }, 'estimate')).toThrow('暂无生效中的工单收费模板')
    expect(() => calculateWorkOrderFee(tpl, { serviceType: 'verify_sku', applyQty: 5 }, 'estimate')).toThrow('未对「核对sku」启用定价')
    const zeroTpl = makeTemplate({
      items: [{ serviceType: 'replace_label', enabled: true, billingMode: 'per_piece', unitPrice: 0 }],
    })
    expect(() => calculateWorkOrderFee(zeroTpl, { serviceType: 'replace_label', applyQty: 5 }, 'estimate')).toThrow('不允许按 0 元提交')
  })

  it('prioritizes actualQty over applyQty and falls back to applyQty', () => {
    const tpl = makeTemplate()
    const est = calculateWorkOrderFee(tpl, { serviceType: 'replace_label', applyQty: 10 }, 'estimate')
    expect(est.amount).toBe(25)
    expect(est.qtySource).toBe('apply')

    const doneWithActual = calculateWorkOrderFee(tpl, { serviceType: 'replace_label', applyQty: 10, actualQty: 8 }, 'complete')
    expect(doneWithActual.amount).toBe(20)
    expect(doneWithActual.qtySource).toBe('actual')
    expect(doneWithActual.templateVersion).toBe(1)

    const doneWithoutActual = calculateWorkOrderFee(tpl, { serviceType: 'replace_label', applyQty: 10 }, 'complete')
    expect(doneWithoutActual.amount).toBe(25)
    expect(doneWithoutActual.qtySource).toBe('apply')
  })

  it('supports per_photo, per_duration, per_sku, per_order, and manual_quote for other_service', () => {
    const tpl = makeTemplate()
    expect(calculateWorkOrderFee(tpl, { serviceType: 'take_photo', applyQty: 2, photoCount: 4 }, 'complete').amount).toBe(20)
    // per_duration: must use durationMinutes and NEVER be overridden by actualQty (video count)
    const videoRes = calculateWorkOrderFee(
      tpl,
      { serviceType: 'take_video', applyQty: 1, actualQty: 1, durationMinutes: 2.3 },
      'complete',
    )
    expect(videoRes.amount).toBe(60)
    expect(videoRes.billableQty).toBe(3)
    expect(videoRes.qtySource).toBe('duration')
    expect(() =>
      calculateWorkOrderFee(tpl, { serviceType: 'take_video', applyQty: 1, actualQty: 1 }, 'complete'),
    ).toThrow('视频时长')

    // per_sku: uses skuCount when actualQty is absent, prioritizes actualQty when provided (e.g. whole-warehouse stocktake)
    expect(calculateWorkOrderFee(tpl, { serviceType: 'stocktake', applyQty: 1, skuCount: 3 }, 'complete').amount).toBe(30)
    const stocktakeActual = calculateWorkOrderFee(
      tpl,
      { serviceType: 'stocktake', applyQty: 1, skuCount: 0, actualQty: 50 },
      'complete',
    )
    expect(stocktakeActual.amount).toBe(500)
    expect(stocktakeActual.qtySource).toBe('actual')

    expect(calculateWorkOrderFee(tpl, { serviceType: 'repack_outer', applyQty: 99 }, 'complete').amount).toBe(30)

    const estOther = calculateWorkOrderFee(tpl, { serviceType: 'other_service', applyQty: 1 }, 'estimate')
    expect(estOther.isManualQuote).toBe(true)
    expect(estOther.amount).toBeNull()

    expect(() => calculateWorkOrderFee(tpl, { serviceType: 'other_service', applyQty: 1 }, 'complete')).toThrow('人工报价')
    const doneOther = calculateWorkOrderFee(tpl, { serviceType: 'other_service', applyQty: 1, manualQuoteAmount: 188.5 }, 'complete')
    expect(doneOther.amount).toBe(188.5)
    expect(doneOther.isManualQuote).toBe(true)

    // Integer-cent rounding precision (avoid binary float 10.005 -> 10.00 error)
    expect(toMoneyCents(10.005)).toBe(1001)
    expect(roundMoney(10.005)).toBe(10.01)
    expect(roundMoney(19.99 * 3)).toBe(59.97)
  })

  it('separates old completed snapshot from new template version pricing', () => {
    const v1 = makeTemplate({ version: 1 })
    const v2 = makeTemplate({
      version: 2,
      items: v1.items.map((it) => (it.serviceType === 'replace_label' ? { ...it, unitPrice: 4 } : it)),
    })
    const completedOrderFee = calculateWorkOrderFee(v1, { serviceType: 'replace_label', applyQty: 10, actualQty: 10 }, 'complete')
    const nextOrderFee = calculateWorkOrderFee(v2, { serviceType: 'replace_label', applyQty: 10, actualQty: 10 }, 'complete')
    expect(completedOrderFee.amount).toBe(25)
    expect(completedOrderFee.templateVersion).toBe(1)
    expect(nextOrderFee.amount).toBe(40)
    expect(nextOrderFee.templateVersion).toBe(2)
  })

  it('validates template items, creation payloads, and completion requirements by service type', () => {
    expect(() => validateTemplateItems([{ serviceType: 'replace_label', enabled: true, billingMode: 'manual_quote', unitPrice: null }])).toThrow('不支持计费方式')
    expect(() => validateCreatePayloadByService({ serviceType: 'replace_label', sku: 'SKU1', applyQty: 5, servicePayload: { operationNote: '换标' }, hasLabelAttachment: false })).toThrow('标签要求或上传新标签')
    expect(() => validateCreatePayloadByService({ serviceType: 'take_photo', applyQty: 2, servicePayload: { shootRequirement: '拍外箱' } })).toThrow('SKU 或箱号')
    expect(() => validateCompletionByService({ serviceType: 'take_photo', photoCount: 0, videoCount: 0 })).toThrow('上传至少 1 张回传照片')
    expect(() => validateCompletionByService({ serviceType: 'take_video', photoCount: 0, videoCount: 0 })).toThrow('上传至少 1 个回传视频')
    expect(() => validateCompletionByService({ serviceType: 'verify_sku', checkResult: '一致', diffRemark: '', photoCount: 0, videoCount: 0 })).toThrow('差异说明')
    expect(() => validateCompletionByService({ serviceType: 'replace_label', actualQty: null, photoCount: 0, videoCount: 0 })).toThrow('实际处理数量')
    expect(() => validateCompletionByService({ serviceType: 'other_service', resultSummary: '', photoCount: 0, videoCount: 0 })).toThrow('处理结果')
  })
})
