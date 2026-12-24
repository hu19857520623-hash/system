import type { PrismaClient } from '@prisma/client'

const PROCESSING_LEASE_MS = 60_000

export type WebhookClaimOutcome =
  | { status: 'claimed' }
  | { status: 'duplicate' }
  | { status: 'in_progress' }
  | { status: 'hash_mismatch' }

/**
 * Atomically claim an incoming webhook eventId so concurrent ERP retries cannot execute twice.
 * Uses DB unique constraint on `eventId` + conditional status transition with a 60s stale-lease recovery.
 */
export async function claimWebhookEvent(
  prisma: Pick<PrismaClient, 'webhookEvent'>,
  params: {
    eventId: string
    eventType: string
    customerCode: string | null
    payloadHash: string
    now?: Date
  },
): Promise<WebhookClaimOutcome> {
  const now = params.now ?? new Date()
  try {
    await prisma.webhookEvent.create({
      data: {
        eventId: params.eventId,
        eventType: params.eventType,
        customerCode: params.customerCode,
        payloadHash: params.payloadHash,
        status: 'processing',
        processedAt: now,
      },
    })
    return { status: 'claimed' }
  } catch (err) {
    const code = (err as { code?: string })?.code
    if (code !== 'P2002') throw err
  }

  const existing = await prisma.webhookEvent.findUnique({ where: { eventId: params.eventId } })
  if (!existing) return { status: 'in_progress' }
  if (existing.payloadHash !== params.payloadHash) return { status: 'hash_mismatch' }
  if (existing.status === 'processed') return { status: 'duplicate' }

  if (existing.status === 'processing') {
    const leaseStart = existing.processedAt?.getTime() ?? existing.receivedAt?.getTime() ?? 0
    if (now.getTime() - leaseStart < PROCESSING_LEASE_MS) {
      return { status: 'in_progress' }
    }
  }

  const reclaimed = await prisma.webhookEvent.updateMany({
    where: {
      eventId: params.eventId,
      status: existing.status,
      ...(existing.processedAt ? { processedAt: existing.processedAt } : {}),
    },
    data: {
      status: 'processing',
      processedAt: now,
    },
  })
  return reclaimed.count === 1 ? { status: 'claimed' } : { status: 'in_progress' }
}

export async function finalizeWebhookEvent(
  prisma: Pick<PrismaClient, 'webhookEvent'>,
  eventId: string,
  status: 'processed' | 'failed',
) {
  await prisma.webhookEvent.updateMany({
    where: { eventId },
    data: { status, processedAt: new Date() },
  })
}

const OUTBOUND_RANK: Record<string, number> = {
  draft: 10,
  pending: 15,
  locked: 20,
  pending_pick: 25,
  picking: 30,
  picked: 40,
  pending_relabel: 45,
  reviewing: 50,
  packed: 60,
  shipped: 70,
  partial_delivered: 80,
  delivered: 90,
  cancelled: 95,
}

/**
 * Prevent delayed/out-of-order webhook retries from regressing outbound orders
 * to an earlier lifecycle stage (e.g., shipped -> picking, delivered -> shipped).
 */
export function resolveMonotonicOutboundStatus(currentStatus: string | null | undefined, incomingStatus: string): string {
  if (!currentStatus) return incomingStatus
  if (currentStatus === incomingStatus) return incomingStatus
  // Terminal states cannot regress to earlier workflow states
  if (currentStatus === 'delivered' || currentStatus === 'cancelled') return currentStatus
  // Exception can be raised or cleared (e.g. reissued back to active flow), so always allow transitions involving exception
  if (currentStatus === 'exception' || incomingStatus === 'exception') return incomingStatus
  const curRank = OUTBOUND_RANK[currentStatus]
  const nextRank = OUTBOUND_RANK[incomingStatus]
  if (curRank != null && nextRank != null && nextRank < curRank) {
    return currentStatus
  }
  return incomingStatus
}

const RETURN_RANK: Record<string, number> = {
  draft: 10,
  submission_pending: 15,
  pending: 20,
  in_transit: 25,
  received: 30,
  inspecting: 40,
  inspected: 50,
  awaiting_decision: 55,
  processing: 60,
  completed: 90,
  discarded: 90,
  cancelled: 95,
}

export function resolveMonotonicReturnStatus(currentStatus: string | null | undefined, incomingStatus: string): string {
  if (!currentStatus) return incomingStatus
  if (currentStatus === incomingStatus) return incomingStatus
  if (['completed', 'discarded', 'cancelled'].includes(currentStatus)) return currentStatus
  const curRank = RETURN_RANK[currentStatus]
  const nextRank = RETURN_RANK[incomingStatus]
  if (curRank != null && nextRank != null && nextRank < curRank) {
    return currentStatus
  }
  return incomingStatus
}

const LOGISTICS_RANK: Record<string, number> = {
  pending: 10,
  dispatched: 20,
  in_transit: 30,
  out_for_delivery: 40,
  partial_delivered: 70,
  delivered: 90,
}

export function resolveMonotonicLogisticsStatus(currentStatus: string | null | undefined, incomingStatus: string): string {
  if (!currentStatus) return incomingStatus
  if (currentStatus === incomingStatus) return incomingStatus
  if (currentStatus === 'delivered') return currentStatus
  if (currentStatus === 'exception' || incomingStatus === 'exception' || incomingStatus === 'delivery_failed') {
    return incomingStatus
  }
  const curRank = LOGISTICS_RANK[currentStatus]
  const nextRank = LOGISTICS_RANK[incomingStatus]
  if (curRank != null && nextRank != null && nextRank < curRank) {
    return currentStatus
  }
  return incomingStatus
}
