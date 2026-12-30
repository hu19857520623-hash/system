import type express from 'express'
import { createHash } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'
import { applyErpBillingChanged, type ErpBillingChangedPayload } from '../billing-sync.util.js'
import { applyCatalogReclaimSnapshot } from '../catalog-reclaim-snapshot.util.js'
import { applyCatalogReturnSnapshot } from '../catalog-return-snapshot.util.js'
import {
  ErpApiError,
  fetchErpInboundByNo,
  fetchErpInventoryView,
  fetchErpSkuInventoryByCode,
  type ErpOutboundOrder,
  type ErpReturnOrder,
} from '../erpClient.js'
import { InboundIdentityError } from '../inbound-order-persistence.util.js'
import { receiveInboundStatus } from '../inbound-webhook.util.js'
import {
  refundOutboundPreDeduct,
  settleOutboundFees,
  type OutboundFeesPayload,
} from '../outbound-settlement.util.js'
import { applyOwnedInventoryNotification } from '../owned-inventory-notification.util.js'
import {
  claimWebhookEvent,
  finalizeWebhookEvent,
  resolveMonotonicLogisticsStatus,
  resolveMonotonicOutboundStatus,
  resolveMonotonicReturnStatus,
} from '../webhook-guard.util.js'
import { mapAnnouncementType, sendErpError, validWebhookSignature, WEBHOOK_SECRET } from './shared.js'

