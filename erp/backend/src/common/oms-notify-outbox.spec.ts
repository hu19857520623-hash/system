import {
  notifyOms,
  registerOmsWebhookOutboxSink,
  type OmsWebhookEnvelope,
} from './oms-notify.util'
import { SyncLogService, WEBHOOK_OUTBOX_SYNC_TYPE } from '../modules/sync-log/sync-log.service'

describe('OMS Webhook Outbox persistence & replay', () => {
  const originalUrl = process.env.OMS_WEBHOOK_URL
  const originalSecret = process.env.OMS_WEBHOOK_SECRET
  const originalFetch = global.fetch

  beforeEach(() => {
    process.env.OMS_WEBHOOK_URL = 'http://oms-api:3001/api/erp/webhooks/events'
    process.env.OMS_WEBHOOK_SECRET = 'test-webhook-secret'
    registerOmsWebhookOutboxSink(null)
  })

  afterEach(() => {
    process.env.OMS_WEBHOOK_URL = originalUrl
    process.env.OMS_WEBHOOK_SECRET = originalSecret
    global.fetch = originalFetch
    registerOmsWebhookOutboxSink(null)
    jest.restoreAllMocks()
  })

  it('persists failed webhook delivery into outbox with original eventId', async () => {
    const captured: Array<{ envelope: OmsWebhookEnvelope; error: string }> = []
    registerOmsWebhookOutboxSink((envelope, error) => {
      captured.push({ envelope, error })
    })
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => 'service unavailable',
    }) as any

    const ok = await notifyOms('outbound.status', 'TKL001', { outboundNo: 'OB-900', omsStatus: 'shipped' })
    expect(ok).toBe(false)
    expect(captured).toHaveLength(1)
    expect(captured[0].envelope.type).toBe('outbound.status')
    expect(captured[0].envelope.customerCode).toBe('TKL001')
    expect(captured[0].envelope.eventId).toBeTruthy()
    expect(captured[0].error).toContain('503')
  })

  it('replays oms_webhook_outbox via SyncLogService.retry preserving original eventId', async () => {
    const envelope: OmsWebhookEnvelope = {
      eventId: 'evt-fixed-123',
      type: 'outbound.fees',
      customerCode: 'TKL001',
      data: { outboundNo: 'OB-901' },
      at: '2026-12-24T09:00:00.000Z',
    }
    let stored: any = {
      id: 77n,
      syncType: WEBHOOK_OUTBOX_SYNC_TYPE,
      targetSystem: 'OMS',
      referenceNo: 'outbound.fees:OB-901',
      status: 'failed',
      retryCount: 1,
      requestBody: envelope,
    }
    const tx: any = {
      $queryRaw: jest.fn(),
      syncLog: {
        findUnique: jest.fn(async () => stored),
        update: jest.fn(async ({ data }) => (stored = { ...stored, ...data })),
      },
    }
    const service = new SyncLogService(
      { $transaction: (cb: any) => cb(tx), syncLog: tx.syncLog } as any,
      {} as any,
    )
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '{"ok":true}' })
    global.fetch = fetchMock as any

    const result = await service.retry(77)
    expect(result.status).toBe('success')
    expect(result.retryCount).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers['X-OMS-Event-Id']).toBe('evt-fixed-123')
    expect(init.headers['X-OMS-Replay']).toBe('1')
  })
})
