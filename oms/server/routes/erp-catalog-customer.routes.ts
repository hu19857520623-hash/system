import type express from 'express'
import { createHash } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import { holdingEanFromCatalogPool } from '../../src/data/platformBarcodeScope.js'
import { canReadData } from '../../src/data/readAccess.js'
import {
  assertBillingReadPermission,
  assertCustomerCode,
  type AuthenticatedRequest,
} from '../auth.js'
import { cachedFulfillmentWarehouses } from '../cache.js'
import { catalogQuoteCustomer } from '../catalog-price-scope.util.js'
import {
  cancelErpNegativePurchase,
  fetchErpAnnouncements,
  fetchErpBillingSnapshot,
  fetchErpBills,
  fetchErpCatalog,
  fetchErpCatalogSku,
  fetchErpCharges,
  fetchErpCustomerByCode,
  fetchErpInventoryView,
  fetchErpNegativePurchases,
  fetchErpRecharges,
  fetchErpSkuInventoryByCode,
  getErpApiBase,
  getRechargeBankAccounts,
  purchaseErpCatalog,
  rechargeApplications,
  submitErpNegativePurchase,
  uploadErpOmsProductImage,
} from '../erpClient.js'
import { applyErpInventoryView, InventoryWriteError } from '../inventory-write.util.js'
import { authenticatedCustomerCode, sendErpError } from './shared.js'

