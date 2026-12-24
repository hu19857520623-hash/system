import {
  BadRequestException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { createHash, randomUUID } from 'crypto'
import { FileStoreService } from '../../common/file-store.service'
import { PrismaService } from '../../common/prisma/prisma.service'
import {
  OutboundLabelValidationError,
  decodeAttachmentBase64,
  mergePdfBuffers,
  normalizeOmsOutboundAttachments,
  safePdfFilename,
  sortStoredLabels,
  type NormalizedOutboundAttachment,
  type OutboundAttachmentInput,
} from './outbound-label.util'
import { isPostShipStatus } from './outbound.policy'
import { fmtOutboundTime } from './outbound-shared.util'

export class OutboundAttachmentHelper {
  private readonly logger = new Logger(OutboundAttachmentHelper.name)

  constructor(
    private readonly prisma: PrismaService,
    private readonly files: FileStoreService,
    private readonly callbacks: {
      detail: (id: number) => Promise<any>
      pushOutboundStatusToOms: (outboundNo: string) => Promise<unknown>
    },
  ) {}

  writeAttachment(fileName: string, contentBase64: string) {
    const buf = decodeAttachmentBase64(contentBase64)
    const storageName = fileName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    const { relativePath } = this.files.write(
      'outbound-attachments',
      `${Date.now()}_${randomUUID()}_${storageName}`,
      buf,
    )
    return {
      attachmentName: fileName,
      attachmentPath: relativePath,
      contentHash: createHash('sha256').update(buf).digest('hex'),
    }
  }

  mapAttachments(rows: any[]) {
    return (rows || []).map((a) => ({
      id: Number(a.id),
      fileType: a.fileType,
      fileName: a.fileName,
      sku: a.sku || null,
      platformBarcode: a.platformBarcode || null,
      unitIndex: a.unitIndex ?? null,
      sourcePage: a.sourcePage ?? null,
      sourceRow: a.sourceRow ?? null,
      sourceColumn: a.sourceColumn ?? null,
      labelRole: a.labelRole || null,
      contentHash: a.contentHash || null,
      createdAt: fmtOutboundTime(a.createdAt),
      downloadable: Boolean(a.filePath && this.files.exists(a.filePath)),
    }))
  }

  normalizeAttachmentInputs(
    attachments: OutboundAttachmentInput[] | undefined,
  ): NormalizedOutboundAttachment[] {
    try {
      return normalizeOmsOutboundAttachments(attachments)
    } catch (error) {
      if (error instanceof OutboundLabelValidationError) {
        throw new BadRequestException(error.message)
      }
      throw error
    }
  }

  async persistAttachments(
    tx: any,
    outboundId: bigint,
    attachments: OutboundAttachmentInput[],
  ) {
    let first: { attachmentName: string; attachmentPath: string } | null = null
    for (const att of this.normalizeAttachmentInputs(attachments)) {
      const saved = this.writeAttachment(att.fileName, att.contentBase64)
      if (!first) first = saved
      await tx.outboundAttachment.create({
        data: {
          outboundId,
          fileType: att.fileType,
          fileName: saved.attachmentName,
          filePath: saved.attachmentPath,
          sku: att.sku,
          platformBarcode: att.platformBarcode,
          unitIndex: att.unitIndex,
          sourcePage: att.sourcePage,
          sourceRow: att.sourceRow,
          sourceColumn: att.sourceColumn,
          labelRole: att.labelRole,
          contentHash: att.contentHash || saved.contentHash,
        },
      })
    }
    return first
  }

  async uploadAttachment(
    id: number,
    data: OutboundAttachmentInput,
  ) {
    const attachment = this.normalizeAttachmentInputs([data])[0]
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order) throw new NotFoundException('出库单不存在')
    if (order.status === 'cancelled') throw new BadRequestException('已取消不可上传附件')
    const fileType = attachment.fileType
    if (fileType !== 'pod' && isPostShipStatus(order.status)) {
      throw new BadRequestException('当前状态不可上传该类型附件')
    }
    await this.prisma.$transaction(async (tx) => {
      const saved = await this.persistAttachments(tx, BigInt(id), [attachment])
      if (saved && !order.attachmentPath && fileType !== 'pod') {
        await tx.outboundOrder.update({
          where: { id: BigInt(id) },
          data: { attachmentName: saved.attachmentName, attachmentPath: saved.attachmentPath },
        })
      }
    })
    if (fileType === 'pod' && order.outboundNo) {
      await this.callbacks.pushOutboundStatusToOms(order.outboundNo)
    }
    return this.callbacks.detail(id)
  }

  async downloadPodAttachment(id: number) {
    const att = await this.prisma.outboundAttachment.findFirst({
      where: { outboundId: BigInt(id), fileType: 'pod' },
      orderBy: { id: 'desc' },
    })
    if (!att) throw new NotFoundException('该出库单暂无 POD 签收单')
    if (!att.filePath || !this.files.exists(att.filePath)) {
      throw new NotFoundException('POD 签收单文件不存在，可能未同步到本机或已被清理')
    }
    return { fileName: att.fileName, content: this.files.read(att.filePath) }
  }

  async downloadAttachment(id: number, attachmentId?: number) {
    if (attachmentId != null && Number.isFinite(attachmentId) && attachmentId > 0) {
      const att = await this.prisma.outboundAttachment.findFirst({
        where: { id: BigInt(attachmentId), outboundId: BigInt(id) },
      })
      if (!att) throw new NotFoundException('附件不存在')
      if (!att.filePath || !this.files.exists(att.filePath)) {
        throw new NotFoundException('附件文件不存在，可能未同步到本机或已被清理')
      }
      return { fileName: att.fileName, content: this.files.read(att.filePath) }
    }
    const order = await this.prisma.outboundOrder.findUnique({ where: { id: BigInt(id) } })
    if (!order?.attachmentPath) {
      const first = await this.prisma.outboundAttachment.findFirst({
        where: { outboundId: BigInt(id) },
        orderBy: { id: 'asc' },
      })
      if (!first) throw new NotFoundException('该出库单无附件')
      if (!first.filePath || !this.files.exists(first.filePath)) {
        throw new NotFoundException('附件文件不存在，可能未同步到本机或已被清理')
      }
      return { fileName: first.fileName, content: this.files.read(first.filePath) }
    }
    if (!this.files.exists(order.attachmentPath)) {
      throw new NotFoundException('附件文件不存在，可能未同步到本机或已被清理')
    }
    return {
      fileName: order.attachmentName || 'attachment',
      content: this.files.read(order.attachmentPath),
    }
  }

  private async getLabelOrder(id: number, sku?: string) {
    const order = await this.prisma.outboundOrder.findUnique({
      where: { id: BigInt(id) },
      include: { items: { orderBy: { id: 'asc' } } },
    })
    if (!order) throw new NotFoundException('出库单不存在')
    const normalizedSku = String(sku || '').trim()
    if (sku != null && !normalizedSku) throw new BadRequestException('缺少 SKU')
    if (normalizedSku && !order.items.some((item) => item.sku === normalizedSku)) {
      throw new BadRequestException(`SKU ${normalizedSku} 不属于出库单 ${order.outboundNo}`)
    }
    return { order, sku: normalizedSku }
  }

  private async mergeStoredLabels(attachments: { filePath: string }[]) {
    try {
      return await mergePdfBuffers(attachments.map((attachment) => this.files.read(attachment.filePath)))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('pdf-lib dependency')) {
        throw new ServiceUnavailableException('标签合并组件暂不可用，请联系管理员')
      }
      this.logger.warn(`出库标签合并失败: ${message}`)
      throw new BadRequestException('标签 PDF 合并失败，请重新生成标签后再试')
    }
  }

  async downloadUnitLabel(id: number, sku: string, unitIndex: number) {
    const context = await this.getLabelOrder(id, sku)
    if (!Number.isInteger(unitIndex) || unitIndex < 1) {
      throw new BadRequestException('单件标签序号必须是大于等于 1 的整数')
    }
    const attachment = await this.prisma.outboundAttachment.findFirst({
      where: {
        outboundId: context.order.id,
        fileType: 'skuLabel',
        sku: context.sku,
        unitIndex,
      },
      orderBy: { id: 'asc' },
    })
    if (!attachment || attachment.labelRole === 'sourceDocument') {
      throw new NotFoundException(
        `出库单 ${context.order.outboundNo} 的 SKU ${context.sku} 不存在第 ${unitIndex} 张标签`,
      )
    }
    return {
      fileName: safePdfFilename(context.order.outboundNo, context.sku, `unit-${unitIndex}`),
      content: this.files.read(attachment.filePath),
    }
  }

  async downloadSkuLabels(id: number, sku: string) {
    const context = await this.getLabelOrder(id, sku)
    const storedAttachments = await this.prisma.outboundAttachment.findMany({
      where: {
        outboundId: context.order.id,
        fileType: 'skuLabel',
        sku: context.sku,
      },
    })
    const attachments = storedAttachments.filter(
      (attachment) =>
        attachment.labelRole !== 'sourceDocument'
        && attachment.unitIndex != null,
    )
    if (!attachments.length) {
      throw new NotFoundException(`出库单 ${context.order.outboundNo} 的 SKU ${context.sku} 暂无标签`)
    }
    const ordered = sortStoredLabels(attachments)
    return {
      fileName: safePdfFilename(context.order.outboundNo, context.sku, 'labels'),
      content: await this.mergeStoredLabels(ordered),
    }
  }

  async downloadOutboundLabels(id: number) {
    const context = await this.getLabelOrder(id)
    const storedAttachments = await this.prisma.outboundAttachment.findMany({
      where: {
        outboundId: context.order.id,
        fileType: 'skuLabel',
      },
    })
    const attachments = storedAttachments.filter(
      (attachment) =>
        attachment.labelRole !== 'sourceDocument'
        && attachment.sku != null
        && attachment.unitIndex != null,
    )
    if (!attachments.length) {
      throw new NotFoundException(`出库单 ${context.order.outboundNo} 暂无 SKU 标签`)
    }
    const lineSkus = context.order.items.map((item) => item.sku)
    const lineSkuSet = new Set(lineSkus)
    const invalid = attachments.find((attachment) => !attachment.sku || !lineSkuSet.has(attachment.sku))
    if (invalid) {
      throw new BadRequestException(`标签附件 ${invalid.id} 的 SKU 不属于当前出库单`)
    }
    const ordered = sortStoredLabels(attachments, lineSkus)
    return {
      fileName: safePdfFilename(context.order.outboundNo, 'labels'),
      content: await this.mergeStoredLabels(ordered),
    }
  }

  async resolvePodStatus(order: {
    id: bigint
    status: string
    podCode: string | null
  }): Promise<'uploaded' | 'pending' | 'not_required'> {
    if (order.status === 'shipped' || order.status === 'exception') return 'pending'
    if (order.status === 'delivered') {
      const podAtt = await this.prisma.outboundAttachment.findFirst({
        where: { outboundId: order.id, fileType: 'pod' },
      })
      return podAtt ? 'uploaded' : 'pending'
    }
    return 'not_required'
  }
}
