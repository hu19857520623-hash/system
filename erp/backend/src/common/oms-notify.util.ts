/**
 * 向 OMS 推送履约状态变更（失败不影响 ERP 主流程；失败后自动落入 SyncLog Outbox 队列等待退避补发）。
 * 配置：OMS_WEBHOOK_URL=http://127.0.0.1:3001/api/erp/webhooks/events
 */
import { createHmac, randomUUID } from 'crypto'

export type OmsNotifyEventType =
  | 'inbound.status'
  | 'outbound.status'
  | 'outbound.fees'
  | 'outbound.refund'
  | 'return.status'
  | 'logistics.update'
  | 'inventory.changed'
  | 'billing.changed'
  | 'balance.changed'
  | 'work_order.status'
  | 'announcement.publish'

export type OmsWebhookEnvelope = {
  eventId: string
  type: OmsNotifyEventType
  customerCode: string
  data: Record<string, unknown>
  at: string
}

export type OmsWebhookOutboxSink = (
  envelope: OmsWebhookEnvelope,
  errorMessage: string,
) => Promise<void> | void

let outboxSink: OmsWebhookOutboxSink | null = null

export function registerOmsWebhookOutboxSink(sink: OmsWebhookOutboxSink | null) {
  outboxSink = sink
}

export async function deliverOmsWebhookPayload(
  envelope: OmsWebhookEnvelope,
  options: { maxAttempts?: number; isReplay?: boolean } = {},
): Promise<{ ok: boolean; lastError: string; status?: number }> {
  const base = String(process.env.OMS_WEBHOOK_URL || '').trim()
  if (!base) return { ok: false, lastError: 'OMS_WEBHOOK_URL not configured' }

  const url = base.replace(/\/$/, '')
  const serialized = JSON.stringify(envelope)
  const secret = String(process.env.OMS_WEBHOOK_SECRET || '').trim()
  const signature = secret
    ? `sha256=${createHmac('sha256', secret).update(serialized).digest('hex')}`
    : ''

  const maxAttempts = Math.max(1, options.maxAttempts ?? 4)
  let lastError = ''
  let lastStatus: number | undefined

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-OMS-Event-Id': envelope.eventId,
          ...(options.isReplay ? { 'X-OMS-Replay': '1' } : {}),
          ...(signature ? { 'X-OMS-Signature': signature } : {}),
        },
        body: serialized,
        signal: AbortSignal.timeout(5000),
      })
      lastStatus = res.status
      if (res.ok) return { ok: true, lastError: '', status: res.status }
      const text = await res.text().catch(() => '')
      lastError = `${res.status} ${text}`
      if (res.status < 500 && res.status !== 429 && res.status !== 409) break
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
    if (attempt < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 250 * 2 ** (attempt - 1)))
    }
  }

  return { ok: false, lastError, status: lastStatus }
}

export async function notifyOms(
  type: OmsNotifyEventType,
  customerCode: string | null | undefined,
  data: Record<string, unknown>,
): Promise<boolean> {
  const base = String(process.env.OMS_WEBHOOK_URL || '').trim()
  if (!base) return false
  const code = String(customerCode || '').trim()
  // 公告可广播；其余事件必须带客户编码
  if (!code && type !== 'announcement.publish') return false

  const envelope: OmsWebhookEnvelope = {
    eventId: randomUUID(),
    type,
    customerCode: code || '*',
    data,
    at: new Date().toISOString(),
  }

  const delivered = await deliverOmsWebhookPayload(envelope, { maxAttempts: 4 })
  if (delivered.ok) return true

  console.warn(`[oms-notify] ${type} → ${code || '*'} failed after retries: ${delivered.lastError}`)
  if (outboxSink) {
    try {
      await outboxSink(envelope, delivered.lastError)
    } catch (sinkErr) {
      console.error('[oms-notify] failed to persist webhook outbox entry', sinkErr)
    }
  }
  return false
}
