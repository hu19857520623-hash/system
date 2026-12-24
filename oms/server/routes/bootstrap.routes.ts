import type express from 'express'
import type { PrismaClient } from '@prisma/client'
import { canReadData } from '../../src/data/readAccess.js'
import { customerScope, type AuthClaims, type AuthenticatedRequest } from '../auth.js'
import { cachedFulfillmentWarehouses } from '../cache.js'
import { catalogBootstrapProducts, customerBootstrapProducts } from '../catalog-bootstrap-products.util.js'
import { readCatalogPurchaseHistory } from '../catalog-purchase-history.util.js'
import {
  fetchErpBillingSnapshot,
  fetchErpCatalog,
  fetchErpCustomerByCode,
  getErpApiBase,
} from '../erpClient.js'
import { inboundSavedVersion } from '../inbound-save.util.js'
import { filterBootstrapReads } from '../read-access.util.js'
import { readReturnFormMetadata } from '../return-form-metadata.util.js'
import { isErpPalletInboundRecord, parseJson } from './shared.js'

export function registerBootstrapRoutes(app: express.Express, prisma: PrismaClient) {
  async function buildUnscopedBootstrap(
    scope?: { customerId: string; customerCode: string },
  ) {
    // 一次性兼容旧商品状态：系统已取消“审核不通过”，历史数据保留并归入“废弃”。
    await prisma.product.updateMany({
      where: { productStatus: 'rejected' },
      data: { productStatus: 'discarded' },
    })
    const [
      customers,
      billing,
      feeRecords,
      stores,
      products,
      inventory,
      orders,
      inboundOrders,
      outboundOrders,
      returnOrders,
      platformSkuMappings,
      logistics,
      systemMessages,
      announcements,
      priceTemplates,
      storageTemplates,
      regionRules,
      purchases,
      paymentMethods,
    ] = await Promise.all([
      prisma.customerAccount.findMany({
        where: scope ? { id: scope.customerId } : undefined,
        orderBy: { id: 'asc' },
      }),
      scope
        ? prisma.billingAccount.findUnique({ where: { customerId: scope.customerId } })
        : prisma.billingAccount.findFirst({ orderBy: { id: 'asc' } }),
      prisma.feeRecord.findMany({
        where: scope ? { customerCode: scope.customerCode } : undefined,
        orderBy: { date: 'desc' },
      }),
      prisma.storeAccount.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { id: 'asc' },
      }),
      prisma.product.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { id: 'asc' },
      }),
      prisma.inventoryItem.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { id: 'asc' },
      }),
      prisma.order.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.inboundOrder.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.outboundOrder.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.returnOrder.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.platformSkuMapping.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { id: 'asc' },
      }),
      prisma.logisticsRecord.findMany({ orderBy: { updatedAt: 'desc' } }),
      prisma.systemMessage.findMany({
        where: scope
          ? { OR: [{ customerId: null }, { customerId: scope.customerId }] }
          : undefined,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.announcement.findMany({ orderBy: { date: 'desc' } }),
      prisma.priceTemplate.findMany(),
      prisma.storageRentTemplate.findMany(),
      prisma.regionDispatchRule.findMany({ orderBy: { id: 'asc' } }),
      prisma.catalogPurchase.findMany({
        where: scope ? { customerId: scope.customerId } : undefined,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.paymentMethod.findMany({ orderBy: { sortOrder: 'asc' } }),
    ])

    const stockedErpSkus = new Set((await prisma.$queryRawUnsafe<Array<{ sku: string }>>(
      'SELECT DISTINCT sku FROM inventory WHERE total_qty>0 OR available_qty>0 OR locked_qty>0',
    )).map(row => row.sku))
    const defaultFulfillmentWarehouses = [
      { id: 'jhb1', city: '约翰内斯堡' },
      { id: 'jhb3', city: '约翰内斯堡' },
      { id: 'cpt1', city: '开普敦' },
      { id: 'cpt2', city: '开普敦' },
      { id: 'dbn', city: '德班' },
    ]
    let fulfillmentWarehouses = defaultFulfillmentWarehouses
    try {
      const erpRows = await cachedFulfillmentWarehouses()
      if (erpRows.items?.length) fulfillmentWarehouses = erpRows.items
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(`[bootstrap] ERP Takealot 目的仓未同步（${msg}），使用静态兜底`)
    }

    const requiredCatalogSkus = [
      ...purchases.map(row => row.sku),
      ...inventory.filter(row => row.stockSource === 'catalog' && (scope ? row.customerId === scope.customerId : row.customerId !== 'tkl')).map(row => row.sku),
    ]
    const bootstrapProducts = requiredCatalogSkus.length
      ? catalogBootstrapProducts(products, (await fetchErpCatalog()).items, requiredCatalogSkus)
      : products

    return {
      accounts: customers.map(c => ({
        ...c,
        permissions: parseJson<string[]>(c.permissions, []),
        priceTemplateByRegion: c.priceTemplateByRegion
          ? parseJson<Record<string, string | null>>(c.priceTemplateByRegion, {})
          : undefined,
      })),
      billing: billing
        ? {
            creditBalance: billing.creditBalance,
            monthlySpent: billing.monthlySpent,
            pendingBill: billing.pendingBill,
            budgetUsed: billing.budgetUsed,
            name: billing.name,
            code: billing.code,
            contact: billing.contact,
            warehouse: billing.warehouse,
          }
        : null,
      feeRecords,
      stores,
      products: bootstrapProducts,
      inventory,
      orders: orders.map(o => ({
        ...o,
        items: parseJson(o.items, []),
        tracking: parseJson(o.tracking, []),
        fees: parseJson(o.fees, []),
        logs: parseJson(o.logs, []),
      })),
      inboundOrders: inboundOrders.map(o => ({
        ...o,
        omsRevision: inboundSavedVersion(o),
        lineItems: o.lineItems ? parseJson(o.lineItems, []) : undefined,
        attachments: o.attachments ? parseJson(o.attachments, []) : undefined,
      })),
      outboundOrders: outboundOrders.map(o => ({
        ...o,
        preDeductFees: o.preDeductFees ? parseJson(o.preDeductFees, []) : undefined,
        recipient: o.recipient ? parseJson(o.recipient, undefined) : undefined,
        preDeduct: o.preDeductSnapshot ? parseJson(o.preDeductSnapshot, undefined) : undefined,
        measure: o.measureSnapshot ? parseJson(o.measureSnapshot, undefined) : undefined,
        actualFees: o.actualFeesSnapshot ? parseJson(o.actualFeesSnapshot, undefined) : undefined,
        lineItems: o.lineItems ? parseJson(o.lineItems, []) : undefined,
        attachments: o.attachments ? parseJson(o.attachments, []) : undefined,
        actualFeesTotal: o.actualFeesTotal ?? undefined,
        settlementDelta: o.settlementDelta ?? undefined,
        settlementStatus: o.settlementStatus ?? undefined,
        measuredVolumeM3: o.measuredVolumeM3 ?? undefined,
        measuredWeightKg: o.measuredWeightKg ?? undefined,
        preDeductTotal: o.preDeductTotal ?? undefined,
        preDeductVolumeM3: o.preDeductVolumeM3 ?? undefined,
        preDeductWeightKg: o.preDeductWeightKg ?? undefined,
        destRegion: o.destRegion ?? undefined,
        priceTemplateId: o.priceTemplateId ?? undefined,
        priceTemplateName: o.priceTemplateName ?? undefined,
      })),
      returnOrders: returnOrders.map(o => ({
        ...o,
        ...readReturnFormMetadata(o.remark),
        lineItems: o.lineItems ? parseJson(o.lineItems, []) : [],
        attachments: o.attachments ? parseJson(o.attachments, []) : [],
        estimatedFeeTotal: o.estimatedFeeTotal == null ? undefined : Number(o.estimatedFeeTotal),
        totalVolumeCbm: o.totalVolumeCbm == null ? undefined : Number(o.totalVolumeCbm),
      })),
      platformSkuMappings: platformSkuMappings.map(m => ({
        ...m,
        hasInventory: m.stockSource !== 'catalog' && parseJson<Array<{ internalSku: string }>>(m.lines, []).some(line =>
          stockedErpSkus.has(line.internalSku) || inventory.some(i => i.sku === line.internalSku && i.customerId === m.customerId && i.stockSource !== 'catalog' &&
            [i.available, i.locked, i.inTransit, i.pendingShelving, i.pendingOutbound, i.defective].some(qty => qty > 0))),
        lines: parseJson(m.lines, []),
      })),
      logistics,
      systemMessages,
      announcements,
      feeTemplates: {
        priceTemplates: priceTemplates.map(pt => ({
          ...pt,
          regionCode: pt.regionCode ?? 'jhb',
          handling: parseJson(pt.handling, {}),
          shippingByRegion: parseJson(pt.shippingByRegion, {}),
          pickupByRegion: parseJson(pt.pickupByRegion, {}),
        })),
        priceTemplate: priceTemplates[0]
          ? {
              ...priceTemplates[0],
              regionCode: priceTemplates[0].regionCode ?? 'jhb',
              handling: parseJson(priceTemplates[0].handling, {}),
              shippingByRegion: parseJson(priceTemplates[0].shippingByRegion, {}),
              pickupByRegion: parseJson(priceTemplates[0].pickupByRegion, {}),
            }
          : null,
        storageTemplate: storageTemplates[0] ?? null,
        regionDispatchRules: regionRules,
      },
      paymentMethods,
      purchases: await readCatalogPurchaseHistory(prisma, purchases, customers),
      fulfillmentWarehouses,
    }
  }

  async function buildBootstrap(auth: AuthClaims) {
    if (auth.role !== 'sys_admin' && (!auth.customerId || !auth.customerCode)) {
      throw new Error('Authenticated customer scope is missing')
    }
    const all = await buildUnscopedBootstrap(
      auth.role === 'sys_admin'
        ? undefined
        : { customerId: auth.customerId!, customerCode: auth.customerCode! },
    )
    const portalUsers = await prisma.portalUser.findMany({
      select: {
        customerId: true,
        username: true,
        status: true,
        mustChangePassword: true,
        lastLoginAt: true,
      },
    })
    const portalByCustomer = new Map(portalUsers.map(user => [
      user.customerId,
      { ...user, mustChangePassword: false },
    ]))
    const accountsWithReadiness = all.accounts.map(account => ({
      ...account,
      portalUser: portalByCustomer.get(account.id) ?? null,
    }))

    if (auth.role === 'sys_admin') {
      const billingAccounts = await prisma.billingAccount.findMany({ orderBy: { id: 'asc' } })
      return { ...all, accounts: accountsWithReadiness, billing: null, feeRecords: [], billingAccounts }
    }

    const customerId = auth.customerId!
    const customerCode = auth.customerCode!
    const account = accountsWithReadiness.find(item => item.id === customerId)
    const customerProducts = customerBootstrapProducts(all.products, customerId, [
      ...all.purchases.filter(item => item.customerId === customerId).map(item => item.sku),
      ...all.inventory.filter(item => item.customerId === customerId && item.stockSource === 'catalog').map(item => item.sku),
    ])
    const customerInbound = all.inboundOrders.filter(item => item.customerId === customerId)
    const customerOutbound = all.outboundOrders.filter(item => item.customerId === customerId)
    const outboundNos = new Set(customerOutbound.map(item => item.outboundNo))
    const billing = await prisma.billingAccount.findUnique({ where: { customerId } })
    let sourceBilling: Awaited<ReturnType<typeof fetchErpBillingSnapshot>> | null = null
    let readWarning = '', sourceBalance: number | undefined
    try {
      if (auth.permissions.includes('billing:read')) { sourceBilling = await fetchErpBillingSnapshot(customerCode);sourceBalance = sourceBilling.creditBalance }
      else if (canReadData(auth, 'balance')) sourceBalance = (await fetchErpCustomerByCode(customerCode)).balance
    } catch { readWarning = '最新账务暂未读取，当前为缓存余额；请刷新账务后核对，勿重复提交扣费或充值' }

    return filterBootstrapReads({
      ...all,
      accounts: account ? [account] : [],
      billing: billing
        ? {
            creditBalance: sourceBalance ?? billing.creditBalance,
            monthlySpent: sourceBilling?.monthlySpent ?? 0,
            pendingBill: sourceBilling?.pendingBill ?? 0,
            readWarning,
            budgetUsed: billing.budgetUsed,
            name: billing.name,
            code: billing.code,
            contact: billing.contact,
            warehouse: billing.warehouse,
          }
        : null,
      billingAccounts: billing ? [billing] : [],
      feeRecords: sourceBilling?.feeRecords || [],
      stores: all.stores.filter(item => item.customerId === customerId),
      products: customerProducts,
      inventory: all.inventory.filter(item => item.customerId === customerId),
      orders: all.orders.filter(item => item.customerId === customerId),
      inboundOrders: customerInbound.filter(item => !isErpPalletInboundRecord(item)),
      outboundOrders: customerOutbound,
      returnOrders: all.returnOrders.filter(item => item.customerId === customerId),
      platformSkuMappings: all.platformSkuMappings.filter(item => item.customerId === customerId),
      logistics: all.logistics.filter(item => outboundNos.has(item.outboundNo)),
      systemMessages: all.systemMessages.filter(
        item => item.customerId === null || item.customerId === customerId,
      ),
      purchases: all.purchases.filter(item => item.customerId === customerId),
    }, auth)
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, erpApiBase: getErpApiBase() })
  })

  app.get('/api/bootstrap', async (req: AuthenticatedRequest, res) => {
    try {
      res.json(await buildBootstrap(req.auth!))
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  /** 轮询刷新系统消息（Webhook 落库后前端拉取） */
  app.get('/api/system-messages', async (req: AuthenticatedRequest, res) => {
    try {
      const rows = req.auth?.role === 'sys_admin'
        ? await prisma.systemMessage.findMany({ orderBy: { createdAt: 'desc' } })
        : await prisma.systemMessage.findMany({
            where: {
              OR: [
                { customerId: null },
                { customerId: req.auth!.customerId },
              ],
            },
            orderBy: { createdAt: 'desc' },
          })
      res.json(rows)
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.patch('/api/system-messages/read', async (req, res) => {
    try {
      const scope = customerScope(req as AuthenticatedRequest)
      const scopedWhere = scope
        ? { OR: [{ customerId: null }, { customerId: scope }] }
        : {}
      const ids = Array.isArray(req.body?.ids)
        ? req.body.ids.map((id: unknown) => String(id)).filter(Boolean)
        : []
      if (req.body?.all === true) {
        const result = await prisma.systemMessage.updateMany({
          where: { read: false, ...scopedWhere },
          data: { read: true },
        })
        res.json({ ok: true, count: result.count })
        return
      }
      if (ids.length === 0) {
        res.status(400).json({ error: '请选择要标记的消息' })
        return
      }
      const result = await prisma.systemMessage.updateMany({
        where: { id: { in: ids }, ...scopedWhere },
        data: { read: true },
      })
      res.json({ ok: true, count: result.count })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })
}
