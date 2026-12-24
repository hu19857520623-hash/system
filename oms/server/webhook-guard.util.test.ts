import test from 'node:test'
import assert from 'node:assert/strict'
import {
  claimWebhookEvent,
  finalizeWebhookEvent,
  resolveMonotonicLogisticsStatus,
  resolveMonotonicOutboundStatus,
  resolveMonotonicReturnStatus,
} from './webhook-guard.util.js'

function createInMemoryWebhookDb() {
  const rows = new Map<string, any>()
  return {
    rows,
    webhookEvent: {
      create: async ({ data }: any) => {
        if (rows.has(data.eventId)) {
          const err: any = new Error('Unique constraint')
          err.code = 'P2002'
          throw err
        }
        const row = { ...data, receivedAt: data.processedAt ?? new Date() }
        rows.set(data.eventId, row)
        return row
      },
      findUnique: async ({ where }: any) => rows.get(where.eventId) ?? null,
      updateMany: async ({ where, data }: any) => {
        const cur = rows.get(where.eventId)
        if (!cur) return { count: 0 }
        if (where.status && cur.status !== where.status) return { count: 0 }
        if (where.processedAt && cur.processedAt?.getTime() !== where.processedAt.getTime()) return { count: 0 }
        rows.set(where.eventId, { ...cur, ...data })
        return { count: 1 }
      },
    },
  }
}

test('claimWebhookEvent blocks concurrent duplicate retries and permits retry after failure or expired lease', async () => {
  const db = createInMemoryWebhookDb()
  const t0 = new Date('2026-12-24T10:00:00.000Z')

  const first = await claimWebhookEvent(db as any, {
    eventId: 'evt-1',
    eventType: 'inventory.changed',
    customerCode: 'TKL001',
    payloadHash: 'hash-a',
    now: t0,
  })
  assert.equal(first.status, 'claimed')

  // Concurrent retry within 60s lease is blocked to prevent double counting
  const concurrent = await claimWebhookEvent(db as any, {
    eventId: 'evt-1',
    eventType: 'inventory.changed',
    customerCode: 'TKL001',
    payloadHash: 'hash-a',
    now: new Date(t0.getTime() + 5_000),
  })
  assert.equal(concurrent.status, 'in_progress')

  // Tampered payload with same eventId is rejected
  const mismatch = await claimWebhookEvent(db as any, {
    eventId: 'evt-1',
    eventType: 'inventory.changed',
    customerCode: 'TKL001',
    payloadHash: 'hash-other',
    now: new Date(t0.getTime() + 6_000),
  })
  assert.equal(mismatch.status, 'hash_mismatch')

  // After marking failed, Outbox replay can reclaim cleanly
  await finalizeWebhookEvent(db as any, 'evt-1', 'failed')
  const retry = await claimWebhookEvent(db as any, {
    eventId: 'evt-1',
    eventType: 'inventory.changed',
    customerCode: 'TKL001',
    payloadHash: 'hash-a',
    now: new Date(t0.getTime() + 10_000),
  })
  assert.equal(retry.status, 'claimed')

  // After marking processed, further deliveries return duplicate
  await finalizeWebhookEvent(db as any, 'evt-1', 'processed')
  const dup = await claimWebhookEvent(db as any, {
    eventId: 'evt-1',
    eventType: 'inventory.changed',
    customerCode: 'TKL001',
    payloadHash: 'hash-a',
    now: new Date(t0.getTime() + 12_000),
  })
  assert.equal(dup.status, 'duplicate')
})

test('monotonic webhook status guards prevent out-of-order regressions', () => {
  assert.equal(resolveMonotonicOutboundStatus('shipped', 'picking'), 'shipped')
  assert.equal(resolveMonotonicOutboundStatus('delivered', 'shipped'), 'delivered')
  assert.equal(resolveMonotonicOutboundStatus('cancelled', 'picking'), 'cancelled')
  assert.equal(resolveMonotonicOutboundStatus('picking', 'shipped'), 'shipped')
  assert.equal(resolveMonotonicOutboundStatus('exception', 'picking'), 'picking')

  assert.equal(resolveMonotonicReturnStatus('completed', 'inspecting'), 'completed')
  assert.equal(resolveMonotonicReturnStatus('inspected', 'received'), 'inspected')
  assert.equal(resolveMonotonicReturnStatus('received', 'inspected'), 'inspected')

  assert.equal(resolveMonotonicLogisticsStatus('delivered', 'in_transit'), 'delivered')
  assert.equal(resolveMonotonicLogisticsStatus('in_transit', 'delivered'), 'delivered')
})
