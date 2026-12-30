import type express from 'express'
import type { PrismaClient } from '@prisma/client'
import {
  assertBillingReadPermission,
  assertCustomerId,
  customerScope,
  requireSysAdmin,
  type AuthenticatedRequest,
} from '../auth.js'
import { catalogBindingSkus, catalogMappingSource } from '../catalog-binding.util.js'
import {
  ErpApiError,
  fetchErpBillingSnapshot,
  fetchErpInboundByNo,
  useErpPricingSource,
  type ErpInboundOrder,
} from '../erpClient.js'
import {
  deleteInboundDraft,
  InboundIdentityError,
  saveInboundOrder,
} from '../inbound-order-persistence.util.js'
import { assertInboundInputCounts, readInboundPlan } from '../inbound-plan.util.js'
import { inboundSavedVersion, resolveInboundSave, runInboundSave } from '../inbound-save.util.js'
import { assertInboundSnapshot } from '../inbound-snapshot-guard.util.js'
import { assertOwnedBindingMutation, OwnedBindingLockedError } from '../owned-binding-lock.util.js'
import {
  ReturnFormValidationError,
  writeReturnFormMetadata,
} from '../return-form-metadata.util.js'
import { sanitizeAttachmentList } from '../safe-url.util.js'
import {
  filterDeletedSnapshotRows,
  sanitizeOmsInboundType,
  sendErpError,
} from './shared.js'