export function registerWebhookRoutes(app: express.Express, prisma: PrismaClient) {
  app.post('/api/erp/webhooks/events', async (req, res) => {
    let claimedEventId: string | null = null
    try {
      const body = req.body as {
        eventId?: string
        type?: string
        customerCode?: string
        data?: Record<string, unknown>
      }
      const rawBody =
        (req as express.Request & { rawBody?: Buffer }).rawBody ??
        Buffer.from(JSON.stringify(req.body))
      const signature = String(req.header('x-oms-signature') || '')
      if (!validWebhookSignature(rawBody, signature)) {
        return res.status(WEBHOOK_SECRET ? 401 : 503).json({
          error: WEBHOOK_SECRET ? 'Webhook 签名无效' : '生产环境未配置 OMS_WEBHOOK_SECRET',
        })
      }
      const eventId = String(body.eventId || req.header('x-oms-event-id') || '').trim()
      if (!eventId) return res.status(400).json({ error: '缺少同步事件编号' })
      const type = String(body.type || '')
      const customerCode = String(body.customerCode || '').trim()
      const data = body.data || {}
      if (!type) {
        return res.status(400).json({ error: '缺少同步事件类型' })
      }
      // 公告可广播 customerCode='*'；其余事件必须带客户编码
      if (!customerCode && type !== 'announcement.publish') {
        return res.status(400).json({ error: '缺少客户代码' })
      }

      const payloadHash = createHash('sha256').update(rawBody).digest('hex')
      const claim = await claimWebhookEvent(prisma, {
        eventId,
        eventType: type,
        customerCode: customerCode || null,
        payloadHash,
      })
      if (claim.status === 'hash_mismatch') {
        return res.status(409).json({ error: 'eventId 对应的 payload 不一致' })
      }
      if (claim.status === 'duplicate') {
        return res.json({ ok: true, type, customerCode, eventId, alreadyProcessed: true })
      }
      if (claim.status === 'in_progress') {
        return res.status(409).json({ error: '同一同步事件正在处理中，请稍后重试' })
      }
      claimedEventId = eventId
      const replyOk = async (payload: Record<string, unknown>) => {
        if (claimedEventId) {
          const idToFinalize = claimedEventId
          claimedEventId = null
          await finalizeWebhookEvent(prisma, idToFinalize, 'processed')
        }
        return res.json(payload)
      }
      const replyErr = async (status: number, error: string) => {
        if (claimedEventId) {
          const idToFinalize = claimedEventId
          claimedEventId = null
          await finalizeWebhookEvent(prisma, idToFinalize, 'failed').catch(() => undefined)
        }
        return res.status(status).json({ error })
      }

      const account =
        customerCode && customerCode !== '*'
          ? await prisma.customerAccount.findFirst({ where: { code: customerCode } })
          : null
      const customerId = account?.id

      if (type === 'announcement.publish') {
        const ann = data as {
          id?: number
          title?: string
          content?: string
          date?: string
          type?: string
          category?: string
        }
        const id = `erp-ann-${ann.id ?? Date.now()}`
        const title = String(ann.title || '系统公告')
        const date = String(ann.date || new Date().toISOString().slice(0, 10))
        const annType = mapAnnouncementType(ann.type || ann.category)
        const existing = await prisma.announcement.findUnique({ where: { id } })
        if (existing) {
          await prisma.announcement.update({ where: { id }, data: { title, date, type: annType } })
        } else {
          await prisma.announcement.create({ data: { id, title, date, type: annType } })
        }
        const msgId = `erp-msg-ann-${ann.id ?? Date.now()}`
        const msgExisting = await prisma.systemMessage.findUnique({ where: { id: msgId } })
        if (!msgExisting) {
          await prisma.systemMessage.create({
            data: {
              id: msgId,
              customerId: account?.id ?? null,
              title: `公告：${title}`,
              content: String(ann.content || title).slice(0, 2000),
              type: 'system',
              read: false,
              createdAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
            },
          })
        }
        return replyOk({ ok: true, type, customerCode: customerCode || '*' })
      }

      if (type === 'billing.changed' || type === 'balance.changed') {
        if (!account) {
          return replyErr(400, `OMS 无客户账户 ${customerCode}`)
        }
        const billingPayload = { ...(data as Record<string, unknown>) }
        if (type === 'balance.changed' && data.rechargeNo) {
          billingPayload.recharges = [
            {
              rechargeNo: String(data.rechargeNo),
              amount: Number(data.amount || 0),
              paymentMethod: String(data.paymentMethod || 'bank'),
              remark: data.remark ? String(data.remark) : null,
              createdAt: String(data.createdAt || new Date().toISOString()).slice(0, 10),
            },
          ]
        }
        const applied = await applyErpBillingChanged(
          prisma,
          customerCode,
          account,
          billingPayload as ErpBillingChangedPayload,
        )
        if (!applied.ok) return replyErr(400, applied.error)
        if (type === 'billing.changed') {
          const billingNo = String(data.billingNo || '')
          if (billingNo) {
            const msgId = `erp-msg-bill-${billingNo}`
            const existingMsg = await prisma.systemMessage.findUnique({ where: { id: msgId } })
            if (!existingMsg) {
              await prisma.systemMessage.create({
                data: {
                  id: msgId,
                  customerId: account.id,
                  title: `账单 ${billingNo} ${data.status === 'paid' ? '已结清' : '已入账'}`,
                  content: `金额 ¥${Number(data.totalAmount || 0).toFixed(2)}，状态：${data.status === 'paid' ? '已结清' : '已入账待核对'}`,
                  type: 'billing',
                  read: false,
                  createdAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
                },
              })
            }
          }
        }
        return replyOk({ ok: true, type, customerCode })
      }

      if (type === 'work_order.status') {
        const workOrderNo = String(data.workOrderNo || '').trim()
        if (!workOrderNo) return replyErr(400, '缺少工单号')
        const status = String(data.status || '').trim()
        const serviceLabel = String(data.serviceLabel || data.serviceType || '增值服务')
        if (account) {
          const msgId = `erp-msg-wo-${workOrderNo}-${status || 'update'}`.slice(0, 80)
          const existingMsg = await prisma.systemMessage.findUnique({ where: { id: msgId } })
          if (!existingMsg) {
            const isCompleted = status === 'completed'
            const isRejected = status === 'rejected'
            const title = isCompleted
              ? `工单 ${workOrderNo} 已完成`
              : isRejected
                ? `工单 ${workOrderNo} 已驳回`
                : `工单 ${workOrderNo} 状态已更新`
            const content = isCompleted
              ? `增值服务「${serviceLabel}」已完成处理，实收费用 ¥${Number(data.finalAmount || 0).toFixed(2)}${data.chargeNo ? `（费用单号 ${String(data.chargeNo)}）` : ''}，请前往工单详情核对回传结果与费用明细。`
              : isRejected
                ? `增值服务「${serviceLabel}」已被仓库驳回，原因：${String(data.rejectReason || '请查看工单详情')}`
                : `增值服务「${serviceLabel}」状态已更新为 ${status}。`
            await prisma.systemMessage.create({
              data: {
                id: msgId,
                customerId: account.id,
                title,
                content: content.slice(0, 2000),
                type: 'system',
                read: false,
                createdAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
              },
            })
          }
        }
        return replyOk({ ok: true, type, customerCode })
      }

      if (type === 'outbound.fees') {
        const payload = data as unknown as OutboundFeesPayload
        if (!payload.outboundNo) return replyErr(400, '缺少出库单号')
        const result = await settleOutboundFees(prisma, customerCode, account?.id ?? null, payload)
        if ('error' in result) return replyErr(400, result.error)
        return replyOk({ ok: true, type, customerCode, settlementDelta: result.settlementDelta })
      }

      if (type === 'outbound.refund') {
        const outboundNo = String(data.outboundNo || '')
        if (!outboundNo) return replyErr(400, '缺少出库单号')
        const result = await refundOutboundPreDeduct(prisma, customerCode, account?.id ?? null, {
          outboundNo,
          preDeductTotal: Number(data.preDeductTotal) || 0,
          balance: data.balance == null ? null : Number(data.balance),
          reason: String(data.reason || ''),
        })
        if ('error' in result) return replyErr(400, result.error)
        return replyOk({ ok: true, type, customerCode })
      }

      if (type === 'inbound.status') {
        const no = String(data.inboundNo || '').trim()
        const result = await receiveInboundStatus(prisma, customerCode, no, data.deleted === true, () => fetchErpInboundByNo(no))
        return replyOk({ ok: true, type, ...result })
      } else if (type === 'outbound.status') {
        const outbound = data as unknown as ErpOutboundOrder
        if (!outbound.outboundNo) return replyErr(400, '缺少出库单号')
        const existing = await prisma.outboundOrder.findFirst({ where: { outboundNo: outbound.outboundNo } })
        const status = resolveMonotonicOutboundStatus(existing?.status, outbound.omsStatus || 'locked')
        const totalQty = outbound.items?.reduce((s, i) => s + i.qty, 0) || 0
        const lineItems = JSON.stringify(
          (outbound.items || []).map(i => ({
            sku: i.sku,
            name: i.productName || i.sku,
            qty: i.qty,
          })),
        )
        const payload = {
          status,
          trackingNo: outbound.trackingNo ?? existing?.trackingNo,
          totalQty: totalQty || existing?.totalQty,
          items: outbound.items?.length || existing?.items,
          lineItems,
          destination: outbound.destination || existing?.destination,
          shippingMethod: outbound.shippingMethod || existing?.shippingMethod,
          source: outbound.source || existing?.source,
          stockSource: outbound.stockSource || existing?.stockSource,
          refNo: outbound.fbaNo || existing?.refNo,
          orderNo: outbound.orderNo || existing?.orderNo,
          sellerStoreName: outbound.sellerStoreName || existing?.sellerStoreName,
          takealotSellerId: outbound.takealotSellerId || existing?.takealotSellerId,
          takealotBookingRef: outbound.takealotBookingRef || existing?.takealotBookingRef,
          shipmentDueDate: outbound.shipmentDueDate || existing?.shipmentDueDate,
          scheduledDeliveryDate: outbound.appointmentDate || existing?.scheduledDeliveryDate,
          recipient: outbound.recipient ? JSON.stringify(outbound.recipient) : existing?.recipient,
          remark: outbound.remark ?? existing?.remark,
          exceptionCode: outbound.exceptionCode !== undefined ? outbound.exceptionCode : existing?.exceptionCode,
          exceptionReason: outbound.exceptionReason !== undefined ? outbound.exceptionReason : existing?.exceptionReason,
          destRegion: outbound.preDeduct?.destRegion ?? outbound.destRegion ?? existing?.destRegion,
          priceTemplateId: outbound.preDeduct?.priceTemplateId ?? existing?.priceTemplateId,
          priceTemplateName: outbound.preDeduct?.priceTemplateName ?? existing?.priceTemplateName,
          preDeductTotal: outbound.preDeduct?.preDeductTotal ?? existing?.preDeductTotal,
          preDeductVolumeM3: outbound.preDeduct?.totalVolumeM3 ?? existing?.preDeductVolumeM3,
          preDeductWeightKg: outbound.preDeduct?.totalWeightKg ?? existing?.preDeductWeightKg,
          preDeductSnapshot: outbound.preDeduct ? JSON.stringify(outbound.preDeduct) : existing?.preDeductSnapshot,
          measureSnapshot: outbound.measure ? JSON.stringify(outbound.measure) : existing?.measureSnapshot,
          actualFeesSnapshot: outbound.actualFees ? JSON.stringify(outbound.actualFees) : existing?.actualFeesSnapshot,
          actualFeesTotal: outbound.actualFees?.actualTotal ?? existing?.actualFeesTotal ?? undefined,
          measuredVolumeM3: outbound.measure?.totalVolumeM3 ?? existing?.measuredVolumeM3 ?? undefined,
          measuredWeightKg: outbound.measure?.totalWeightKg ?? existing?.measuredWeightKg ?? undefined,
        }
        if (existing) {
          await prisma.outboundOrder.update({
            where: { id: existing.id },
            data: payload,
          })
        } else {
          await prisma.outboundOrder.create({
            data: {
              id: `erp-ob-${outbound.id}`,
              customerId: customerId ?? null,
              outboundNo: outbound.outboundNo,
              source: outbound.source || 'catalog_dist',
              stockSource: outbound.stockSource || 'catalog',
              type: outbound.platform === 'Takealot' ? 'takealot'
                : outbound.platform === 'TFS' ? 'tfs'
                  : outbound.platform === 'Transfer' ? 'transfer'
                    : 'dropship',
              warehouse: 'jhb1',
              items: outbound.items?.length || 1,
              totalQty,
              status,
              destination: outbound.destination || '—',
              createdAt: new Date().toISOString().slice(0, 10),
              trackingNo: outbound.trackingNo,
              shippingMethod: outbound.shippingMethod,
              refNo: outbound.fbaNo,
              orderNo: outbound.orderNo,
              sellerStoreName: outbound.sellerStoreName,
              takealotSellerId: outbound.takealotSellerId,
              takealotBookingRef: outbound.takealotBookingRef,
              shipmentDueDate: outbound.shipmentDueDate,
              scheduledDeliveryDate: outbound.appointmentDate,
              recipient: outbound.recipient ? JSON.stringify(outbound.recipient) : null,
              remark: outbound.remark,
              exceptionCode: outbound.exceptionCode ?? null,
              exceptionReason: outbound.exceptionReason ?? null,
              destRegion: outbound.preDeduct?.destRegion ?? outbound.destRegion ?? null,
              priceTemplateId: outbound.preDeduct?.priceTemplateId ?? null,
              priceTemplateName: outbound.preDeduct?.priceTemplateName ?? null,
              preDeductTotal: outbound.preDeduct?.preDeductTotal ?? null,
              preDeductVolumeM3: outbound.preDeduct?.totalVolumeM3 ?? null,
              preDeductWeightKg: outbound.preDeduct?.totalWeightKg ?? null,
              preDeductSnapshot: outbound.preDeduct ? JSON.stringify(outbound.preDeduct) : null,
              measureSnapshot: outbound.measure ? JSON.stringify(outbound.measure) : null,
              actualFeesSnapshot: outbound.actualFees ? JSON.stringify(outbound.actualFees) : null,
              lineItems,
            },
          })
        }
      } else if (type === 'inventory.changed') {
        const payload = data as {
          action?: string
          sku?: string
          quantity?: number
          remainingQty?: number
          reason?: string
          stockSource?: string
          warehouseCode?: string
          items?: Array<{
            sku: string
            qty?: number
            availableQty?: number
            lockedQty?: number
            pendingShelvingQty?: number
            holdingQty?: number
          }>
        }
        if (payload.action === 'catalog_reclaim' && customerId && payload.sku) {
          await applyCatalogReclaimSnapshot(prisma, customerId, String(payload.sku).trim(), () => fetchErpSkuInventoryByCode(customerCode))
        }

        if (
          customerId &&
          payload.stockSource === 'catalog' &&
          (payload.reason === 'outbound_shipped' || payload.reason === 'outbound_cancelled')
        ) {
          for (const line of payload.items || []) {
            const qty = Math.max(0, Math.floor(Number(line.qty) || 0))
            if (!qty) continue
            const inv = await prisma.inventoryItem.findFirst({
              where: { customerId, sku: String(line.sku), stockSource: 'catalog' },
            })
            if (!inv) continue
            await prisma.inventoryItem.update({
              where: { id: inv.id },
              data: payload.reason === 'outbound_cancelled'
                ? {
                    locked: inv.locked + qty,
                    pendingOutbound: Math.max(0, inv.pendingOutbound - qty),
                  }
                : {
                    pendingOutbound: Math.max(0, inv.pendingOutbound - qty),
                    shipped: inv.shipped + qty,
                  },
            })
          }
        }
        if (customerId && payload.stockSource === 'catalog' && payload.reason === 'return_restock') {
          for (const line of payload.items || []) await applyCatalogReturnSnapshot(prisma, customerId, line, () => fetchErpSkuInventoryByCode(customerCode))
        }
        if (customerId && payload.stockSource === 'owned') {
          await applyOwnedInventoryNotification(prisma, customerId, customerCode, String(payload.warehouseCode || ''), fetchErpInventoryView)
        }
        if (customerId) {
          await prisma.systemMessage.create({
            data: {
              id: `erp-inv-${Date.now()}`,
              customerId,
              title: '库存已更新',
              content: `ERP 库存变更：${String((data as { reason?: string }).reason || 'sync')}`,
              type: 'inventory',
              read: false,
              createdAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
            },
          }).catch(() => undefined)
        }
      } else if (type === 'return.status') {
        const ret = data as unknown as ErpReturnOrder
        if (!ret.returnNo) return replyErr(400, '缺少退件单号')
        if (!customerId) return replyErr(400, '退件所属客户未绑定 OMS 账号')
        const existing = await prisma.returnOrder.findFirst({ where: { returnNo: ret.returnNo } })
        if (existing?.customerId && existing.customerId !== customerId) {
          return replyErr(409, '退件单号已由其他客户使用，请核对归属后重试同步')
        }
        const lineItems = JSON.stringify(
          (ret.items || []).map(i => ({
            sku: i.sku,
            name: i.productName || i.sku,
            qty: i.quantity,
          })),
        )
        const nextReturnStatus = resolveMonotonicReturnStatus(existing?.status, ret.status)
        const payload = {
          orderNo: ret.orderNo,
          referenceNo: ret.referenceNo || null,
          trackingNo: ret.trackingNo || null,
          sellerStoreName: ret.sellerStoreName || null,
          sellerTaxNo: ret.sellerTaxNo || null,
          returnWarehouse: ret.returnWarehouse || null,
          expectedArrivalAt: ret.expectedArrivalAt
            ? String(ret.expectedArrivalAt).slice(0, 19).replace('T', ' ')
            : null,
          returnReason: ret.returnReason,
          returnDescription: ret.returnDescription || null,
          requestedProcess: ret.requestedProcess,
          status: nextReturnStatus,
          processResult: ret.processResult || null,
          processRemark: ret.processRemark || null,
          receivedAt: ret.receivedAt?.slice(0, 19).replace('T', ' ') ?? null,
          processedAt: ret.processedAt?.slice(0, 19).replace('T', ' ') ?? null,
          estimatedFeeTotal: ret.estimatedFeeTotal != null ? String(ret.estimatedFeeTotal) : null,
          totalVolumeCbm: ret.totalVolumeCbm != null ? String(ret.totalVolumeCbm) : null,
          inspectionResult: ret.inspectionResult || null,
          inspectionRemark: ret.inspectionRemark || null,
          customerDecision: ret.customerDecision || null,
          customerDecidedAt: ret.customerDecidedAt?.slice(0, 19).replace('T', ' ') ?? null,
          customerProcessChoice: ret.customerProcessChoice || null,
          lineItems,
          remark: existing?.remark ?? null,
        }
        if (existing) {
          const updated = await prisma.returnOrder.updateMany({
            where: { id: existing.id, OR: [{ customerId }, { customerId: null }] },
            data: {
              ...payload,
              customerId,
            },
          })
          if (!updated.count) return replyErr(409, '退件归属已变化，请核对后重试同步')
        } else {
          await prisma.returnOrder.create({
            data: {
              id: `erp-rt-${ret.id}`,
              returnNo: ret.returnNo,
              createdAt: ret.createdAt?.slice(0, 10) || new Date().toISOString().slice(0, 10),
              ...payload,
              ...(customerId ? { customer: { connect: { id: customerId } } } : {}),
            },
          })
        }
      } else if (type === 'logistics.update') {
        const lg = data as {
          id?: string
          refNo?: string
          outboundNo?: string
          carrier?: string
          trackingNo?: string
          status?: string
          destination?: string
          updatedAt?: string
          podStatus?: string
          podCode?: string | null
          podFileName?: string | null
          podUploadedAt?: string | null
          exceptionReason?: string
        }
        const outboundNo = String(lg.outboundNo || '')
        if (!outboundNo) return replyErr(400, '缺少出库单号')
        const id = String(lg.id || `lg-erp-${outboundNo}`)
        const existing = await prisma.logisticsRecord.findFirst({
          where: { OR: [{ id }, { outboundNo }] },
        })
        const row = {
          refNo: String(lg.refNo || outboundNo),
          outboundNo,
          carrier: String(lg.carrier || '—'),
          trackingNo: String(lg.trackingNo || '—'),
          status: resolveMonotonicLogisticsStatus(existing?.status, String(lg.status || 'in_transit')),
          destination: String(lg.destination || '—'),
          updatedAt: String(lg.updatedAt || new Date().toISOString().slice(0, 19).replace('T', ' ')),
          podStatus: String(lg.podStatus || existing?.podStatus || 'pending'),
          podCode: lg.podCode !== undefined
            ? (lg.podCode ? String(lg.podCode) : null)
            : (existing?.podCode ?? null),
          exceptionReason: lg.exceptionReason ?? existing?.exceptionReason ?? null,
        }
        if (existing) {
          await prisma.logisticsRecord.update({
            where: { id: existing.id },
            data: {
              ...row,
              podFileName: lg.podFileName !== undefined
                ? (lg.podFileName ? String(lg.podFileName) : null)
                : existing.podFileName,
              podUploadedAt: lg.podUploadedAt !== undefined
                ? (lg.podUploadedAt ? String(lg.podUploadedAt) : null)
                : existing.podUploadedAt,
              podFileUrl: existing.podFileUrl,
            },
          })
        } else {
          await prisma.logisticsRecord.create({ data: { id, ...row } })
        }
      }

      return replyOk({ ok: true, type, customerCode })
    } catch (e) {
      if (claimedEventId) {
        await finalizeWebhookEvent(prisma, claimedEventId, 'failed').catch(() => undefined)
        claimedEventId = null
      }
      if (e instanceof InboundIdentityError) return res.status(e.status).json({ error: e.message })
      console.error('[webhook]', e)
      if (e instanceof ErpApiError) return sendErpError(res, e)
      res.status(500).json({ error: String(e) })
    }
  })
}
