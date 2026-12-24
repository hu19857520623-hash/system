import test from 'node:test'
import assert from 'node:assert/strict'
import { requiredWritePermission } from './auth.js'
import { readResourceForPath } from './read-access.util.js'
import { computeAuthoritativeOutboundPreDeduct } from './outbound-pre-deduct.util.js'
import { sanitizeAttachmentList } from './safe-url.util.js'
import { settleOutboundFees } from './outbound-settlement.util.js'
import { ensureConfiguredPortalAdmin } from './bootstrap-admin.js'
import { DEFAULT_PRICE_TEMPLATES } from '../src/data/feeTemplates.js'

test('authorization matchers cannot be bypassed with uppercase path segments', () => {
  assert.equal(requiredWritePermission('PUT', '/PAYMENT-METHODS'), 'account:manage')
  assert.equal(requiredWritePermission('PUT', '/FEE-TEMPLATES'), 'account:manage')
  assert.equal(requiredWritePermission('DELETE', '/FEE-TEMPLATES/price/1'), 'account:manage')
  assert.equal(readResourceForPath('GET', '/ERP/CUSTOMERS/TKL001/charges'), 'billing')
  assert.equal(readResourceForPath('GET', '/ERP/CUSTOMERS/TKL001/balance'), 'balance')
  assert.equal(readResourceForPath('GET', '/ERP/OUTBOUND/OB-123'), 'outboundOrders')
})

test('computeAuthoritativeOutboundPreDeduct ignores client zero-fee forging and uses DB template', () => {
  const result = computeAuthoritativeOutboundPreDeduct({
    items: [{ sku: 'SKU-A', qty: 2 }],
    shippingMethod: '卡派',
    destRegion: 'jhb',
    templates: DEFAULT_PRICE_TEMPLATES,
    priceTemplateByRegion: { jhb: 'pt-jhb-std' },
    dimensionsBySku: new Map([['SKU-A', { lengthCm: 20, widthCm: 20, heightCm: 20, weightKg: 2 }]]),
  })

  assert.ok(result)
  assert.equal(result.priceTemplateId, 'pt-jhb-std')
  assert.ok(result.preDeductTotal > 0)
  assert.equal(result.templateSnapshot.handling.perOrderBase, 8)
  assert.ok(result.templateSnapshot.shipping.minCharge > 0)
})

test('sanitizeAttachmentList rejects javascript: and HTML data URLs while keeping safe URLs', () => {
  const badJs = sanitizeAttachmentList([{ fileName: 'x.pdf', url: 'javascript:alert(1)' }])
  assert.equal(badJs.ok, false)

  const badHtml = sanitizeAttachmentList([{ fileName: 'x.html', url: 'data:text/html;base64,PHNjcmlwdD4=' }])
  assert.equal(badHtml.ok, false)

  const good = sanitizeAttachmentList([
    { fileName: 'a.pdf', url: '/api/erp/returns/RT-1/attachment/1' },
    { fileName: 'b.png', url: 'data:image/png;base64,iVBORw0KGgo=' },
    { fileName: 'c.pdf', url: 'https://example.com/file.pdf' },
  ])
  assert.equal(good.ok, true)
})

test('settleOutboundFees scopes systemMessage strictly to customerId and never broadcasts null', async () => {
  const createdMessages: any[] = []
  const makeTx = () => ({
    $queryRaw: async () => [],
    billingAccount: { findFirst: async () => null, update: async () => ({}) },
    feeRecord: {
      findUnique: async () => null,
      findMany: async () => [],
      create: async () => ({}),
    },
    outboundOrder: { findFirst: async () => null, update: async () => ({}) },
    systemMessage: {
      findUnique: async () => null,
      create: async ({ data }: any) => { createdMessages.push(data); return data },
    },
  })
  const prisma: any = { $transaction: async (cb: any) => cb(makeTx()) }

  await settleOutboundFees(prisma, 'TKL001', 'cust-1', {
    outboundNo: 'OB-100',
    actualFees: { actualTotal: 50 },
    preDeduct: { preDeductTotal: 40 },
  })
  assert.equal(createdMessages.length, 1)
  assert.equal(createdMessages[0].customerId, 'cust-1')

  // When customerId cannot be resolved, do NOT create a global null-scoped billing message
  await settleOutboundFees(prisma, 'TKL002', null, {
    outboundNo: 'OB-101',
    actualFees: { actualTotal: 50 },
    preDeduct: { preDeductTotal: 40 },
  })
  assert.equal(createdMessages.length, 1)
})

test('ensureConfiguredPortalAdmin never overwrites an existing admin password on normal startup', async () => {
  const prevUser = process.env.OMS_BOOTSTRAP_ADMIN_USERNAME
  const prevPass = process.env.OMS_BOOTSTRAP_ADMIN_PASSWORD
  process.env.OMS_BOOTSTRAP_ADMIN_USERNAME = 'omsadmin'
  process.env.OMS_BOOTSTRAP_ADMIN_PASSWORD = 'NewStrongPassword!99'
  let updated = false
  const prisma: any = {
    portalUser: {
      findUnique: async () => ({
        id: 'portal-admin',
        username: 'omsadmin',
        passwordHash: '$2a$10$existinghashvalue0000000000000000000000000000000000000',
        role: 'sys_admin',
        customerId: null,
      }),
      update: async () => { updated = true },
    },
  }
  try {
    const res = await ensureConfiguredPortalAdmin(prisma)
    assert.equal(res.action, 'unchanged')
    assert.equal(updated, false)

    const forced = await ensureConfiguredPortalAdmin(prisma, { forcePasswordReset: true })
    assert.equal(forced.action, 'updated')
    assert.equal(updated, true)
  } finally {
    if (prevUser === undefined) delete process.env.OMS_BOOTSTRAP_ADMIN_USERNAME
    else process.env.OMS_BOOTSTRAP_ADMIN_USERNAME = prevUser
    if (prevPass === undefined) delete process.env.OMS_BOOTSTRAP_ADMIN_PASSWORD
    else process.env.OMS_BOOTSTRAP_ADMIN_PASSWORD = prevPass
  }
})
