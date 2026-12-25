import type express from 'express'
import type { PrismaClient } from '@prisma/client'
import { assertCustomerCode, customerScope, type AuthenticatedRequest } from '../auth.js'
import {
  cancelErpInboundAsn,
  cancelErpOutbound,
  cancelErpReturn as cancelErpReturnApi,
  createErpInboundAsn,
  createErpOutbound,
  createErpReturn,
  decideErpReturn as decideErpReturnApi,
  downloadErpOutboundPod,
  downloadErpReturnAttachment,
  fetchErpInboundByNo,
  fetchErpInboundsByCustomer,
  fetchErpLogisticsByCustomer,
  fetchErpOutboundByNo,
  fetchErpOutboundsByCustomer,
  fetchErpReturnByNo,
  fetchErpReturnsByCustomer,
  fetchErpSkuOutbounds,
  reactivateErpInboundAsn,
  resolveErpInboundOriginal,
  updateErpInboundAsn,
} from '../erpClient.js'
import { readSavedInboundDrafts } from '../inbound-draft-read.util.js'
import { InboundIdentityError } from '../inbound-order-persistence.util.js'
import { requireOutboundAttachmentContent } from '../outbound-attachment-content.util.js'
import { resolveServerOutboundPreDeduct } from '../outbound-pre-deduct.util.js'
import { enforceOutboundRelabelLabels } from '../outbound-relabel-guard.util.js'
import {
  authenticatedCustomerCode,
  mapOmsAsnRequest,
  sendErpError,
  type OmsAsnRequestItem,
} from './shared.js'