export function registerErpCatalogCustomerRoutes(app: express.Express, prisma: PrismaClient) {
  /** P0：货盘目录（ERP 真相源）；报价范围限定为登录客户绑定档位 */
  app.get('/api/erp/catalog', async (req, res) => {
    try {
      res.json(await fetchErpCatalog(catalogQuoteCustomer((req as AuthenticatedRequest).auth, req.query.customerCode)))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/takealot-dest-warehouses/fulfillment', async (_req, res) => {
    try {
      res.json(await cachedFulfillmentWarehouses())
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/catalog/:sku', async (req, res) => {
    try {
      res.json(await fetchErpCatalogSku(req.params.sku, catalogQuoteCustomer((req as AuthenticatedRequest).auth, req.query.customerCode)))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** P0：货盘申购 → ERP 扣余额 / 记持有库存 */
  app.get('/api/erp/catalog/negative-purchases/history', async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth
    if (!auth?.customerCode) return res.status(403).json({ error: '请使用绑定客户的账号查看负申购' })
    try { res.json(await fetchErpNegativePurchases(auth.customerCode)) } catch (e) { sendErpError(res, e) }
  })
  app.post('/api/erp/catalog/negative-purchases/:id/cancel', async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth
    if (!auth?.customerCode || !auth.permissions.includes('catalog:write')) return res.status(403).json({ error: '请使用有申购权限的客户账号撤销退回' })
    const id = Number(req.params.id)
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: '请选择有效的负申购申请' })
    try { res.json(await cancelErpNegativePurchase(id, auth.customerCode)) } catch (e) { sendErpError(res, e) }
  })
  app.post('/api/erp/catalog/negative-purchases', async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth
    if (!auth?.customerCode || !auth.permissions.includes('catalog:write')) return res.status(403).json({ error: '请使用有申购权限的客户账号申请退回' })
    try {
      res.json(await submitErpNegativePurchase({ requestId: req.body?.requestId, orderNo: req.body?.orderNo, quantity: req.body?.quantity, reason: req.body?.reason, customerCode: auth.customerCode }))
    } catch (e) { sendErpError(res, e) }
  })

  app.post('/api/erp/purchase', async (req, res) => {
    try {
      const body = req.body as {
        orderNo?: string
        customerCode?: string
        customerId?: string
        sku?: string
        quantity?: number
        unitPrice?: number
      }

      let customerCode = (req as AuthenticatedRequest).auth?.role === 'sys_admin'
        ? String(body.customerCode || '').trim()
        : (req as AuthenticatedRequest).auth?.customerCode || ''
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码或有效的客户信息' })

      const sku = String(body.sku || '').trim()
      const quantity = body.quantity
      if (!sku) return res.status(400).json({ error: '缺少 SKU 编码' })
      if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity <= 0) return res.status(400).json({ error: '购买数量须为有效正整数' })

      const orderNo = typeof body.orderNo === 'string' ? body.orderNo.trim() : ''
      if (!orderNo || orderNo.length > 50) return res.status(400).json({ error: '缺少有效的原采购单号，请重新打开确认清单后提交' })
      if (body.unitPrice != null && (typeof body.unitPrice !== 'number' || !Number.isFinite(body.unitPrice) || body.unitPrice <= 0)) return res.status(400).json({ error: '商品报价无效，请重新核对' })

      const result = await purchaseErpCatalog({
        orderNo,
        customerCode,
        sku,
        quantity,
        unitPrice: body.unitPrice,
      })

      try {
      let productName = result.sku
      try {
        const catalogSku = await fetchErpCatalogSku(result.sku)
        productName = catalogSku.productName || result.sku
      } catch {
        /* keep sku as name */
      }

      // 本地镜像：申购记录 + 客户货盘锁定库存，便于库存页/出库页继续用
      // 先在事务外拉取 ERP 权威余额与持有量，避免在 MySQL FOR UPDATE 行锁内发起网络请求
      const account = await prisma.customerAccount.findFirst({ where: { code: customerCode } })
      if (!account) throw new Error('采购客户镜像未完成')
      const customerId = account.id
      const [erpHoldings, latestCustomer] = await Promise.all([
        fetchErpSkuInventoryByCode(customerCode),
        fetchErpCustomerByCode(customerCode),
      ])
      const canonicalHolding = erpHoldings.find(item => item.sku === result.sku)
      const canonicalQuantity = canonicalHolding?.quantity ?? 0
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ')
      const mirrorState = await prisma.$transaction(async mirrorTx => {
      let inventoryMirrorId: string | undefined
      await mirrorTx.$queryRaw`SELECT id FROM oms_customeraccount WHERE id = ${customerId} FOR UPDATE`

      if (customerId) {
        await mirrorTx.catalogPurchase.upsert({
          where: { id: `erp-${result.id}` }, update: {},
          create: { id: `erp-${result.id}`, purchaseNo: result.orderNo, customerId, sku: result.sku, productName, qty: result.quantity, createdAt: now },
        })

        const mirrorId = `csi-${createHash('sha256').update(JSON.stringify([customerId, result.sku])).digest('hex').slice(0, 40)}`
        const existing = await mirrorTx.inventoryItem.findFirst({
          where: { sku: result.sku, stockSource: 'catalog', customerId },
        }) ?? await mirrorTx.inventoryItem.findUnique({ where: { id: mirrorId } })
        if (existing) {
          inventoryMirrorId = existing.id
          await mirrorTx.inventoryItem.update({
            where: { id: existing.id },
            data: {
              sku: result.sku,
              customerId,
              stockSource: 'catalog',
              locked:
                canonicalQuantity,
            },
          })
        } else if (canonicalQuantity > 0) {
          inventoryMirrorId = mirrorId
          const pool = await mirrorTx.inventoryItem.findFirst({
            where: {
              sku: result.sku,
              stockSource: 'catalog',
              OR: [{ customerId: null }, { customerId: 'tkl' }],
            },
          })
          await mirrorTx.inventoryItem.create({
            data: {
              id: mirrorId,
              customerId,
              sku: result.sku,
              name: pool?.name || productName,
              image: pool?.image || '',
              available: 0,
              locked: canonicalQuantity,
              inTransit: 0,
              safetyStock: 0,
              spec: pool?.spec || '',
              customCode: pool?.customCode ?? null,
              ean: holdingEanFromCatalogPool(pool?.ean) ?? null,
              warehouse: pool?.warehouse || account?.warehouse || 'jhb1',
              pendingShelving: 0,
              pendingOutbound: 0,
              defective: 0,
              shipped: 0,
              warningQty: 0,
              price: result.unitPrice,
              declaredNameEn: pool?.declaredNameEn ?? null,
              categoryPath: pool?.categoryPath ?? null,
              stockSource: 'catalog',
            },
          })
        }

        await mirrorTx.billingAccount.updateMany({
          where: { customerId },
          data: { creditBalance: latestCustomer.balance },
        })
      }

      return { currentBalance: latestCustomer.balance, holdingQuantity: canonicalQuantity, inventoryMirrorId }
      }, { timeout: 20000 })

      res.json({ ...result, ...mirrorState })
      } catch (mirrorError) {
        console.error('[catalog purchase mirror]', mirrorError)
        res.json({ ...result, syncPending: true, warning: '采购与扣款已保存，但OMS购买记录或持有同步未完成，请使用原采购单号重试，勿再次购买' })
      }
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** P0：客户主数据 + 余额 */
  app.get('/api/erp/customers/:customerCode', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpCustomerByCode(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/customers/:customerCode/sku-inventory', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpSkuInventoryByCode(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/customers/:customerCode/balance', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      const customer = await fetchErpCustomerByCode(req.params.customerCode)
      const account = await prisma.customerAccount.findFirst({
        where: { code: customer.customerCode },
        select: { id: true },
      })
      if (account) {
        await prisma.billingAccount.updateMany({
          where: { customerId: account.id },
          data: { creditBalance: customer.balance },
        })
      }
      res.json({
        customerCode: customer.customerCode,
        customerName: customer.customerName,
        balance: customer.balance,
        status: customer.statusLabel,
      })
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/customers/:customerCode/inventory-view', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      const warehouseCode = typeof req.query.warehouseCode === 'string' ? req.query.warehouseCode : undefined
      res.json(await fetchErpInventoryView(req.params.customerCode, warehouseCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** Fetch authoritative ERP stock on the server outside DB locks, then atomically refresh this customer's display mirror. */
  app.post('/api/erp/customers/:customerCode/inventory-sync', async (req: AuthenticatedRequest, res) => {
    try {
      const code = authenticatedCustomerCode(req, req.params.customerCode)
      const account = await prisma.customerAccount.findUnique({ where: { code } })
      if (!account) throw new InventoryWriteError('客户账号不存在，请刷新后核对', 404)
      const view = await fetchErpInventoryView(code)
      if (view.customerCode !== code || !Array.isArray(view.items) || typeof view.warehouseCode !== 'string' || view.items.length !== view.total) {
        throw new InventoryWriteError('ERP库存返回不完整，请稍后重试同步', 502)
      }
      const result = await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM oms_customeraccount WHERE id = ${account.id} FOR UPDATE`
        const mirror = await applyErpInventoryView(tx, account.id, view.warehouseCode, view.items)
        return { ...view, ...mirror, products: canReadData(req.auth!, 'products') ? mirror.products : [] }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10000, timeout: 15000 })
      res.json(result)
    } catch (error) {
      if (error instanceof InventoryWriteError) return res.status(error.status).json({ error: error.message })
      sendErpError(res, error)
    }
  })

  app.get('/api/erp/customers/:customerCode/billing-snapshot', async (req: AuthenticatedRequest, res) => {
    try {
      if (!assertCustomerCode(req, res, req.params.customerCode)) return
      if (!assertBillingReadPermission(req, res)) return
      res.json(await fetchErpBillingSnapshot(String(req.params.customerCode)))
    } catch (error) { sendErpError(res, error) }
  })

  /** P2：费用明细 */
  app.get('/api/erp/customers/:customerCode/charges', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpCharges(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** P2：账单列表 */
  app.get('/api/erp/customers/:customerCode/bills', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpBills(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** P2：充值 */
  app.post('/api/erp/customers/:customerCode/recharge', (_req, res) => {
    res.status(410).json({ error: '请在 OMS 账户充值上传凭证，等待财务审核' })
  })

  app.get('/api/recharge-applications/banks', async (req: AuthenticatedRequest, res) => {
    if (!req.auth || !canReadData(req.auth, 'recharges')) return res.status(403).json({ error: '没有充值查看权限' })
    try { res.json(await getRechargeBankAccounts()) } catch (e) { sendErpError(res, e) }
  })

  app.get('/api/recharge-applications', async (req: AuthenticatedRequest, res) => {
    if (!req.auth?.customerCode || !canReadData(req.auth, 'recharges')) return res.status(403).json({ error: '请使用客户账号查看充值申请' })
    try { res.json(await rechargeApplications(req.auth.customerCode)) } catch (e) { sendErpError(res, e) }
  })

  app.post('/api/recharge-applications', async (req: AuthenticatedRequest, res) => {
    if (!req.auth?.customerCode || req.auth.impersonatedBy || req.auth.role === 'sys_admin') return res.status(403).json({ error: '请使用原客户账号提交充值申请' })
    try { res.status(201).json(await rechargeApplications(req.auth.customerCode, req.body || {})) } catch (e) { sendErpError(res, e) }
  })

  app.get('/api/erp/customers/:customerCode/recharges', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpRecharges(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** P2：公告 */
  app.get('/api/erp/announcements', async (_req, res) => {
    try {
      res.json(await fetchErpAnnouncements())
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** P2：建品 */
  app.get('/api/erp/product-image/:fileName', async (req, res) => {
    const fileName = String(req.params.fileName || '')
    if (fileName.includes('..') || !/^[A-Za-z0-9._-]+\.(?:jpe?g|png|gif|webp)$/i.test(fileName)) {
      return res.status(400).end()
    }
    try {
      const response = await fetch(
        `${getErpApiBase()}/product-dev/images/${encodeURIComponent(fileName)}`,
        { signal: AbortSignal.timeout(15_000) },
      )
      if (!response.ok) return res.status(response.status).end()
      res.setHeader('Content-Type', response.headers.get('content-type') || 'application/octet-stream')
      res.setHeader('Cache-Control', 'public, max-age=86400')
      res.send(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      sendErpError(res, error)
    }
  })

  app.get('/api/erp/catalog-image/:source/:fileName', async (req, res) => {
    const source = String(req.params.source || '')
    const fileName = String(req.params.fileName || '')
    if (!['products', 'product-dev'].includes(source)
      || fileName.includes('..')
      || !/^[A-Za-z0-9._-]+\.(?:jpe?g|png|gif|webp)$/i.test(fileName)) {
      return res.status(400).end()
    }
    try {
      const response = await fetch(
        `${getErpApiBase()}/${source}/images/${encodeURIComponent(fileName)}`,
        { signal: AbortSignal.timeout(15_000) },
      )
      if (!response.ok) return res.status(response.status).end()
      res.setHeader('Content-Type', response.headers.get('content-type') || 'application/octet-stream')
      res.setHeader('Cache-Control', 'public, max-age=86400')
      res.send(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      sendErpError(res, error)
    }
  })

  app.post('/api/erp/product-image', async (req, res) => {
    try {
      if (!authenticatedCustomerCode(req, null)) return res.status(403).json({ error: '请使用客户账号上传商品图片' })
      const body = req.body as { fileName?: string; contentBase64?: string }
      const result = await uploadErpOmsProductImage({
        fileName: String(body.fileName || ''),
        contentBase64: String(body.contentBase64 || ''),
      })
      const fileName = result.imageUrl.split('/').pop() || ''
      res.json({ imageUrl: `/api/erp/product-image/${encodeURIComponent(fileName)}`, erpImageUrl: result.imageUrl })
    } catch (error) {
      sendErpError(res, error)
    }
  })

  // 历史接口：旧版浏览器若仍尝试把 OMS 商品写入 ERP，明确要求刷新。
  app.use('/api/erp/products', (_req, res) => {
    res.status(410).json({ error: 'OMS 商品仅保存在 OMS，请刷新页面后重试' })
  })
}
