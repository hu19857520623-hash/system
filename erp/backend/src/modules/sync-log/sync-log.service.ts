import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from '../../common/prisma/prisma.service'
import { PaginationDto, getPagination } from '../../common/dto/pagination.dto'
import { AnnouncementService } from '../announcement/announcement.service'
import { ReturnsSyncService } from '../returns/returns-sync.service'
import {
  deliverOmsWebhookPayload,
  registerOmsWebhookOutboxSink,
  type OmsWebhookEnvelope,
} from '../../common/oms-notify.util'

export const WEBHOOK_OUTBOX_SYNC_TYPE = 'oms_webhook_outbox'
const OUTBOX_MAX_AUTO_RETRIES = 12
const OUTBOX_POLL_INTERVAL_MS = 30_000

function isValidWebhookEnvelope(raw: unknown): raw is OmsWebhookEnvelope {
  if (!raw || typeof raw !== 'object') return false
  const obj = raw as Record<string, unknown>
  return (
    typeof obj.eventId === 'string' && obj.eventId.trim().length > 0
    && typeof obj.type === 'string' && obj.type.trim().length > 0
    && typeof obj.customerCode === 'string'
    && obj.data != null && typeof obj.data === 'object'
  )
}

function outboxReferenceNo(envelope: OmsWebhookEnvelope): string {
  const data = envelope.data || {}
  const docNo = data.workOrderNo || data.outboundNo || data.inboundNo || data.returnNo || data.orderNo || data.rechargeNo
  if (typeof docNo === 'string' && docNo.trim()) {
    return `${envelope.type}:${docNo.trim()}`.slice(0, 50)
  }
  return `${envelope.type}:${envelope.eventId}`.slice(0, 50)
}

