import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { PrismaService } from '../../common/prisma/prisma.service'
import { OperationLogService } from '../operation-log/operation-log.service'

export type CartonSpecInput = {
  id?: number
  specCode: string
  name: string
  barcode?: string
  lengthCm: number
  widthCm: number
  heightCm: number
  unitPrice: number
  warehouseCode?: string | null
  enabled?: boolean
  sortOrder?: number
  remark?: string | null
  customerPrices?: Array<{ customerId: number; unitPrice: number }>
}

function num(value: unknown, field: string, positive = false) {
  const n = Number(value)
  if (!Number.isFinite(n) || (positive ? n <= 0 : n < 0)) {
    throw new BadRequestException(`${field}无效`)
  }
  return n
}

@Injectable()
export class OutboundCartonService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly opLog: OperationLogService,
  ) {}

  async list(query?: { warehouseCode?: string; enabledOnly?: boolean; customerId?: number }) {
    const warehouseCode = String(query?.warehouseCode || '').trim()
    const rows = await this.prisma.outboundCartonSpec.findMany({
      where: {
        ...(query?.enabledOnly ? { enabled: true } : {}),
        ...(warehouseCode ? { OR: [{ warehouseCode }, { warehouseCode: null }] } : {}),
      },
      include: { prices: true },
      orderBy: [{ sortOrder: 'asc' }, { specCode: 'asc' }],
    })
    const customerId = Number(query?.customerId || 0)
    return rows.map((row) => this.mapSpec(row, customerId))
  }

  async lookupByBarcode(barcode: string, warehouseCode?: string, customerId?: number) {
    const code = String(barcode || '').trim().toUpperCase()
    if (!code) throw new BadRequestException('请扫描纸箱规格条码')
    const row = await this.prisma.outboundCartonSpec.findFirst({
      where: {
        enabled: true,
        OR: [{ barcode: code }, { specCode: code }],
        ...(warehouseCode ? { AND: [{ OR: [{ warehouseCode }, { warehouseCode: null }] }] } : {}),
      },
      include: { prices: true },
    })
    if (!row) throw new NotFoundException(`未找到纸箱规格 ${code}`)
    return this.mapSpec(row, Number(customerId || 0))
  }

  async upsert(input: CartonSpecInput, operatorId?: number) {
    const specCode = String(input.specCode || '').trim().toUpperCase()
    const name = String(input.name || '').trim()
    if (!specCode || !name) throw new BadRequestException('请填写纸箱编号和名称')
    const barcode = String(input.barcode || specCode).trim().toUpperCase()
    const data = {
      specCode,
      name,
      barcode,
      lengthCm: num(input.lengthCm, '长度', true),
      widthCm: num(input.widthCm, '宽度', true),
      heightCm: num(input.heightCm, '高度', true),
      unitPrice: num(input.unitPrice, '收费单价'),
      warehouseCode: String(input.warehouseCode || '').trim() || null,
      enabled: input.enabled !== false,
      sortOrder: Math.floor(Number(input.sortOrder) || 0),
      remark: String(input.remark || '').trim() || null,
    }
    const saved = input.id
      ? await this.prisma.outboundCartonSpec.update({ where: { id: BigInt(input.id) }, data })
      : await this.prisma.outboundCartonSpec.create({ data })
    if (Array.isArray(input.customerPrices)) {
      await this.prisma.outboundCartonSpecPrice.deleteMany({ where: { specId: saved.id } })
      for (const price of input.customerPrices) {
        const customerId = Number(price.customerId)
        if (!Number.isSafeInteger(customerId) || customerId <= 0) continue
        await this.prisma.outboundCartonSpecPrice.create({
          data: { specId: saved.id, customerId: BigInt(customerId), unitPrice: num(price.unitPrice, '客户纸箱单价') },
        })
      }
    }
    await this.opLog.log({
      operatorId,
      module: 'outbound',
      action: input.id ? 'update_carton_spec' : 'create_carton_spec',
      targetType: 'outbound_carton_spec',
      targetId: specCode,
      detail: data,
    })
    return this.lookupById(Number(saved.id))
  }

  async disable(id: number, operatorId?: number) {
    const row = await this.prisma.outboundCartonSpec.update({
      where: { id: BigInt(id) },
      data: { enabled: false },
    })
    await this.opLog.log({
      operatorId,
      module: 'outbound',
      action: 'disable_carton_spec',
      targetType: 'outbound_carton_spec',
      targetId: row.specCode,
    })
    return this.lookupById(id)
  }

  async resolveCartonCharge(params: {
    specCode?: string | null
    warehouseCode: string
    customerId?: bigint | number | null
  }) {
    const specCode = String(params.specCode || '').trim().toUpperCase()
    if (!specCode) return null
    const row = await this.prisma.outboundCartonSpec.findFirst({
      where: {
        enabled: true,
        AND: [
          { OR: [{ specCode }, { barcode: specCode }] },
          { OR: [{ warehouseCode: params.warehouseCode }, { warehouseCode: null }] },
        ],
      },
      include: { prices: true },
    })
    if (!row) throw new BadRequestException(`纸箱规格 ${specCode} 不存在或已停用`)
    return this.mapSpec(row, Number(params.customerId || 0))
  }

  private async lookupById(id: number) {
    const row = await this.prisma.outboundCartonSpec.findUnique({
      where: { id: BigInt(id) },
      include: { prices: true },
    })
    if (!row) throw new NotFoundException('纸箱规格不存在')
    return this.mapSpec(row, 0)
  }

  private mapSpec(row: {
    id: bigint
    specCode: string
    name: string
    barcode: string
    lengthCm: unknown
    widthCm: unknown
    heightCm: unknown
    unitPrice: unknown
    warehouseCode: string | null
    enabled: boolean
    sortOrder: number
    remark: string | null
    prices: Array<{ customerId: bigint; unitPrice: unknown }>
  }, customerId: number) {
    const customerPrice = customerId
      ? row.prices.find((price) => Number(price.customerId) === customerId)
      : undefined
    return {
      id: Number(row.id),
      specCode: row.specCode,
      name: row.name,
      barcode: row.barcode,
      lengthCm: Number(row.lengthCm),
      widthCm: Number(row.widthCm),
      heightCm: Number(row.heightCm),
      unitPrice: Number(customerPrice?.unitPrice ?? row.unitPrice),
      defaultUnitPrice: Number(row.unitPrice),
      warehouseCode: row.warehouseCode,
      enabled: row.enabled,
      sortOrder: row.sortOrder,
      remark: row.remark,
      customerPrices: row.prices.map((price) => ({
        customerId: Number(price.customerId),
        unitPrice: Number(price.unitPrice),
      })),
    }
  }
}
