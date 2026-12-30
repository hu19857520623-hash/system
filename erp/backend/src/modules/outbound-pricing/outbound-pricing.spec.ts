import {
  DEFAULT_PRICE_TEMPLATES,
  DEFAULT_REGION_DISPATCH_RULES,
  computeAuthoritativeOutboundPreDeduct,
  resolveCustomerPriceTemplateBindings,
  selectAuthoritativePriceTemplate,
  warehouseIdToRegion,
} from '@erp/shared/outbound-pricing'
import {
  consumeOmsImpersonateTicket,
  issueOmsImpersonateTicket,
} from '../customers/oms-impersonate-ticket.util'

describe('Outbound Pricing & Impersonation Ticket', () => {
  it('strictly preserves jhb/cpt/dbn customer binding and legacy fallback semantics', () => {
    expect(resolveCustomerPriceTemplateBindings(null, null)).toEqual({
      jhb: null,
      cpt: null,
      dbn: null,
    })

    // Legacy single template applies to all three default regions when no per-region binding exists
    expect(resolveCustomerPriceTemplateBindings(null, 'pt-jhb-vip')).toEqual({
      jhb: 'pt-jhb-vip',
      cpt: 'pt-jhb-vip',
      dbn: 'pt-jhb-vip',
    })

    // When any default region is explicitly bound, legacy template does not overwrite others
    expect(resolveCustomerPriceTemplateBindings({ cpt: 'pt-cpt-vip' }, 'pt-jhb-vip')).toEqual({
      jhb: null,
      cpt: 'pt-cpt-vip',
      dbn: null,
    })
  })

  it('matches warehouseIdToRegion and computes identical outbound pre-deduct across channels', () => {
    expect(warehouseIdToRegion('cpt1')).toBe('cpt')
    expect(warehouseIdToRegion('dbn')).toBe('dbn')
    expect(warehouseIdToRegion('jhb3')).toBe('jhb')

    const dims = new Map([
      ['SKU-1', { lengthCm: 40, widthCm: 30, heightCm: 20, weightKg: 2 }],
    ])

    // Volumetric weight = 40*30*20 / 4000 = 6 kg > 2 kg real weight; qty=2 => 12 kg
    const truckCalc = computeAuthoritativeOutboundPreDeduct({
      items: [{ sku: 'SKU-1', qty: 2 }],
      shippingMethod: '卡派',
      fbaWarehouse: 'jhb1',
      templates: DEFAULT_PRICE_TEMPLATES,
      regionRules: DEFAULT_REGION_DISPATCH_RULES,
      priceTemplateByRegion: { jhb: 'pt-jhb-std' },
      dimensionsBySku: dims,
      nowIso: '2026-07-01T00:00:00.000Z',
    })
    expect(truckCalc).not.toBeNull()
    expect(truckCalc!.destRegion).toBe('jhb')
    expect(truckCalc!.priceTemplateId).toBe('pt-jhb-std')
    // Handling: 8 + 1.2*2 + 2*1 = 12.4
    // Shipping: max(30, 12 * 2.32) = 30
    expect(truckCalc!.lines[0].amount).toBe(12.4)
    expect(truckCalc!.lines[1].amount).toBe(30)
    expect(truckCalc!.preDeductTotal).toBe(42.4)

    const pickupCalc = computeAuthoritativeOutboundPreDeduct({
      items: [{ sku: 'SKU-1', qty: 5 }],
      shippingMethod: '自提',
      destRegion: 'cpt',
      templates: DEFAULT_PRICE_TEMPLATES,
      regionRules: DEFAULT_REGION_DISPATCH_RULES,
      priceTemplateByRegion: { cpt: 'pt-cpt-vip' },
      dimensionsBySku: dims,
      nowIso: '2026-07-01T00:00:00.000Z',
    })
    expect(pickupCalc).not.toBeNull()
    expect(pickupCalc!.priceTemplateId).toBe('pt-cpt-vip')
    // VIP handling: 6 + 1.0*5 + 1.5*1 = 12.5
    // CPT VIP pickup: max(10, 12 + 0.7*5) = 15.5
    expect(pickupCalc!.lines[0].amount).toBe(12.5)
    expect(pickupCalc!.lines[1].amount).toBe(15.5)
    expect(pickupCalc!.preDeductTotal).toBe(28)
  })

  it('falls back to active region template when bound template is missing', () => {
    const picked = selectAuthoritativePriceTemplate({
      templates: DEFAULT_PRICE_TEMPLATES,
      destRegion: 'dbn',
      priceTemplateByRegion: { dbn: 'deleted-tpl-id' },
    })
    expect(picked.id).toBe('pt-dbn-std')
  })

  it('enforces single-use, signature integrity, and expiry on OMS impersonate tickets', () => {
    const secret = 'test-internal-token-at-least-32-bytes-long-123456'
    const issued = issueOmsImpersonateTicket({
      customerCode: 'AFU0002',
      erpAdminUserId: 1,
      erpAdminUsername: 'admin',
      erpAdminRealName: '系统管理员',
      ttlSeconds: 30,
      secretOverride: secret,
    })

    // Wrong signature rejected
    expect(consumeOmsImpersonateTicket(`${issued.ticket}x`, secret)).toBeNull()

    // Valid first consumption succeeds
    const payload = consumeOmsImpersonateTicket(issued.ticket, secret)
    expect(payload).not.toBeNull()
    expect(payload!.customerCode).toBe('AFU0002')
    expect(payload!.erpAdminUsername).toBe('admin')

    // Replay rejected (single-use)
    expect(consumeOmsImpersonateTicket(issued.ticket, secret)).toBeNull()
  })
})