@Injectable()
export class SyncLogService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncLogService.name)
  private outboxTimer: NodeJS.Timeout | null = null
  private outboxRunning = false

  constructor(
    private prisma: PrismaService,
    private announcements: AnnouncementService,
    private returnsSync?: ReturnsSyncService,
  ) {}

  onModuleInit() {
    registerOmsWebhookOutboxSink((envelope, errorMessage) => this.enqueueOutbox(envelope, errorMessage))
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID)
    if (!isTestEnv) {
      this.outboxTimer = setInterval(() => {
        void this.drainOutboxBatch().catch((err) => {
          this.logger.warn(`outbox drain error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, OUTBOX_POLL_INTERVAL_MS)
      this.outboxTimer.unref?.()
    }
  }

  onModuleDestroy() {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer)
      this.outboxTimer = null
    }
    registerOmsWebhookOutboxSink(null)
  }

  async enqueueOutbox(envelope: OmsWebhookEnvelope, errorMessage: string) {
    if (!this.prisma?.syncLog?.create) return
    await this.prisma.syncLog.create({
      data: {
        syncType: WEBHOOK_OUTBOX_SYNC_TYPE,
        targetSystem: 'OMS',
        referenceNo: outboxReferenceNo(envelope),
        status: 'failed',
        requestBody: envelope as unknown as Prisma.InputJsonValue,
        errorMessage: String(errorMessage || 'OMS webhook delivery failed').slice(0, 2000),
        retryCount: 0,
      },
    })
  }

  async drainOutboxBatch(limit = 20): Promise<{ processed: number; succeeded: number; failed: number }> {
    if (this.outboxRunning) return { processed: 0, succeeded: 0, failed: 0 }
    this.outboxRunning = true
    let processed = 0
    let succeeded = 0
    let failed = 0
    try {
      const pending = await this.prisma.syncLog.findMany({
        where: {
          syncType: WEBHOOK_OUTBOX_SYNC_TYPE,
          targetSystem: 'OMS',
          status: 'failed',
          retryCount: { lt: OUTBOX_MAX_AUTO_RETRIES },
        },
        orderBy: { id: 'asc' },
        take: limit,
      })

      for (const row of pending) {
        processed += 1
        const res = await this.deliverOutboxRow(row.id)
        if (res.ok) succeeded += 1
        else failed += 1
      }
    } finally {
      this.outboxRunning = false
    }
    return { processed, succeeded, failed }
  }

  private async deliverOutboxRow(id: bigint) {
    const row = await this.prisma.syncLog.findUnique({ where: { id } })
    if (!row || row.status === 'success') return { ok: true, row }
    if (!isValidWebhookEnvelope(row.requestBody)) {
      const updated = await this.prisma.syncLog.update({
        where: { id: row.id },
        data: { status: 'dead_letter', errorMessage: 'Outbox payload 无效，无法重放' },
      })
      return { ok: false, row: updated }
    }

    const result = await deliverOmsWebhookPayload(row.requestBody, { maxAttempts: 2, isReplay: true })
    const nextRetryCount = (row.retryCount ?? 0) + 1
    const nextStatus = result.ok
      ? 'success'
      : nextRetryCount >= OUTBOX_MAX_AUTO_RETRIES
        ? 'dead_letter'
        : 'failed'
    const updated = await this.prisma.syncLog.update({
      where: { id: row.id },
      data: {
        status: nextStatus,
        retryCount: nextRetryCount,
        errorMessage: result.ok ? null : result.lastError.slice(0, 2000),
        responseBody: { ok: result.ok, status: result.status ?? null, replay: true },
      },
    })
    return { ok: result.ok, row: updated }
  }

  async list(q: PaginationDto & { status?: string; syncType?: string; includeLegacy?: string }) {
    const { page, pageSize } = getPagination(q)
    const where: any = {}
    if (q.status) where.status = q.status
    if (q.syncType) {
      where.syncType = q.syncType
    } else if (q.includeLegacy !== 'true') {
      where.NOT = {
        OR: [
          { syncType: 'inbound_push' },
          { AND: [{ targetSystem: 'WMS' }, { syncType: { contains: 'inbound' } }] },
        ],
      }
    }
    if (q.keyword) where.referenceNo = { contains: q.keyword }
    const [items, total] = await Promise.all([
      this.prisma.syncLog.findMany({ where, skip: (page - 1) * pageSize, take: pageSize, orderBy: { id: 'desc' } }),
      this.prisma.syncLog.count({ where }),
    ])
    return { items, total, page, pageSize }
  }

  /**
   * A success status requires an actual acknowledgement from the current source.
   * 三段式：短事务锁定并校验 → 事务外执行 OMS 推送（外部 HTTP 自带超时重试，
   * 不能占用数据库事务和行锁）→ 短事务落同步结果。失败仍留待重试，不改业务数据。
   */
  async retry(id: number) {
    const plan = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM sync_log WHERE id = ${BigInt(id)} FOR UPDATE`
      const row = await tx.syncLog.findUnique({ where: { id: BigInt(id) } })
      if (!row) throw new NotFoundException('同步日志不存在，请刷新列表核对')
      if (row.syncType === WEBHOOK_OUTBOX_SYNC_TYPE && row.targetSystem === 'OMS') {
        if (!isValidWebhookEnvelope(row.requestBody)) {
          throw new BadRequestException('事件负载缺失或损坏，无法重放')
        }
        return { kind: 'outbox' as const, row, envelope: row.requestBody }
      }
      if (row.syncType === 'return_status' && row.targetSystem === 'OMS' && this.returnsSync) return { kind: 'return' as const, row }
      if (row.syncType !== 'announcement_push' || row.targetSystem !== 'OMS') {
        throw new BadRequestException('此类记录不能从同步日志直接重试，请返回对应业务单据使用原操作核对或恢复同步')
      }
      const match = /^ANN-([1-9]\d*)$/.exec(row.referenceNo || '')
      if (!match || !Number.isSafeInteger(Number(match[1]))) throw new BadRequestException('原公告编号无效，请返回公告管理核对')
      const announcement = await this.announcements.readReplayable(Number(match[1]), tx)
      return { kind: 'announcement' as const, row, announcement }
    }, { isolationLevel: 'ReadCommitted', timeout: 40000 })

    if (plan.kind === 'outbox') {
      const result = await deliverOmsWebhookPayload(plan.envelope, { maxAttempts: 3, isReplay: true })
      const message = result.ok ? '事件已重新推送至 OMS 并确认接收' : `OMS 尚未确认接收（${result.lastError}），请稍后重试`
      return this.prisma.$transaction(async tx => {
        const fresh = await tx.syncLog.findUnique({ where: { id: BigInt(id) } })
        if (!fresh || fresh.status === 'success') return { ...fresh, message }
        const updated = await tx.syncLog.update({
          where: { id: fresh.id },
          data: {
            status: result.ok ? 'success' : 'failed',
            retryCount: (fresh.retryCount ?? 0) + 1,
            errorMessage: result.ok ? null : result.lastError.slice(0, 2000),
            responseBody: { ok: result.ok, status: result.status ?? null, replay: true },
          },
        })
        return { ...updated, message }
      }, { isolationLevel: 'ReadCommitted' })
    }

    if (plan.kind === 'return') {
      const updated = await this.returnsSync!.deliver(plan.row)
      return { ...updated, message: updated.status === 'success' ? '退件当前状态和库存已同步至 OMS' : '退件已保存，OMS 同步待重试；请勿重复收货、返库或收费' }
    }

    const sent = await this.announcements.sendReplay(plan.announcement)
    const message = sent ? '当前公告已重新同步至 OMS' : 'OMS 尚未确认同步，请稍后重试；公告内容未被重复修改'
    return this.prisma.$transaction(async tx => {
      const fresh = await tx.syncLog.findUnique({ where: { id: BigInt(id) } })
      if (!fresh || fresh.status === 'success') return { ...fresh, message }
      const updated = await tx.syncLog.update({
        where: { id: fresh.id },
        data: {
          status: sent ? 'success' : 'failed',
          retryCount: (fresh.retryCount ?? 0) + 1,
          errorMessage: sent ? null : message,
          responseBody: { ok: sent, message },
        },
      })
      return { ...updated, message }
    }, { isolationLevel: 'ReadCommitted' })
  }
}
