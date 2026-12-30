import type express from 'express'
import { Readable } from 'node:stream'
import type { PrismaClient } from '@prisma/client'
import { type AuthenticatedRequest } from '../auth.js'
import {
  cancelErpWorkOrder,
  createErpWorkOrder,
  estimateErpWorkOrder,
  fetchErpWorkOrderAttachmentResponse,
  fetchErpWorkOrderDetail,
  fetchErpWorkOrderOptions,
  fetchErpWorkOrders,
  uploadErpWorkOrderAttachmentStream,
  uploadErpWorkOrderTempAttachmentStream,
} from '../erpClient.js'
import { authenticatedCustomerCode, sendErpError } from './shared.js'

export function registerWorkOrdersRoutes(app: express.Express, prisma: PrismaClient) {
  async function resolveCustomerCode(req: express.Request, supplied?: unknown, customerId?: unknown) {
    let code = authenticatedCustomerCode(req, supplied)
    if (!code && customerId) {
      const account = await prisma.customerAccount.findUnique({ where: { id: String(customerId) } })
      code = account?.code?.trim() || ''
    }
    return code
  }

  app.get('/api/work-orders/options', async (req, res) => {
    try {
      const code = await resolveCustomerCode(req, req.query.customerCode)
      res.json(await fetchErpWorkOrderOptions(code || undefined))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/work-orders/estimate', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>
      const customerCode = await resolveCustomerCode(req, body.customerCode, body.customerId)
      if (!customerCode) return res.status(400).json({ error: '缺少客户编码，请先选择客户' })
      res.json(await estimateErpWorkOrder({
        customerCode,
        warehouseCode: String(body.warehouseCode || ''),
        serviceType: String(body.serviceType || ''),
        applyQty: body.applyQty != null ? Number(body.applyQty) : undefined,
        skuCount: body.skuCount != null ? Number(body.skuCount) : undefined,
        durationMinutes: body.durationMinutes != null ? Number(body.durationMinutes) : undefined,
      }))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/work-orders/temp-attachments', async (req, res) => {
    try {
      const auth = (req as AuthenticatedRequest).auth
      const contentType = String(req.header('content-type') || '')
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        return res.status(400).json({ error: '请使用表单文件方式上传附件' })
      }
      const customerCode = auth?.role === 'sys_admin'
        ? String(req.query.customerCode || '').trim() || undefined
        : auth?.customerCode || ''
      if (!customerCode) {
        return res.status(auth?.role === 'sys_admin' ? 400 : 403).json({ error: '缺少客户编码，请先选择客户' })
      }
      const scene = String(req.query.scene || 'customer_attachment').trim()
      const uploaded = await uploadErpWorkOrderTempAttachmentStream(
        { customerCode, scene },
        contentType,
        Readable.toWeb(req),
      )
      res.json(uploaded)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/work-orders', async (req, res) => {
    try {
      const auth = (req as AuthenticatedRequest).auth
      const customerCode = auth?.role === 'sys_admin'
        ? String(req.query.customerCode || '').trim() || undefined
        : auth?.customerCode || ''
      if (auth?.role !== 'sys_admin' && !customerCode) {
        return res.status(403).json({ error: '当前账号未绑定客户编码' })
      }
      const params = new URLSearchParams()
      if (customerCode) params.set('customerCode', customerCode)
      for (const key of ['workOrderNo', 'serviceType', 'status', 'warehouseCode', 'refOrSku', 'dateFrom', 'dateTo', 'keyword', 'page', 'pageSize']) {
        const val = String(req.query[key] || '').trim()
        if (val) params.set(key, val)
      }
      res.json(await fetchErpWorkOrders(params.toString()))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/work-orders', async (req, res) => {
    try {
      const auth = (req as AuthenticatedRequest).auth
      const body = (req.body || {}) as Record<string, unknown>
      const customerCode = await resolveCustomerCode(req, body.customerCode, body.customerId)
      if (!customerCode) return res.status(400).json({ error: '缺少客户编码，请先选择客户' })
      const operatorName = auth?.role === 'sys_admin'
        ? `OMS管理员(${auth.userId})`
        : customerCode
      res.json(await createErpWorkOrder({
        ...body,
        customerCode,
        createdByOmsUser: operatorName,
      }))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/work-orders/:workOrderNo', async (req, res) => {
    try {
      const auth = (req as AuthenticatedRequest).auth
      const workOrderNo = String(req.params.workOrderNo || '').trim()
      if (!workOrderNo) return res.status(400).json({ error: '缺少工单号' })
      const customerCode = auth?.role === 'sys_admin'
        ? String(req.query.customerCode || '').trim() || undefined
        : auth?.customerCode || ''
      if (auth?.role !== 'sys_admin' && !customerCode) {
        return res.status(403).json({ error: '当前账号未绑定客户编码' })
      }
      res.json(await fetchErpWorkOrderDetail(workOrderNo, customerCode))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/work-orders/:workOrderNo/cancel', async (req, res) => {
    try {
      const auth = (req as AuthenticatedRequest).auth
      const workOrderNo = String(req.params.workOrderNo || '').trim()
      if (!workOrderNo) return res.status(400).json({ error: '缺少工单号' })
      const body = (req.body || {}) as { customerCode?: string; remark?: string }
      const customerCode = auth?.role === 'sys_admin'
        ? String(body.customerCode || '').trim() || undefined
        : auth?.customerCode || ''
      if (auth?.role !== 'sys_admin' && !customerCode) {
        return res.status(403).json({ error: '当前账号未绑定客户编码' })
      }
      const operatorName = auth?.role === 'sys_admin' ? `OMS管理员(${auth.userId})` : customerCode
      res.json(await cancelErpWorkOrder(workOrderNo, {
        customerCode,
        operatorName,
        remark: body.remark,
      }))
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.post('/api/work-orders/:workOrderNo/attachments', async (req, res) => {
    try {
      const auth = (req as AuthenticatedRequest).auth
      const workOrderNo = String(req.params.workOrderNo || '').trim()
      if (!workOrderNo) return res.status(400).json({ error: '缺少工单号' })
      const contentType = String(req.header('content-type') || '')
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        return res.status(400).json({ error: '请使用表单文件方式上传附件' })
      }
      const customerCode = auth?.role === 'sys_admin'
        ? String(req.query.customerCode || '').trim() || undefined
        : auth?.customerCode || ''
      if (auth?.role !== 'sys_admin' && !customerCode) {
        return res.status(403).json({ error: '当前账号未绑定客户编码' })
      }
      const scene = String(req.query.scene || 'customer_attachment').trim()
      const operatorName = auth?.role === 'sys_admin' ? `OMS管理员(${auth.userId})` : customerCode
      const uploaded = await uploadErpWorkOrderAttachmentStream(
        workOrderNo,
        { customerCode, scene, operatorName },
        contentType,
        Readable.toWeb(req),
      )
      res.json(uploaded)
    } catch (e) {
      sendErpError(res, e)
    }
  })

  app.get('/api/work-orders/:workOrderNo/attachments/:attachmentId', async (req, res) => {
    try {
      const auth = (req as AuthenticatedRequest).auth
      const workOrderNo = String(req.params.workOrderNo || '').trim()
      const attachmentId = Number(req.params.attachmentId)
      if (!workOrderNo || !Number.isFinite(attachmentId)) {
        return res.status(400).json({ error: '无效的附件参数' })
      }
      const customerCode = auth?.role === 'sys_admin'
        ? String(req.query.customerCode || '').trim() || undefined
        : auth?.customerCode || ''
      if (auth?.role !== 'sys_admin' && !customerCode) {
        return res.status(403).json({ error: '当前账号未绑定客户编码' })
      }
      const download = req.query.download === '1' || req.query.download === 'true'
      const upstream = await fetchErpWorkOrderAttachmentResponse(workOrderNo, attachmentId, {
        customerCode,
        download,
        range: req.header('range') || undefined,
      })
      res.status(upstream.status)
      for (const header of ['content-type', 'content-length', 'content-disposition', 'accept-ranges', 'content-range']) {
        const value = upstream.headers.get(header)
        if (value) res.setHeader(header, value)
      }
      if (!upstream.body) {
        res.end()
        return
      }
      Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream).pipe(res)
    } catch (e) {
      sendErpError(res, e)
    }
  })
}