export function registerErpFulfillmentRoutes(app: express.Express, prisma: PrismaClient) {
  app.post('/api/erp/inbound', async (req, res) => {
    try {
      const body = req.body as {
        inboundNo?: string
    clientRequestId?: string
    expectedVersion?: string
        customerCode?: string
        customerId?: string
        warehouseCode?: string
        trackingNo?: string
        remark?: string
        source?: string
        inboundType?: string
        deliveryMethod?: string
        stockSource?: string
        referenceNo?: string
        eta?: string
        contact?: string
        contactPhone?: string
        items?: OmsAsnRequestItem[]
        attachments?: { fileName: string; contentBase64?: string; fileType?: string; url?: string }[]
      }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })

      const result = await createErpInboundAsn(mapOmsAsnRequest(body, customerCode))
      res.json(result)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.put('/api/erp/inbound/:inboundNo', async (req, res) => {
    try {
      const inboundNo = String(req.params.inboundNo || '').trim()
      if (!inboundNo) return res.status(400).json({ error: '缺少入库单号' })
      const body = req.body as {
        inboundNo?: string
    clientRequestId?: string
    expectedVersion?: string
        customerCode?: string
        customerId?: string
        warehouseCode?: string
        trackingNo?: string
        remark?: string
        source?: string
        inboundType?: string
        deliveryMethod?: string
        stockSource?: string
        referenceNo?: string
        eta?: string
        contact?: string
        contactPhone?: string
        items?: OmsAsnRequestItem[]
        attachments?: { fileName: string; contentBase64?: string; fileType?: string; url?: string }[]
      }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })

      const result = await updateErpInboundAsn(inboundNo, mapOmsAsnRequest({ ...body, inboundNo }, customerCode))
      res.json(result)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/erp/inbound/:inboundNo/cancel', async (req, res) => {
    try {
      const inboundNo = String(req.params.inboundNo || '').trim()
      if (!inboundNo) return res.status(400).json({ error: '缺少入库单号' })
      const body = req.body as { customerCode?: string; customerId?: string; clientRequestId?: string; expectedVersion?: string }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })
      res.json(await cancelErpInboundAsn(inboundNo, customerCode, { clientRequestId: body.clientRequestId, expectedVersion: body.expectedVersion }))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post(['/api/erp/inbound/:inboundNo/original/check', '/api/erp/inbound/:inboundNo/original/cancel'], async (req, res) => {
    try {
      const inboundNo = String(req.params.inboundNo || '').trim()
      const body = req.body as { customerCode?: string; kind?: string; original?: Record<string, unknown> }
      const original = body.original
      const customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!inboundNo || !customerCode || !original || Array.isArray(original) || typeof original !== 'object'
        || original.customerCode !== customerCode || !['create', 'update', 'reactivate', 'cancel'].includes(body.kind || '')) {
        return res.status(400).json({ error: '原入库请求、操作类型或客户编码无效，请保留原记录并核对' })
      }
      if (body.kind !== 'cancel' && original.inboundNo !== inboundNo) return res.status(400).json({ error: '原请求单号与当前单据不一致，请保留原记录' })
      const payload = body.kind === 'cancel'
        ? { customerCode, clientRequestId: original.clientRequestId, expectedVersion: original.expectedVersion }
        : mapOmsAsnRequest(original, customerCode)
      res.json(await resolveErpInboundOriginal(inboundNo, req.path.endsWith('/cancel') ? 'cancel' : 'check', {
        customerCode, kind: body.kind as 'create' | 'update' | 'reactivate' | 'cancel', original: payload,
      }))
    } catch (error) { sendErpError(res, error) }
  })

  app.post('/api/erp/inbound/:inboundNo/reactivate', async (req, res) => {
    try {
      const inboundNo = String(req.params.inboundNo || '').trim()
      if (!inboundNo) return res.status(400).json({ error: '缺少入库单号' })
      const body = req.body as {
        inboundNo?: string
    clientRequestId?: string
    expectedVersion?: string
        customerCode?: string
        customerId?: string
        warehouseCode?: string
        trackingNo?: string
        remark?: string
        source?: string
        inboundType?: string
        deliveryMethod?: string
        stockSource?: string
        referenceNo?: string
        eta?: string
        contact?: string
        contactPhone?: string
        items?: OmsAsnRequestItem[]
        attachments?: { fileName: string; contentBase64?: string; fileType?: string; url?: string }[]
      }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })
      res.json(await reactivateErpInboundAsn(inboundNo, mapOmsAsnRequest({ ...body, inboundNo }, customerCode)))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/inbound/by-customer/:customerCode', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      const result = await fetchErpInboundsByCustomer(req.params.customerCode)
      const cancelledNos = result.items.filter(row => ['cancelled', 'voided'].includes(row.omsStatus) || row.status === 'cancelled').filter(row => row.totalReceivedQty === 0).map(row => row.inboundNo)
      const saved = await readSavedInboundDrafts(prisma, req.params.customerCode, customerScope(req as AuthenticatedRequest), cancelledNos)
      res.json({ ...result, ...saved })
    } catch (e) {
      if (e instanceof InboundIdentityError) return res.status(e.status).json({ error: e.message })
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/inbound/:inboundNo', async (req, res) => {
    try {
      const scope = customerScope(req as AuthenticatedRequest)
      if (scope) {
        const owned = await prisma.inboundOrder.findFirst({
          where: { inboundNo: req.params.inboundNo, customerId: scope },
          select: { id: true },
        })
        if (!owned) return res.status(404).json({ error: '未找到该入库单' })
      }
      res.json(await fetchErpInboundByNo(req.params.inboundNo))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** 退件：OMS 预约 → ERP */
  app.post('/api/erp/returns', async (req, res) => {
    try {
      const body = req.body as {
        returnNo?: string
        customerCode?: string
        customerId?: string
        orderNo?: string
        referenceNo?: string
        trackingNo?: string
        sellerStoreName?: string
        sellerTaxNo?: string
        returnWarehouse?: string
        expectedArrivalAt?: string
        returnReason?: string
        returnDescription?: string
        requestedProcess?: string
        remark?: string
        attachments?: { fileType?: string; fileName: string; contentBase64?: string; url?: string }[]
        items?: { sku: string; quantity: number; productName?: string }[]
      }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })
      const returnWarehouse = String(body.returnWarehouse || '').trim().toUpperCase()
      if (!['JHB3', 'CPT2', 'DBN'].includes(returnWarehouse)) {
        return res.status(400).json({ error: '请选择退件仓库（JHB3 / CPT2 / DBN）' })
      }
      const attachments = (body.attachments || []).map(a => {
        let contentBase64 = a.contentBase64
        if (!contentBase64 && a.url?.startsWith('data:')) {
          contentBase64 = a.url.split(',')[1] || ''
        }
        return {
          fileType: a.fileType || 'return_doc',
          fileName: a.fileName,
          contentBase64: contentBase64 || '',
        }
      }).filter(a => a.fileName && a.contentBase64)
      const result = await createErpReturn({
        returnNo: body.returnNo,
        customerCode,
        orderNo: String(body.orderNo || ''),
        referenceNo: body.referenceNo,
        trackingNo: body.trackingNo,
        sellerStoreName: body.sellerStoreName,
        sellerTaxNo: body.sellerTaxNo,
        returnWarehouse,
        expectedArrivalAt: body.expectedArrivalAt,
        returnReason: String(body.returnReason || ''),
        returnDescription: body.returnDescription,
        requestedProcess: String(body.requestedProcess || ''),
        remark: body.remark,
        attachments,
        items: body.items || [],
      })
      res.json(result)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/returns/by-customer/:customerCode', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpReturnsByCustomer(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/erp/returns/:returnNo/cancel', async (req, res) => {
    try {
      const returnNo = String(req.params.returnNo || '').trim()
      const body = req.body as { customerCode?: string; customerId?: string; clientRequestId?: string; expectedUpdatedAt?: string }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })
      res.json(await cancelErpReturnApi(returnNo, customerCode, body.clientRequestId, body.expectedUpdatedAt))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/erp/returns/:returnNo/decide', async (req, res) => {
    try {
      const returnNo = String(req.params.returnNo || '').trim()
      const body = req.body as {
        customerCode?: string
        customerId?: string
        decision?: 'keep' | 'discard'
        processChoice?: string
      }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })
      if (body.decision !== 'keep' && body.decision !== 'discard') {
        return res.status(400).json({ error: '请选择留货或不留货的处理决定' })
      }
      res.json(await decideErpReturnApi(returnNo, {
        customerCode,
        decision: body.decision,
        processChoice: body.processChoice,
      }))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/returns/:returnNo/attachment/:attachmentId', async (req, res) => {
    try {
      const customerCode = authenticatedCustomerCode(
        req,
        typeof req.query.customerCode === 'string' ? req.query.customerCode : undefined,
      )
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })
      const file = await downloadErpReturnAttachment(
        String(req.params.returnNo),
        Number(req.params.attachmentId),
        customerCode,
      )
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
      res.send(file.content)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/returns/:returnNo', async (req, res) => {
    try {
      const order = await fetchErpReturnByNo(req.params.returnNo)
      const scope = customerScope(req as AuthenticatedRequest)
      if (scope && order.customerCode !== authenticatedCustomerCode(req, null)) {
        return res.status(404).json({ error: '未找到该退件单' })
      }
      res.json(order)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** P1：预约出库 */
  app.post('/api/erp/outbound', async (req, res) => {
    try {
      const body = req.body as {
        outboundNo?: string
        customerCode?: string
        customerId?: string
        warehouseCode?: string
        platform?: string
        fbaNo?: string
        appointmentDate?: string
        shipmentDueDate?: string
        sellerStoreName?: string
        takealotSellerId?: string
        takealotBookingRef?: string
        parcelCount?: number
        remark?: string
        stockSource?: 'catalog' | 'owned'
        destType?: string
        fbaWarehouse?: string
        shippingMethod?: string
        destination?: string
        source?: string
        orderNo?: string
        recipient?: {
          name: string
          province?: string
          city: string
          postalCode: string
          phone: string
          address1: string
          address2?: string
          email?: string
        }
        items?: { sku: string; qty: number; productName?: string; needsRelabel?: boolean }[]
        attachments?: {
          fileType?: string
          fileName: string
          contentBase64?: string
          url?: string
          sku?: string
          platformBarcode?: string
          unitIndex?: number
          sourcePage?: number
          sourceRow?: number
          sourceColumn?: number
          labelRole?: string
          contentHash?: string
        }[]
        preDeduct?: {
          destRegion?: string
          priceTemplateId?: string
          priceTemplateName?: string
          preDeductTotal: number
          totalVolumeM3?: number
          totalWeightKg?: number
          lines: { type: string; label: string; amount: number; detail?: string }[]
          deductedAt?: string
          templateSnapshot?: {
            handling: { perOrderBase: number; perUnit: number; perSkuLine: number }
            shipping: { mode: 'volume' | 'weight'; ratePerCbm?: number; ratePerKg?: number; minCharge: number }
            pickup?: { perOrder: number; perUnit: number; minCharge: number }
            shippingMethod: string
            destRegion: string
          }
        }
      }
      let customerCode = authenticatedCustomerCode(req, body.customerCode)
      if (!customerCode && body.customerId) {
        const account = await prisma.customerAccount.findUnique({ where: { id: String(body.customerId) } })
        customerCode = account?.code?.trim() || ''
      }
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })

      const attachments = (body.attachments || []).map((a, index) => {
        const contentBase64 = requireOutboundAttachmentContent(a, index)
        return {
          fileType: a.fileType || 'other',
          fileName: a.fileName,
          contentBase64: contentBase64 || '',
          sku: a.sku,
          platformBarcode: a.platformBarcode,
          unitIndex: a.unitIndex,
          sourcePage: a.sourcePage,
          sourceRow: a.sourceRow,
          sourceColumn: a.sourceColumn,
          labelRole: a.labelRole,
          contentHash: a.contentHash,
        }
      })

      const relabelCheck = enforceOutboundRelabelLabels(body.items || [], attachments)
      if (relabelCheck.error) {
        return res.status(400).json({ error: relabelCheck.error })
      }

      const serverPreDeduct = await resolveServerOutboundPreDeduct(prisma, {
        customerCode,
        items: relabelCheck.items,
        shippingMethod: body.shippingMethod,
        destRegion: body.preDeduct?.destRegion,
        fbaWarehouse: body.fbaWarehouse,
      })

      const result = await createErpOutbound({
        outboundNo: body.outboundNo,
        customerCode,
        warehouseCode: body.warehouseCode || 'WMS-JHB-01',
        platform: body.platform,
        fbaNo: body.fbaNo,
        appointmentDate: body.appointmentDate,
        shipmentDueDate: body.shipmentDueDate,
        sellerStoreName: body.sellerStoreName,
        takealotSellerId: body.takealotSellerId,
        takealotBookingRef: body.takealotBookingRef,
        parcelCount: body.parcelCount,
        remark: body.remark,
        stockSource: body.stockSource,
        destType: body.destType,
        fbaWarehouse: body.fbaWarehouse,
        shippingMethod: body.shippingMethod,
        destination: body.destination,
        source: body.source,
        orderNo: body.orderNo,
        recipient: body.recipient,
        items: relabelCheck.items,
        attachments,
        preDeduct: serverPreDeduct ?? undefined,
      })
      res.json(result)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/outbound/by-customer/:customerCode', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpOutboundsByCustomer(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/outbound/by-customer/:customerCode/sku/:sku/outbounds', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpSkuOutbounds(req.params.customerCode, req.params.sku))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/erp/outbound/:outboundNo/cancel', async (req, res) => {
    try {
      const customerCode = authenticatedCustomerCode(req, req.body?.customerCode)
      if (!customerCode) return res.status(400).json({ error: '缺少客户编码' })
      res.json(await cancelErpOutbound(req.params.outboundNo, customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/outbound/:outboundNo', async (req, res) => {
    try {
      const scope = customerScope(req as AuthenticatedRequest)
      if (scope) {
        const owned = await prisma.outboundOrder.findFirst({
          where: { outboundNo: req.params.outboundNo, customerId: scope },
          select: { id: true },
        })
        if (!owned) return res.status(404).json({ error: '未找到该出库单' })
      }
      res.json(await fetchErpOutboundByNo(req.params.outboundNo))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  /** 签收单由 ERP 回传，OMS 仅提供查看和下载。 */
  app.post('/api/erp/outbound/:outboundNo/pod', (_req, res) => {
    res.status(405).json({ error: '签收单由 ERP 回传，请在 OMS 查看或下载' })
  })

  app.get('/api/erp/outbound/:outboundNo/pod', async (req, res) => {
    try {
      const customerCode = authenticatedCustomerCode(
        req,
        typeof req.query.customerCode === 'string' ? req.query.customerCode : undefined,
      )
      if (!customerCode) return res.status(400).json({ error: '缺少客户代码' })
      const file = await downloadErpOutboundPod(String(req.params.outboundNo), customerCode)
      const inline = req.query.inline === '1'
      const lower = file.fileName.toLowerCase()
      const mime = lower.endsWith('.pdf')
        ? 'application/pdf'
        : lower.endsWith('.png')
          ? 'image/png'
          : (lower.endsWith('.jpg') || lower.endsWith('.jpeg'))
            ? 'image/jpeg'
            : 'application/octet-stream'
      res.setHeader('Content-Type', mime)
      if (!inline) {
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
      }
      res.send(file.content)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/erp/logistics/by-customer/:customerCode', async (req, res) => {
    try {
      if (!assertCustomerCode(req as AuthenticatedRequest, res, req.params.customerCode)) return
      res.json(await fetchErpLogisticsByCustomer(req.params.customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })
}