export function registerOrdersBillingRoutes(app: express.Express, prisma: PrismaClient) {
  app.put('/api/outbound-orders', async (req, res) => {
    try {
      let orders = req.body as Record<string, unknown>[]
      orders = await filterDeletedSnapshotRows(prisma, 'outbound', orders)
      const scope = customerScope(req as AuthenticatedRequest)
      const requestedIds = [...new Set(orders.map(item => String(item.id || '')).filter(Boolean))]
      const requestedNos = [...new Set(orders.map(item => String(item.outboundNo || '')).filter(Boolean))]
      let crossTenantDenied = false
      await prisma.$transaction(async tx => {
        const existingRows = (requestedIds.length || requestedNos.length)
          ? await tx.outboundOrder.findMany({
              where: {
                OR: [
                  ...(requestedIds.length ? [{ id: { in: requestedIds } }] : []),
                  ...(requestedNos.length ? [{ outboundNo: { in: requestedNos } }] : []),
                ],
              },
            })
          : []
        if (scope && existingRows.some(item => item.customerId !== scope)) {
          crossTenantDenied = true
          return
        }
        const settlementByNo = new Map(
          existingRows.map(r => [
            r.outboundNo,
            {
              actualFeesTotal: r.actualFeesTotal,
              settlementDelta: r.settlementDelta,
              settlementStatus: r.settlementStatus,
              measuredVolumeM3: r.measuredVolumeM3,
              measuredWeightKg: r.measuredWeightKg,
              status: r.status,
              trackingNo: r.trackingNo,
              recipient: r.recipient,
              destRegion: r.destRegion,
              priceTemplateId: r.priceTemplateId,
              priceTemplateName: r.priceTemplateName,
              preDeductTotal: r.preDeductTotal,
              preDeductVolumeM3: r.preDeductVolumeM3,
              preDeductWeightKg: r.preDeductWeightKg,
              preDeductSnapshot: r.preDeductSnapshot,
              measureSnapshot: r.measureSnapshot,
              actualFeesSnapshot: r.actualFeesSnapshot,
            },
          ]),
        )
        for (const o of orders) {
          const outboundNo = String(o.outboundNo)
          const preserved = settlementByNo.get(outboundNo)
          const preDeductSnapshot =
            (o.preDeduct as Record<string, unknown> | null | undefined) ??
            (o.preDeductTotal != null
              ? {
                  destRegion: o.destRegion,
                  priceTemplateId: o.priceTemplateId,
                  priceTemplateName: o.priceTemplateName,
                  preDeductTotal: Number(o.preDeductTotal),
                  totalVolumeM3: o.preDeductVolumeM3,
                  totalWeightKg: o.preDeductWeightKg,
                  lines: o.preDeductFees || [],
                }
              : null)
          const data = {
            customerId: scope ?? (o.customerId as string | null | undefined) ?? null,
            source: String(o.source),
            stockSource: String(o.stockSource),
            refNo: (o.refNo as string | null | undefined) ?? null,
            orderNo: (o.orderNo as string | null | undefined) ?? null,
            type: String(o.type),
            warehouse: String(o.warehouse),
            items: Number(o.items),
            totalQty: Number(o.totalQty),
            status:
              preserved && ['shipped', 'delivered', 'partial_delivered', 'delivery_failed', 'cancelled', 'exception'].includes(preserved.status)
                ? preserved.status
                : String(o.status),
            destination: String(o.destination),
            createdAt: String(o.createdAt),
            trackingNo: (o.trackingNo as string | null | undefined) ?? preserved?.trackingNo ?? null,
            shippingMethod: (o.shippingMethod as string | null | undefined) ?? null,
            preDeductFees: o.preDeductFees ? JSON.stringify(o.preDeductFees) : null,
            recipient: o.recipient ? JSON.stringify(o.recipient) : preserved?.recipient ?? null,
            destRegion: preserved?.destRegion ?? (o.destRegion as string | null | undefined) ?? null,
            priceTemplateId: preserved?.priceTemplateId ?? (o.priceTemplateId as string | null | undefined) ?? null,
            priceTemplateName: preserved?.priceTemplateName ?? (o.priceTemplateName as string | null | undefined) ?? null,
            preDeductTotal: preserved?.preDeductTotal ?? (o.preDeductTotal != null ? Number(o.preDeductTotal) : null),
            preDeductVolumeM3: preserved?.preDeductVolumeM3 ?? (o.preDeductVolumeM3 != null ? Number(o.preDeductVolumeM3) : null),
            preDeductWeightKg: preserved?.preDeductWeightKg ?? (o.preDeductWeightKg != null ? Number(o.preDeductWeightKg) : null),
            preDeductSnapshot: preserved?.preDeductSnapshot ?? (preDeductSnapshot ? JSON.stringify(preDeductSnapshot) : null),
            measureSnapshot: preserved?.measureSnapshot ?? null,
            actualFeesSnapshot: preserved?.actualFeesSnapshot ?? null,
            actualFeesTotal: preserved?.actualFeesTotal ?? null,
            settlementDelta: preserved?.settlementDelta ?? null,
            settlementStatus: preserved?.settlementStatus ?? null,
            measuredVolumeM3: preserved?.measuredVolumeM3 ?? null,
            measuredWeightKg: preserved?.measuredWeightKg ?? null,
            scheduledDeliveryDate: (o.scheduledDeliveryDate as string | null | undefined) ?? null,
            sellerStoreName: (o.sellerStoreName as string | null | undefined) ?? null,
            takealotDestWarehouse: (o.takealotDestWarehouse as string | null | undefined) ?? null,
            takealotSellerId: (o.takealotSellerId as string | null | undefined) ?? null,
            takealotBookingRef: (o.takealotBookingRef as string | null | undefined) ?? null,
            shipmentDueDate: (o.shipmentDueDate as string | null | undefined) ?? null,
            remark: (o.remark as string | null | undefined) ?? null,
            exceptionCode: (o.exceptionCode as string | null | undefined) ?? null,
            exceptionReason: (o.exceptionReason as string | null | undefined) ?? null,
            lineItems: o.lineItems ? JSON.stringify(o.lineItems) : null,
            attachments: o.attachments ? JSON.stringify(o.attachments) : null,
          }
          await tx.outboundOrder.upsert({
            where: { outboundNo },
            create: { id: String(o.id), outboundNo, ...data },
            update: data,
          })
        }
      })
      if (crossTenantDenied) {
        return res.status(403).json({ error: 'Cross-customer mutation denied' })
      }
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.delete('/api/outbound-orders/:outboundNo', async (req, res) => {
    try {
      const outboundNo = String(req.params.outboundNo || '').trim()
      if (!outboundNo) {
        res.status(400).json({ error: '缺少出库单号' })
        return
      }
      const scope = customerScope(req as AuthenticatedRequest)
      const result = await prisma.outboundOrder.deleteMany({
        where: { outboundNo, ...(scope ? { customerId: scope } : {}) },
      })
      if (scope && result.count === 0) return res.status(404).json({ error: '出库单不存在' })
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.get('/api/billing', async (req: AuthenticatedRequest, res) => {
    try {
      if (!assertBillingReadPermission(req, res)) return
      if (req.auth?.role !== 'sys_admin' && req.query.customerCode && String(req.query.customerCode).trim().toUpperCase() !== req.auth?.customerCode) return res.status(403).json({ error: '不能读取其它客户的账务，请使用当前客户身份核对' })
      const code = req.auth?.role === 'sys_admin' ? String(req.query.customerCode || '').trim() : req.auth?.customerCode || ''
      if (!code) return res.json({ creditBalance: 0, feeRecords: [], bills: [], monthlySpent: 0, pendingBill: 0, reservedAmount: 0, customerSelectionRequired: true, source: 'unselected' })
      res.json(await fetchErpBillingSnapshot(code))
    } catch (error) { sendErpError(res, error) }
  })

  app.put('/api/logistics', async (req, res) => {
    try {
      let records = req.body as Record<string, unknown>[]
      records = await filterDeletedSnapshotRows(prisma, 'logistics', records)
      const scope = customerScope(req as AuthenticatedRequest)
      if (scope) {
        const requestedOutboundNos = new Set(records.map(item => String(item.outboundNo)))
        const existingLogistics = await prisma.logisticsRecord.findMany({
          where: { id: { in: records.map(item => String(item.id)) } },
          select: { outboundNo: true },
        })
        for (const item of existingLogistics) requestedOutboundNos.add(item.outboundNo)
        const owned = await prisma.outboundOrder.findMany({
          where: { customerId: scope, outboundNo: { in: [...requestedOutboundNos] } },
          select: { outboundNo: true },
        })
        const ownedNos = new Set(owned.map(item => item.outboundNo))
        if ([...requestedOutboundNos].some(outboundNo => !ownedNos.has(outboundNo))) {
          return res.status(403).json({ error: 'Cross-customer mutation denied' })
        }
      }
      await prisma.$transaction(async tx => {
        for (const r of records) {
          const id = String(r.id)
          const data = {
              refNo: String(r.refNo),
              outboundNo: String(r.outboundNo),
              carrier: String(r.carrier),
              trackingNo: String(r.trackingNo),
              status: String(r.status),
              destination: String(r.destination),
              updatedAt: String(r.updatedAt),
              exceptionCode: (r.exceptionCode as string | null | undefined) ?? null,
              exceptionReason: (r.exceptionReason as string | null | undefined) ?? null,
          }
          await tx.logisticsRecord.upsert({
            where: { id },
            create: { id, ...data, podStatus: 'not_required' },
            update: data,
          })
        }
      })
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  // Financial records are produced by ERP operations, never by browser snapshots.
  app.put('/api/billing', (_req, res) => {
    res.status(405).json({ error: '余额和费用不支持直接修改，请刷新页面后通过账单、充值或出库单核对' })
  })
  app.delete('/api/billing/pre-deduct/:outboundNo', (_req, res) => {
    res.status(405).json({ error: '请通过出库单撤回或取消并核对预扣退还；历史差异请联系财务' })
  })

  app.put('/api/fee-templates', requireSysAdmin, async (req, res) => {
    if (useErpPricingSource()) {
      return res.status(410).json({ error: '价格模板与地区模板已迁移至 ERP 财务模块统一维护，请前往 ERP 操作' })
    }
    try {
      const body = req.body as {
        priceTemplate?: Record<string, unknown>
        priceTemplates?: Record<string, unknown>[]
        storageTemplate: Record<string, unknown>
        regionDispatchRules: Record<string, unknown>[]
      }

      const priceTemplates = body.priceTemplates?.length
        ? body.priceTemplates
        : body.priceTemplate
          ? [body.priceTemplate]
          : []

      await prisma.$transaction(async tx => {
        for (const priceTemplate of priceTemplates) {
          const id = String(priceTemplate.id)
          const data = {
              name: String(priceTemplate.name),
              regionCode: String(priceTemplate.regionCode ?? 'jhb'),
              warehouseId: String(priceTemplate.warehouseId),
              status: String(priceTemplate.status),
              handling: JSON.stringify(priceTemplate.handling),
              shippingByRegion: JSON.stringify(priceTemplate.shippingByRegion),
              pickupByRegion: JSON.stringify(priceTemplate.pickupByRegion ?? {}),
              updatedAt: String(priceTemplate.updatedAt),
          }
          await tx.priceTemplate.upsert({
            where: { id },
            create: { id, ...data },
            update: data,
          })
        }

        const storageId = String(body.storageTemplate.id)
        const storageData = {
            name: String(body.storageTemplate.name),
            warehouseId: String(body.storageTemplate.warehouseId),
            status: String(body.storageTemplate.status),
            billingUnit: String(body.storageTemplate.billingUnit),
            pricePerCbmPerDay: Number(body.storageTemplate.pricePerCbmPerDay),
            pricePerPiecePerDay: Number(body.storageTemplate.pricePerPiecePerDay),
            minChargePerDay: Number(body.storageTemplate.minChargePerDay),
            freeStorageDays: Number(body.storageTemplate.freeStorageDays),
            updatedAt: String(body.storageTemplate.updatedAt),
        }
        await tx.storageRentTemplate.upsert({
          where: { id: storageId },
          create: { id: storageId, ...storageData },
          update: storageData,
        })

        for (const r of body.regionDispatchRules) {
          const id = String(r.id)
          const data = {
              code: String(r.code),
              label: String(r.label),
              shippingMethod: String(r.shippingMethod),
              enabled: Boolean(r.enabled),
              remark: (r.remark as string | null | undefined) ?? null,
          }
          await tx.regionDispatchRule.upsert({
            where: { id },
            create: { id, ...data },
            update: data,
          })
        }
      })

      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.delete('/api/fee-templates/price/:id', requireSysAdmin, async (req, res) => {
    if (useErpPricingSource()) {
      return res.status(410).json({ error: '价格模板已迁移至 ERP 财务模块统一维护，请前往 ERP 操作' })
    }
    try {
      await prisma.priceTemplate.deleteMany({ where: { id: String(req.params.id) } })
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.delete('/api/fee-templates/region/:id', requireSysAdmin, async (req, res) => {
    if (useErpPricingSource()) {
      return res.status(410).json({ error: '地区模板已迁移至 ERP 财务模块统一维护，请前往 ERP 操作' })
    }
    try {
      await prisma.regionDispatchRule.deleteMany({ where: { id: String(req.params.id) } })
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.put('/api/platform-sku-mappings', async (req, res) => {
    try {
      const list = req.body as Record<string, unknown>[]
      const scope = customerScope(req as AuthenticatedRequest)
      const catalogSkus = await catalogBindingSkus(prisma)
      if (scope) {
        const existing = await prisma.platformSkuMapping.findMany({
          where: { id: { in: list.map(item => String(item.id)) } },
          select: { customerId: true },
        })
        if (existing.some(item => item.customerId !== scope)) {
          return res.status(403).json({ error: 'Cross-customer mutation denied' })
        }
      }
      await prisma.$transaction(async tx => {
        const all = await tx.platformSkuMapping.findMany()
        for (const m of list) {
          const id = String(m.id)
          const source = catalogMappingSource(m.lines, catalogSkus, m.stockSource)
          const data = {
              customerId: scope ?? (m.customerId as string | null | undefined) ?? null,
              sellerId: (m.sellerId as string | null | undefined) ?? null,
              platform: String(m.platform),
              storeId: String(m.storeId),
              storeName: String(m.storeName),
              platformSkuId: (m.platformSkuId as string | null | undefined) || null,
              platformBarcode: String(m.platformBarcode),
              platformTitle: String(m.platformTitle),
              platformListingId: (m.platformListingId as string | null | undefined) ?? null,
              lines: JSON.stringify(m.lines ?? []),
              status: source === 'catalog' && m.status === 'pending_review' ? 'active' : String(m.status),
              stockSource: source,
              syncSource: String(m.syncSource),
              version: Number(m.version),
              hasInventory: Boolean(m.hasInventory),
              lastSyncAt: (m.lastSyncAt as string | null | undefined) ?? null,
              updatedAt: String(m.updatedAt),
          }
          await assertOwnedBindingMutation(tx, all.find(row => row.id === id), { id, ...data }, all)
          const saved = await tx.platformSkuMapping.upsert({
            where: { id },
            create: { id, ...data },
            update: data,
          })
          const existingIndex = all.findIndex(row => row.id === id)
          if (existingIndex >= 0) all[existingIndex] = saved
          else all.push(saved)
        }
      })
      res.json({ ok: true })
    } catch (e) {
      if (e instanceof OwnedBindingLockedError) return res.status(409).json({ error: e.message })
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.delete('/api/platform-sku-mappings/:id', async (req, res) => {
    try {
      const scope = customerScope(req as AuthenticatedRequest)
      const result = await prisma.$transaction(async tx => {
        const previous = await tx.platformSkuMapping.findFirst({ where: { id: String(req.params.id), ...(scope ? { customerId: scope } : {}) } })
        if (previous) await assertOwnedBindingMutation(tx, previous, undefined, [])
        return tx.platformSkuMapping.deleteMany({ where: { id: String(req.params.id), ...(scope ? { customerId: scope } : {}) } })
      })
      if (scope && result.count === 0) return res.status(404).json({ error: '绑定不存在' })
      res.json({ ok: true })
    } catch (e) {
      if (e instanceof OwnedBindingLockedError) return res.status(409).json({ error: e.message })
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })


  app.put('/api/inbound-orders', async (req, res) => {
    try {
      let list = req.body as Record<string, unknown>[]

      const scope = customerScope(req as AuthenticatedRequest)
      if (!Array.isArray(list) || list.some(o => !o || !String(o.id || '').trim() || !String(o.inboundNo || '').trim())) {
        return res.status(400).json({ error: '入库单缺少标识或单号' })
      }
      const owner = scope || String(list[0]?.customerId || '')
      const requestId = list[0]?.saveRequestId
      if (!requestId || list.some(o => o.saveRequestId !== requestId)) return res.status(409).json({ error: '保存页面版本已更新，请保留输入并重新打开入库记录；本次未覆盖任何单据' })
      const canonical = new Map<string, ErpInboundOrder>()
      for (const o of list) {
        assertInboundInputCounts(o)
        if (typeof o.erpRevision === 'string' && /^[a-f0-9]{64}$/.test(o.erpRevision)) {
          const current = await fetchErpInboundByNo(String(o.inboundNo))
          canonical.set(String(o.inboundNo), { ...current, inboundType: sanitizeOmsInboundType(current.inboundType) })
        }
      }
      const result = await runInboundSave(prisma, requestId, (req as AuthenticatedRequest).auth!.userId, owner,
        list.map(o => ({ order: o, expected: o.omsRevision === undefined ? null : o.omsRevision })), async (tx, o) => {
          const id = String(o.id)
          const data = {
              customerId: scope ?? (o.customerId as string | null | undefined) ?? null,
              inboundNo: String(o.inboundNo),
              source: String(o.source || '客户自发'),
              inboundType: sanitizeOmsInboundType(String(o.inboundType)),
              deliveryMethod: String(o.deliveryMethod),
              stockSource: 'owned',
              boxCount: Number(o.boxCount),
              skuCount: Number(o.skuCount),
              totalQty: Number(o.totalQty),
              receivedQty: Number(o.receivedQty ?? 0),
              status: String(o.status),
              createdAt: String(o.createdAt),
              eta: (o.eta as string | null | undefined) ?? null,
              warehouse: String(o.warehouse),
              referenceNo: (o.referenceNo as string | null | undefined) ?? null,
              trackingNo: (o.trackingNo as string | null | undefined) ?? null,
              contact: (o.contact as string | null | undefined) ?? null,
              contactPhone: (o.contactPhone as string | null | undefined) ?? null,
              skuHint: (o.skuHint as string | null | undefined) ?? null,
              remark: (o.remark as string | null | undefined) ?? null,
              exceptionCode: (o.exceptionCode as string | null | undefined) ?? null,
              exceptionReason: (o.exceptionReason as string | null | undefined) ?? null,
              lineItems: o.lineItems ? JSON.stringify(o.lineItems) : null,
              attachments: o.attachments ? JSON.stringify(o.attachments) : null,
          }
          return saveInboundOrder(tx, id, data, scope, o.erpRevision, canonical.get(data.inboundNo))
      }, async (tx, incoming, current) => {
        const kind = incoming.omsAcknowledgementKind
        if (!['create', 'update', 'reactivate', 'withdraw', 'void'].includes(kind)) return false
        if (incoming.status === 'draft' && kind !== 'withdraw') return false
        const trusted = canonical.get(String(incoming.inboundNo))
        if (!trusted?.omsCustomerCode) return false
        // Validate a withdrawn draft as canonical voided, not the staging bypass.
        // Arbitrary draft plans cannot use this exception to change quantities.
        const data = { ...current, ...incoming, source: String(incoming.source || '客户自发'), stockSource: 'owned', deliveryMethod: String(incoming.deliveryMethod),
          boxCount: Number(incoming.boxCount), skuCount: Number(incoming.skuCount), totalQty: Number(incoming.totalQty), receivedQty: Number(incoming.receivedQty ?? 0),
          createdAt: String(incoming.createdAt), warehouse: String(incoming.warehouse), status: incoming.status === 'draft' ? 'voided' : String(incoming.status),
          inboundType: sanitizeOmsInboundType(String(incoming.inboundType)), lineItems: JSON.stringify(incoming.lineItems || []), attachments: JSON.stringify(incoming.attachments || []) }
        await assertInboundSnapshot(tx, data, trusted.omsCustomerCode, incoming.erpRevision, trusted)
        return true
      })
      res.json({ ok: true, ...result })
    } catch (e) {
      console.error(e)
      if (e instanceof InboundIdentityError) return res.status(e.status).json({ error: e.message })
      if (e instanceof ErpApiError) return sendErpError(res, e)
      if ((e as { code?: string }).code === 'P2002') {
        return res.status(409).json({ error: '入库单号已存在或刚被同步，请刷新后重试' })
      }
      res.status(500).json({ error: '入库单保存失败，请稍后重试' })
    }
  })

  app.post('/api/inbound-orders/saves/:customerId/:requestId/:action', async (req, res) => {
    try {
      const { customerId, requestId, action } = req.params
      if (!['check', 'cancel'].includes(action)) return res.status(404).json({ error: '原保存操作不存在，请返回入库记录' })
      if (!assertCustomerId(req as AuthenticatedRequest, res, customerId)) return
      const list = req.body
      if (!Array.isArray(list)) return res.status(400).json({ error: '缺少原保存资料，请保留记录并核对' })
      const result = await resolveInboundSave(prisma, requestId, (req as AuthenticatedRequest).auth!.userId, customerId,
        list.map(o => ({ order: o, expected: o?.omsRevision === undefined ? null : o.omsRevision })), action === 'cancel')
      res.json(result)
    } catch (error) {
      if (error instanceof InboundIdentityError) return res.status(error.status).json({ error: error.message })
      console.error(error);res.status(500).json({ error: '原保存结果暂无法核对，请保留原请求并稍后重试' })
    }
  })

  app.get('/api/inbound-orders/by-no/:inboundNo', async (req, res) => {
    try {
      const scope = customerScope(req as AuthenticatedRequest)
      if (scope === '') return res.status(403).json({ error: '客户身份无效，请重新登录' })
      const row = await prisma.inboundOrder.findFirst({ where: { inboundNo: req.params.inboundNo, ...(scope ? { customerId: scope } : {}) } })
      if (!row) return res.status(404).json({ error: '当前客户的入库记录不存在，请返回列表核对' })
      const plan = readInboundPlan(row, row.status === 'draft')
      res.json({ ...row, ...plan, omsRevision: inboundSavedVersion(row) })
    } catch (error) {
      if (error instanceof InboundIdentityError) return res.status(error.status).json({ error: `已保存记录无法读取，请保留原资料并联系管理员核对。${error.message}` })
      console.error(error);res.status(500).json({ error: '读取已保存入库记录失败，请稍后重试' })
    }
  })

  app.delete('/api/inbound-orders/:id', async (req, res) => {
    try {
      const result = await deleteInboundDraft(prisma, String(req.params.id), customerScope(req as AuthenticatedRequest))
      res.json(result)
    } catch (error) {
      if (error instanceof InboundIdentityError) return res.status(error.status).json({ error: error.message })
      console.error(error)
      res.status(500).json({ error: '删除结果暂无法确认，请返回入库记录刷新核对后重试原操作' })
    }
  })

  class ReturnSnapshotScopeError extends Error {}
  class ReturnSnapshotStateError extends Error {}

  app.put('/api/return-orders', async (req, res) => {
    try {
      const list = req.body as Record<string, unknown>[]
      const scope = customerScope(req as AuthenticatedRequest)
      await prisma.$transaction(async tx => {
        for (const o of list) {
          const id = String(o.id)
          const previousForm = await tx.returnOrder.findUnique({ where: { id }, select: { remark: true, customerId: true, status: true } })
          if (scope && previousForm && previousForm.customerId !== scope) throw new ReturnSnapshotScopeError()
          if (o.status === 'draft' && previousForm && !['draft', 'cancelled', 'submission_pending'].includes(previousForm.status)) {
            throw new ReturnSnapshotStateError()
          }
          const sanitizedAttachments = sanitizeAttachmentList(o.attachments)
          if (!sanitizedAttachments.ok) throw new ReturnFormValidationError(sanitizedAttachments.error)
          const data = {
            customerId: scope ?? (o.customerId as string | null | undefined) ?? null,
            returnNo: String(o.returnNo),
            orderNo: String(o.orderNo),
            referenceNo: (o.referenceNo as string | null | undefined) ?? null,
            trackingNo: (o.trackingNo as string | null | undefined) ?? null,
            sellerStoreName: (o.sellerStoreName as string | null | undefined) ?? null,
            sellerTaxNo: (o.sellerTaxNo as string | null | undefined) ?? null,
            returnWarehouse: (o.returnWarehouse as string | null | undefined) ?? null,
            expectedArrivalAt: (o.expectedArrivalAt as string | null | undefined) ?? null,
            returnReason: String(o.returnReason),
            returnDescription: (o.returnDescription as string | null | undefined) ?? null,
            requestedProcess: String(o.requestedProcess),
            status: String(o.status),
            processResult: (o.processResult as string | null | undefined) ?? null,
            processRemark: (o.processRemark as string | null | undefined) ?? null,
            receivedAt: (o.receivedAt as string | null | undefined) ?? null,
            processedAt: (o.processedAt as string | null | undefined) ?? null,
            createdAt: String(o.createdAt),
            lineItems: o.lineItems ? JSON.stringify(o.lineItems) : null,
            remark: writeReturnFormMetadata(o, previousForm?.remark),
            attachments: sanitizedAttachments.value ? JSON.stringify(sanitizedAttachments.value) : null,
            estimatedFeeTotal: o.estimatedFeeTotal == null ? null : String(o.estimatedFeeTotal),
            totalVolumeCbm: o.totalVolumeCbm == null ? null : String(o.totalVolumeCbm),
            inspectionResult: (o.inspectionResult as string | null | undefined) ?? null,
            inspectionRemark: (o.inspectionRemark as string | null | undefined) ?? null,
            customerDecision: (o.customerDecision as string | null | undefined) ?? null,
            customerDecidedAt: (o.customerDecidedAt as string | null | undefined) ?? null,
            customerProcessChoice: (o.customerProcessChoice as string | null | undefined) ?? null,
          }
          if (!previousForm) {
            await tx.returnOrder.create({ data: { id, ...data } })
            continue
          }
          const updated = await tx.returnOrder.updateMany({
            where: { id, status: previousForm.status, ...(scope ? { customerId: scope } : {}) },
            data,
          })
          if (!updated.count) throw new ReturnSnapshotStateError()
        }
      })
      res.json({ ok: true })
    } catch (e) {
      if (e instanceof ReturnSnapshotStateError) return res.status(409).json({ error: '退件状态已变化，保存未完成，请返回退件处理刷新核对' })
      if (e instanceof ReturnSnapshotScopeError) return res.status(403).json({ error: '无法保存其他客户或归属已变化的退件，请刷新后核对' })
      if ((e as { code?: string }).code === 'P2002') return res.status(409).json({ error: '退件单号或记录标识已存在，请刷新后核对' })
      if (e instanceof ReturnFormValidationError) return res.status(400).json({ error: e.message })
      console.error(e)
      res.status(500).json({ error: '退件保存失败，请刷新核对当前记录后重试' })
    }
  })

  app.delete('/api/return-orders/:id', async (req, res) => {
    try {
      const scope = customerScope(req as AuthenticatedRequest)
      const target = await prisma.returnOrder.findFirst({
        where: { id: String(req.params.id), ...(scope ? { customerId: scope } : {}) },
        select: { id: true, status: true },
      })
      if (!target) return res.status(404).json({ error: '退件单不存在' })
      if (req.query.expectedStatus !== undefined && req.query.expectedStatus !== target.status) {
        return res.status(409).json({ error: '退件单状态已变化，请刷新后核对' })
      }
      if (!['draft', 'cancelled'].includes(target.status)) {
        return res.status(400).json({ error: '仅草稿或已撤回的退件可以删除，请先核对退件状态' })
      }
      const result = await prisma.returnOrder.deleteMany({
        where: { id: target.id, status: target.status, ...(scope ? { customerId: scope } : {}) },
      })
      if (result.count === 0) return res.status(409).json({ error: '退件单状态已变化，请刷新后核对' })
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: '退件删除结果暂无法确认，请刷新退件列表核对后再试' })
    }
  })

  app.put('/api/orders', async (req, res) => {
    try {
      const list = req.body as Record<string, unknown>[]
      const scope = customerScope(req as AuthenticatedRequest)
      if (scope) {
        const existing = await prisma.order.findMany({
          where: { id: { in: list.map(item => String(item.id)) } },
          select: { customerId: true },
        })
        if (existing.some(item => item.customerId !== scope)) {
          return res.status(403).json({ error: 'Cross-customer mutation denied' })
        }
      }
      await prisma.$transaction(async tx => {
        for (const o of list) {
          const id = String(o.id)
          const data = {
              orderNo: String(o.orderNo),
              customerId: scope ?? (o.customerId as string | null | undefined) ?? null,
              platform: String(o.platform),
              store: String(o.store),
              country: String(o.country),
              countryCode: String(o.countryCode),
              skuCount: Number(o.skuCount),
              warehouse: String(o.warehouse),
              logistics: String(o.logistics),
              status: String(o.status),
              exception: (o.exception as string | null | undefined) ?? null,
              exceptionReason: (o.exceptionReason as string | null | undefined) ?? null,
              amount: Number(o.amount),
              createdAt: String(o.createdAt),
              recipient: String(o.recipient),
              address: String(o.address),
              items: JSON.stringify(o.items ?? []),
              tracking: JSON.stringify(o.tracking ?? []),
              fees: JSON.stringify(o.fees ?? []),
              logs: JSON.stringify(o.logs ?? []),
          }
          await tx.order.upsert({
            where: { id },
            create: { id, ...data },
            update: data,
          })
        }
      })
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })

  app.put('/api/payment-methods', requireSysAdmin, async (req, res) => {
    try {
      const list = req.body as Record<string, unknown>[]
      await prisma.$transaction(async tx => {
        for (const m of list) {
          const id = String(m.id)
          const data = {
              type: String(m.type),
              title: String(m.title),
              enabled: Boolean(m.enabled ?? true),
              sortOrder: Number(m.sortOrder ?? 0),
              bankName: (m.bankName as string | null | undefined) ?? null,
              accountName: (m.accountName as string | null | undefined) ?? null,
              accountNumber: (m.accountNumber as string | null | undefined) ?? null,
              branch: (m.branch as string | null | undefined) ?? null,
              swiftCode: (m.swiftCode as string | null | undefined) ?? null,
              qrCodeUrl: (m.qrCodeUrl as string | null | undefined) ?? null,
              accountId: (m.accountId as string | null | undefined) ?? null,
              customText: String(m.customText ?? ''),
              updatedAt: String(m.updatedAt ?? new Date().toISOString().slice(0, 10)),
          }
          await tx.paymentMethod.upsert({
            where: { id },
            create: { id, ...data },
            update: data,
          })
        }
      })
      res.json({ ok: true })
    } catch (e) {
      console.error(e)
      res.status(500).json({ error: String(e) })
    }
  })
}
