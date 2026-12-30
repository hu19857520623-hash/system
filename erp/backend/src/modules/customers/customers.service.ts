import { readRechargeRecords } from './recharge-records.util'
import type { RechargeRecordQueryDto } from './dto/recharge-record-query.dto'
import { creditCustomer } from './customer-recharge.util'
import { setCustomerCredit } from './customer-credit.util'
import { userFacingError } from '@erp/shared/user-facing-error'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BadRequestException, Injectable, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common'
import { Prisma, type Customer } from '@prisma/client'
import {
  DEFAULT_SHIPPING_REGION_CODES,
  resolveCustomerPriceTemplateBindings,
} from '@erp/shared/outbound-pricing'
import { PrismaService } from '../../common/prisma/prisma.service'
import { OperationLogService } from '../operation-log/operation-log.service'
import { consumeOmsImpersonateTicket, issueOmsImpersonateTicket } from './oms-impersonate-ticket.util'
import { PaginationDto, getPagination } from '../../common/dto/pagination.dto'
import { notifyOms } from '../../common/oms-notify.util'
import { readableDisplayText } from '../../common/display-text.util'
import { buildInboundPipelineQtyMap, INBOUND_PIPELINE_STATUSES } from '../../common/inbound-pipeline.util'
import { resolveCustomerIdentity } from '../../common/inventory-row-mapper.util'
import { CATALOG_CUSTOMER_CODE, catalogBaseSkuFromInternal, catalogSkuLookupKeys, isCatalogInternalSku } from '../../common/catalog-customer.util'
import {
  buildOmsOnlyListItem,
  enrichErpWithOms,
  fetchOmsCustomerRows,
  matchesCustomerKeyword,
} from './oms-customer-bridge.util'
import {
  CustomerProvisioningService,
  type CustomerProvisioningResult,
} from './customer-provisioning.service'
import {
  CreateCustomerDto,
  SetPortalTemporaryPasswordDto,
  UpdateCustomerDto,
} from './dto/customer.dto'

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly provisioning: CustomerProvisioningService,
    @Optional() private readonly opLog?: OperationLogService,
  ) {}

  /** 客户信用额度调整：只改额度上限，不改余额、不创建充值 */
  setCredit(id: number, body: any, actor: number) {
    return setCustomerCredit(this.prisma, id, body, actor)
  }

  async list(q: PaginationDto & {
    status?: string
    balanceMin?: string
    balanceMax?: string
    portalOnly?: string
  }, exportAll = false) {
    const { page, pageSize } = getPagination(q)
    const [erpRows, omsRows, erpBindingsRows] = await Promise.all([
      this.prisma.customer.findMany({ orderBy: { id: 'desc' } }),
      fetchOmsCustomerRows(this.prisma),
      this.prisma.erpCustomerPriceTemplateBinding.findMany(),
    ])
    const omsByCode = new Map(omsRows.map((row) => [row.code, row]))
    const erpCodes = new Set(erpRows.map((row) => row.customerCode))
    const rawBindingsByCustomerId = new Map<number, Record<string, string | null>>()
    for (const row of erpBindingsRows) {
      const cid = Number(row.customerId)
      const current = rawBindingsByCustomerId.get(cid) ?? {}
      current[row.regionCode] = row.templateId
      rawBindingsByCustomerId.set(cid, current)
    }

    const rechargeAgg = erpRows.length
      ? await this.prisma.customerRecharge.groupBy({
          by: ['customerId'],
          where: {
            customerId: { in: erpRows.map((row) => row.id) },
            status: 'confirmed',
          },
          _sum: { amount: true },
          _max: { createdAt: true },
        })
      : []
    const rechargeMap = new Map(
      rechargeAgg.map((row) => [
        Number(row.customerId),
        {
          total: Number(row._sum.amount ?? 0),
          lastAt: row._max.createdAt,
        },
      ]),
    )

    let merged = [
      ...erpRows.map((row) => {
        const cid = Number(row.id)
        const oms = omsByCode.get(row.customerCode)
        const rawErp = rawBindingsByCustomerId.get(cid)
        const resolvedBindings = rawErp
          ? resolveCustomerPriceTemplateBindings(rawErp, null)
          : oms?.priceTemplateByRegion
        return enrichErpWithOms(
          row,
          oms,
          rechargeMap.get(cid),
          resolvedBindings,
        )
      }),
      ...omsRows
        .filter((row) => !erpCodes.has(row.code))
        .map((row) => buildOmsOnlyListItem(row)),
    ]
    merged = merged.map((row) => {
      const customerName = readableDisplayText(row.customerName, row.customerCode)
      return {
        ...row,
        customerName,
        companyName: readableDisplayText(row.companyName, customerName),
        contactName: readableDisplayText(row.contactName, customerName),
      }
    })

    if (q.portalOnly === '1' || q.portalOnly === 'true') {
      merged = merged.filter((row) => Boolean(row.oms))
    }

    if (q.status === 'active') merged = merged.filter((row) => row.status === 1)
    else if (q.status === 'disabled') merged = merged.filter((row) => row.status === 0)

    if (q.keyword?.trim()) {
      const keyword = q.keyword.trim()
      merged = merged.filter((row) => matchesCustomerKeyword(row, keyword))
    }

    const balanceMin = q.balanceMin != null && q.balanceMin !== ''
      ? Number(q.balanceMin)
      : null
    const balanceMax = q.balanceMax != null && q.balanceMax !== ''
      ? Number(q.balanceMax)
      : null
    if (balanceMin != null && Number.isFinite(balanceMin)) {
      merged = merged.filter((row) => Number(row.balance) >= balanceMin)
    }
    if (balanceMax != null && Number.isFinite(balanceMax)) {
      merged = merged.filter((row) => Number(row.balance) <= balanceMax)
    }

    merged.sort((left, right) => {
      const leftTime = left.updatedAt instanceof Date
        ? left.updatedAt.getTime()
        : new Date(left.updatedAt).getTime()
      const rightTime = right.updatedAt instanceof Date
        ? right.updatedAt.getTime()
        : new Date(right.updatedAt).getTime()
      return rightTime - leftTime
    })

    const total = merged.length
    if (exportAll && total > 5000) throw new BadRequestException('导出超过 5000 条，请缩小筛选范围')
    const items = exportAll ? merged : merged.slice((page - 1) * pageSize, page * pageSize)
    return { items, total, page, pageSize }
  }

  async detail(id: number) {
    const row = await this.prisma.customer.findUnique({ where: { id: BigInt(id) } })
    if (!row) throw new NotFoundException('客户不存在')
    const bindingRows = await this.prisma.erpCustomerPriceTemplateBinding.findMany({
      where: { customerId: BigInt(id) },
    })
    const rawMap: Record<string, string | null> = {}
    for (const b of bindingRows) rawMap[b.regionCode] = b.templateId
    const priceTemplateByRegion = resolveCustomerPriceTemplateBindings(rawMap, null)
    return {
      ...this.toPublicCustomer(row),
      priceTemplateByRegion,
    }
  }

  /** ERP 维护客户按地区绑定的出库价格模板（严格沿用 jhb/cpt/dbn 现网语义，并同步旧列支持快速回滚） */
  async updatePriceTemplates(
    id: number,
    priceTemplateByRegion: Record<string, string | null>,
    operatorId?: number,
  ) {
    const customer = await this.prisma.customer.findUnique({ where: { id: BigInt(id) } })
    if (!customer) throw new NotFoundException('客户不存在')

    const normalized = resolveCustomerPriceTemplateBindings(priceTemplateByRegion, null)
    const templateIds = [
      ...new Set(
        DEFAULT_SHIPPING_REGION_CODES
          .map((code) => normalized[code])
          .filter((v): v is string => Boolean(v)),
      ),
    ]
    if (templateIds.length > 0) {
      const found = await this.prisma.erpOutboundPriceTemplate.findMany({
        where: { id: { in: templateIds } },
        select: { id: true, regionCode: true },
      })
      const foundMap = new Map<string, string>(found.map((t) => [t.id, t.regionCode] as const))
      for (const code of DEFAULT_SHIPPING_REGION_CODES) {
        const tid = normalized[code]
        if (!tid) continue
        if (!foundMap.has(tid)) {
          throw new BadRequestException(`价格模板 ${tid} 不存在`)
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.erpCustomerPriceTemplateBinding.deleteMany({
        where: { customerId: customer.id },
      })
      for (const code of DEFAULT_SHIPPING_REGION_CODES) {
        const tid = normalized[code]
        if (!tid) continue
        await tx.erpCustomerPriceTemplateBinding.create({
          data: {
            customerId: customer.id,
            regionCode: code,
            templateId: tid,
            updatedBy: operatorId ? BigInt(operatorId) : undefined,
          },
        })
      }

      // 过渡期保持旧表字段同步，确保回滚到 legacy 时客户绑定一致
      try {
        await tx.$executeRaw(Prisma.sql`
          UPDATE \`oms_customeraccount\`
          SET \`priceTemplateByRegion\` = ${JSON.stringify(normalized)},
              \`priceTemplateId\` = ${normalized.jhb ?? null}
          WHERE \`code\` = ${customer.customerCode}
        `)
      } catch {
        // 兼容纯 ERP 单测环境（无 oms_customeraccount 表）
      }

      await this.opLog?.log(
        {
          operatorId,
          module: 'customer',
          action: 'customer_price_template_bind',
          targetType: 'customer',
          targetId: customer.customerCode,
          detail: {
            customerId: Number(customer.id),
            customerCode: customer.customerCode,
            priceTemplateByRegion: normalized,
          },
        },
        tx,
      )
    })

    return {
      customerId: Number(customer.id),
      customerCode: customer.customerCode,
      priceTemplateByRegion: normalized,
    }
  }

  /** ERP 管理员签发一次性 30 秒 OMS 客户视角登录票据 */
  async createOmsImpersonateTicket(
    id: number,
    actor: { userId: number; username: string; realName: string },
  ) {
    const customer = await this.prisma.customer.findUnique({ where: { id: BigInt(id) } })
    if (!customer) throw new NotFoundException('客户不存在')
    if (customer.status !== 1) {
      throw new BadRequestException('该客户已禁用，无法进入 OMS 客户视角')
    }

    const portalRows = await this.prisma.$queryRaw<
      Array<{ accountStatus: string; portalUserId: string | null; portalStatus: string | null }>
    >(Prisma.sql`
      SELECT c.\`status\` AS \`accountStatus\`,
             u.\`id\` AS \`portalUserId\`,
             u.\`status\` AS \`portalStatus\`
      FROM \`oms_customeraccount\` c
      LEFT JOIN \`oms_portaluser\` u ON u.\`customerId\` = c.\`id\`
      WHERE c.\`code\` = ${customer.customerCode}
      LIMIT 1
    `)
    const portal = portalRows[0]
    if (!portal || !portal.portalUserId) {
      throw new BadRequestException('该客户尚未开通 OMS 门户登录账号')
    }
    if (portal.accountStatus !== 'active' || portal.portalStatus !== 'active') {
      throw new BadRequestException('该客户 OMS 门户账号未启用，无法模拟登录')
    }

    const issued = issueOmsImpersonateTicket({
      customerCode: customer.customerCode,
      erpAdminUserId: actor.userId,
      erpAdminUsername: actor.username,
      erpAdminRealName: actor.realName,
    })

    await this.opLog?.log({
      operatorId: actor.userId,
      operatorName: actor.realName || actor.username,
      module: 'customer',
      action: 'customer_oms_impersonate',
      targetType: 'customer',
      targetId: customer.customerCode,
      detail: {
        customerId: Number(customer.id),
        customerCode: customer.customerCode,
        expiresInSeconds: issued.expiresInSeconds,
      },
    })

    return {
      ticket: issued.ticket,
      expiresInSeconds: issued.expiresInSeconds,
      customerCode: customer.customerCode,
      customerName: readableDisplayText(customer.customerName, customer.customerCode),
    }
  }

  /** OMS 内部桥接：一次性核销 ERP 管理员签发的客户视角登录票据 */
  consumeOmsImpersonateTicket(ticket: string) {
    const payload = consumeOmsImpersonateTicket(ticket)
    if (!payload) {
      throw new UnauthorizedException('客户视角登录票据无效、已过期或已使用，请从 ERP 重新进入')
    }
    return {
      customerCode: payload.customerCode,
      erpAdminUserId: payload.erpAdminUserId,
      erpAdminUsername: payload.erpAdminUsername,
      erpAdminRealName: payload.erpAdminRealName,
    }
  }

  /** OMS：按客户编码查询 ERP 主数据与余额。 */
  async findByCodeForOms(customerCode: string) {
    const code = customerCode.trim()
    if (!code) throw new BadRequestException('缺少客户编码')
    const row = await this.prisma.customer.findUnique({ where: { customerCode: code } })
    if (!row) throw new NotFoundException(`客户代码 ${code} 不存在`)
    return this.toPublicCustomer(row)
  }

  /** 客户持有的 SKU 库存（OMS 购买后转入）。 */
  async skuInventory(id: number) {
    await this.detail(id)
    return this.listSkuInventory(BigInt(id))
  }

  async skuInventoryByCodeForOms(customerCode: string) {
    const customer = await this.findByCodeForOms(customerCode)
    return this.listSkuInventory(BigInt(customer.id))
  }

  /** OMS P1：客户库存视图（货盘持有 + 客户自有海外仓库存）。 */
  async inventoryViewForOms(customerCode: string, warehouseCode = 'WMS-JHB-01') {
    const customer = await this.findByCodeForOms(customerCode)
    return this.prisma.$transaction(tx => this.inventoryViewSnapshot(tx, customer, warehouseCode), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30000,
    })
  }

  private async inventoryViewSnapshot(tx: Prisma.TransactionClient, customer: { id: number; customerCode: string; customerName: string }, warehouseCode: string) {
    const [holdings, inboundOrders, registeredOwned, returnRows] = await Promise.all([
      this.listSkuInventory(BigInt(customer.id), tx),
      tx.inboundOrder.findMany({
        where: {
          omsCustomerCode: customer.customerCode,
          warehouseCode,
          OR: [{ stockSource: null }, { stockSource: { not: 'catalog' } }],
          status: { in: [...INBOUND_PIPELINE_STATUSES, 'completed', 'confirmed'] },
        },
        select: {
          warehouseCode: true, status: true,
          items: { select: { productId: true, sku: true, expectedQty: true, actualQty: true, putawayQty: true } },
        },
      }),
      tx.$queryRaw<{ sku: string }[]>`SELECT p.internalSku AS sku FROM oms_product p JOIN oms_customeraccount a ON a.id=p.customerId WHERE a.code=${customer.customerCode} AND p.inCatalog=0`,
      tx.returnOrder.findMany({
        where: { customerId: BigInt(customer.id), omsCustomerCode: customer.customerCode },
        select: { items: { select: { sku: true } } },
      }),
    ])
    const inboundItems = inboundOrders.flatMap(order => order.items)
    const pipeline = buildInboundPipelineQtyMap(inboundOrders)
    const catalogSkus = [...new Set(holdings.flatMap(holding => catalogSkuLookupKeys(holding.sku)))]
    const returnSkus = [...new Set(returnRows.flatMap(order => order.items.map(item => item.sku)).filter(sku => sku && !isCatalogInternalSku(sku)))]
    const ownedProductIdValues = [...new Set(inboundItems.map(item => item.productId.toString()))]
    const ownedProductIds = ownedProductIdValues.map(BigInt)
    const ownedSkus = new Set(registeredOwned.map(product => product.sku))
    const products = catalogSkus.length || ownedProductIds.length || ownedSkus.size || returnSkus.length
      ? await tx.product.findMany({
        where: {
          OR: [
            ...(catalogSkus.length ? [{ sku: { in: catalogSkus } }] : []),
            ...(ownedProductIds.length ? [{ id: { in: ownedProductIds } }] : []),
            ...(ownedSkus.size ? [{ sku: { in: [...ownedSkus] } }] : []),
            ...(returnSkus.length ? [{ sku: { in: returnSkus } }] : []),
          ],
        },
      })
      : []
    const inventoryProductIds = products.map((product) => product.id)
    const inventoryRows = inventoryProductIds.length
      ? await tx.inventory.findMany({
          where: { productId: { in: inventoryProductIds }, warehouseCode },
        })
      : []
    const productBySku = new Map(products.map((product) => [product.sku, product]))
    const inventoryByProductId = new Map(
      inventoryRows.map((inventory) => [Number(inventory.productId), inventory]),
    )

    const catalogItems = holdings.map((holding) => {
      const product = productBySku.get(holding.sku) || productBySku.get(catalogBaseSkuFromInternal(holding.sku))
      const inventory = product
        ? inventoryByProductId.get(Number(product.id))
        : undefined
      return {
        ...holding,
        warehouseCode,
        warehouseAvailable: inventory?.availableQty ?? 0,
        warehouseLocked: inventory?.lockedQty ?? 0,
        warehouseTotal: inventory?.totalQty ?? 0,
        stockSource: 'catalog' as const,
      }
    })

    // Ownership comes from submitted ASNs or the customer's registered private
    // products, including return-only stock without a first ASN. Catalog holdings
    // remain separate; not-yet-stocked submitted goods keep their pipeline counts.
    const ownedProductIdSet = new Set(ownedProductIdValues)
    const returnSkuSet = new Set(returnSkus)
    const ownedItems = products
      .filter(product => ownedProductIdSet.has(product.id.toString()) || ownedSkus.has(product.sku) || returnSkuSet.has(product.sku))
      .map((product) => {
        const owner = resolveCustomerIdentity({
          sku: product.sku,
          productRemark: product.remark,
          defaultCustomerCode: CATALOG_CUSTOMER_CODE,
        }).customerCode
        const inventory = owner.toUpperCase() === customer.customerCode.toUpperCase()
          ? inventoryByProductId.get(Number(product.id))
          : undefined
        return {
          id: Number(product.id),
          customerId: Number(customer.id),
          sku: product.sku,
          productName: product.productName,
          quantity: 0,
          unitPrice: product.costRmb == null ? null : Number(product.costRmb),
          pricingId: null,
          updatedAt: product.updatedAt,
          status: product.status,
          warehouseCode,
          warehouseAvailable: inventory?.availableQty ?? 0,
          warehouseLocked: inventory?.lockedQty ?? 0,
          warehouseTotal: inventory?.totalQty ?? 0,
          inTransitQty: pipeline.get(`${product.sku}::${warehouseCode}`)?.inTransit ?? 0,
          pendingShelvingQty: pipeline.get(`${product.sku}::${warehouseCode}`)?.pendingPutaway ?? 0,
          stockSource: 'owned' as const,
        }
      })

    return {
      customerCode: customer.customerCode,
      customerName: readableDisplayText(customer.customerName, customer.customerCode),
      warehouseCode,
      items: [...catalogItems, ...ownedItems],
      total: catalogItems.length + ownedItems.length,
    }
  }

  async create(
    data: CreateCustomerDto,
    afterCreate?: (tx: Prisma.TransactionClient, customer: Customer) => Promise<void>,
  ) {
    const result = await this.provisioning.create(data, { requirePortal: true, afterCreate })
    return this.toProvisioningResponse(result)
  }

  async provisionFromOms(data: CreateCustomerDto) {
    const result = await this.provisioning.create(data, { requirePortal: true })
    return this.toInternalProvisioningResponse(result)
  }

  /**
   * 从容器内 JSON 开通/回填 OMS 门户。供生产部署在已运行的 erp-api 内触发，
   * 避免 docker compose run 写入到错误的数据库实例。
   */
  async importLegacyFromFile() {
    const dataFile = join(process.cwd(), 'data', 'customers-import.json')
    let rows: Array<Record<string, unknown>>
    try {
      rows = JSON.parse(readFileSync(dataFile, 'utf8')) as Array<Record<string, unknown>>
    } catch {
      throw new BadRequestException('无法读取客户导入文件，请检查文件是否已准备且格式正确')
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadRequestException('导入文件为空')
    }

    const password = process.env.IMPORT_DEFAULT_PASSWORD || 'ChangeMe123!'
    let created = 0
    let updated = 0
    let failed = 0
    const errors: Array<{ customerCode: string; message: string }> = []
    const balanceReview: Array<{ customerCode: string; legacyBalance: number; message: string }> = []

    for (const raw of rows) {
      const customerCode = String(raw.customerCode || '').trim()
      if (!customerCode) {
        failed += 1
        continue
      }
      try {
        const username = this.legacyUsername(raw, customerCode)
        const payload = {
          customerCode,
          customerName: String(raw.customerName || customerCode).trim().slice(0, 200),
          companyName: raw.companyName ? String(raw.companyName).trim().slice(0, 200) : undefined,
          contactEmail: raw.contactEmail ? String(raw.contactEmail).trim().toLowerCase() : undefined,
          contactName: raw.contactName ? String(raw.contactName).trim().slice(0, 50) : undefined,
          contactPhone: raw.contactPhone ? String(raw.contactPhone).trim().slice(0, 30) : undefined,
          status: Number(raw.status) === 0 ? 0 : 1,
          portalType: 'hybrid' as const,
          warehouse: 'jhb1',
          permissionTemplate: 'hybrid' as const,
          username,
          temporaryPassword: password,
        }

        const existing = await this.prisma.customer.findUnique({
          where: { customerCode },
          select: { id: true },
        })
        // Portal backfill is not a financial migration. Re-running an old file
        // must never reset a live wallet after subsequent payments or charges.
        const rawBalance = raw.balance
        let legacyBalance = 0
        if (rawBalance != null && rawBalance !== '') {
          if (!['string', 'number'].includes(typeof rawBalance) || !/^-?\d{1,12}(\.\d{1,2})?$/.test(String(rawBalance))) {
            throw new BadRequestException('历史余额格式无效，请核对原始账务资料')
          }
          legacyBalance = Number(rawBalance)
        }
        if (!existing && legacyBalance !== 0) {
          throw new BadRequestException('该新客户含非零历史余额，请先完成期初账务核对；门户导入不能直接写入资金')
        }
        const oms = await this.findLegacyOmsAccount(customerCode)

        if (!existing) {
          await this.provisioning.create(payload, { requirePortal: true })
          created += 1
        } else {
          const updatePayload: UpdateCustomerDto = {
            customerName: payload.customerName,
            companyName: payload.companyName,
            contactEmail: payload.contactEmail,
            contactName: payload.contactName,
            contactPhone: payload.contactPhone,
            status: payload.status,
          }
          if (!oms?.portalUserId) {
            updatePayload.portalType = payload.portalType
            updatePayload.warehouse = payload.warehouse
            updatePayload.permissionTemplate = payload.permissionTemplate
            updatePayload.username = payload.username
            updatePayload.temporaryPassword = payload.temporaryPassword
          }
          await this.provisioning.update(Number(existing.id), updatePayload)
          updated += 1
        }

        if (legacyBalance !== 0) {
          balanceReview.push({ customerCode, legacyBalance, message: '已保留ERP现有余额，旧文件余额仅供财务核对' })
        }
      } catch (error) {
        failed += 1
        errors.push({
          customerCode,
          message: userFacingError(error, undefined, '该客户导入失败，请检查资料后重试'),
        })
      }
    }

    const linkedRows = await this.prisma.$queryRawUnsafe<Array<{ total: bigint | number }>>(
      `SELECT COUNT(DISTINCT c.code) AS total
       FROM \`oms_customeraccount\` c
       INNER JOIN \`customer\` e ON e.customer_code = c.code`,
    )
    const linked = Number(linkedRows[0]?.total ?? 0)
    return {
      file: dataFile,
      total: rows.length,
      created,
      updated,
      failed,
      linked,
      errors: errors.slice(0, 30),
      balanceReviewCount: balanceReview.length,
      balanceReview: balanceReview.slice(0, 30),
    }
  }

  private legacyUsername(raw: Record<string, unknown>, customerCode: string) {
    const phone = String(raw.contactPhone || '').replace(/\D/g, '')
    if (/^\d{6,50}$/.test(phone)) return phone
    const fromFile = String(raw.username || '').trim().toLowerCase()
    if (/^[a-z0-9._-]{6,50}$/.test(fromFile)) return fromFile
    const fromCode = customerCode.trim().toLowerCase()
    if (/^[a-z0-9._-]{6,50}$/.test(fromCode)) return fromCode
    return `${fromCode}01`.replace(/[^a-z0-9._-]/g, '').slice(0, 50)
  }

  private async findLegacyOmsAccount(customerCode: string) {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; portalUserId: string | null }>>(
      `SELECT c.id, u.id AS portalUserId
       FROM \`oms_customeraccount\` c
       LEFT JOIN \`oms_portaluser\` u ON u.customerId = c.id
       WHERE c.code = ?
       LIMIT 1`,
      customerCode,
    )
    return rows[0] || null
  }

  async update(id: number, data: UpdateCustomerDto) {
    const result = await this.provisioning.update(id, data)
    return this.toProvisioningResponse(result)
  }

  async updateFromOms(customerCode: string, data: UpdateCustomerDto) {
    const code = customerCode.trim()
    const existing = await this.prisma.customer.findUnique({
      where: { customerCode: code },
      select: { id: true },
    })
    if (!existing) throw new NotFoundException('客户不存在')
    const result = await this.provisioning.update(Number(existing.id), data)
    return this.toInternalProvisioningResponse(result)
  }

  async setPortalTemporaryPassword(
    id: number,
    data: SetPortalTemporaryPasswordDto,
  ) {
    const result = await this.provisioning.resetTemporaryPassword({ id: BigInt(id) }, data)
    if (!result.oms?.portalReady) {
      throw new BadRequestException('该客户尚未开通 OMS 账户')
    }
    return {
      customerCode: result.customer.customerCode,
      portalReady: true,
      portalUsername: result.oms.portalUsername || result.oms.portalLoginEmail,
      portalLoginEmail: result.oms.portalUsername || result.oms.portalLoginEmail,
      portalStatus: result.oms.portalStatus,
      mustChangePassword: result.oms.mustChangePassword,
    }
  }

  async setPortalTemporaryPasswordFromOms(
    customerCode: string,
    data: SetPortalTemporaryPasswordDto,
  ) {
    const result = await this.provisioning.resetTemporaryPassword(
      { customerCode: customerCode.trim() },
      data,
    )
    return this.toInternalProvisioningResponse(result)
  }

  /** 客户充值：增加余额并记录充值单。 */
  async recharge(id: number, data: any, operatorId?: number) {
    const result = await creditCustomer(this.prisma, id, data, operatorId)
    const synced = await notifyOms('balance.changed', result.customerCode, {
      balance: result.balance, rechargeNo: result.record.rechargeNo,
      amount: result.record.amount, paymentMethod: result.record.paymentMethod,
      remark: result.record.remark, createdAt: result.record.createdAt,
    }).catch(() => false)
    return { ...result, syncPending: !synced,
      message: result.duplicate ? '原充值已到账，本次未重复入账' : '充值已到账',
      ...(!synced ? { warning: '充值已到账，OMS同步待核对，请重试原充值单，勿重新充值' } : {}),
    }
  }

  rechargeRecords(q:RechargeRecordQueryDto){ return readRechargeRecords(this.prisma,q) }

  async rechargeHistory(id: number) {
    await this.detail(id)
    const rows = await this.prisma.customerRecharge.findMany({
      where: { customerId: BigInt(id) },
      orderBy: { id: 'desc' },
    })
    return rows.map((row) => ({
      id: Number(row.id),
      rechargeNo: row.rechargeNo,
      customerId: Number(row.customerId),
      amount: Number(row.amount),
      paymentMethod: row.paymentMethod,
      status: row.status,
      remark: row.remark,
      createdAt: row.createdAt,
    }))
  }

  /** OMS P2：客户自助充值（即时到账）。 */
  async rechargeFromOms(customerCode: string, data: any) {
    const customer = await this.findByCodeForOms(customerCode)
    const result = await this.recharge(customer.id, {
      amount: data.amount,
      paymentMethod: data.paymentMethod || data.paymentMethodId || 'bank',
      remark: data.remark
        || `OMS 充值${data.paymentMethodTitle ? ` · ${data.paymentMethodTitle}` : ''}`,
      rechargeNo: data.rechargeNo,
    })
    return {
      ...result,
      customerCode: customer.customerCode,
      customerName: readableDisplayText(customer.customerName, customer.customerCode),
    }
  }

  async listRechargesForOms(customerCode: string) {
    const customer = await this.findByCodeForOms(customerCode)
    const items = await this.rechargeHistory(customer.id)
    return {
      customerCode: customer.customerCode,
      balance: customer.balance,
      items,
      total: items.length,
    }
  }

  private toProvisioningResponse(result: CustomerProvisioningResult) {
    return {
      ...this.toPublicCustomer(result.customer),
      dataSource: result.oms ? ('both' as const) : ('erp' as const),
      readOnly: false,
      oms: result.oms,
    }
  }

  private toInternalProvisioningResponse(result: CustomerProvisioningResult) {
    if (!result.oms?.portalReady || !(result.oms.portalUsername || result.oms.portalLoginEmail)) {
      throw new BadRequestException('OMS 门户账户未完成开通')
    }
    const username = result.oms.portalUsername || result.oms.portalLoginEmail
    return {
      customer: this.toPublicCustomer(result.customer),
      portalAccount: {
        id: result.oms.omsId,
        customerId: result.oms.omsId,
        username,
        loginEmail: username,
        role: result.oms.type,
        // Keep compatibility aliases for older internal callers.
        code: result.customer.customerCode,
        email: username,
        type: result.oms.type,
        warehouse: result.oms.warehouse,
        status: result.oms.portalStatus || result.oms.omsStatus,
        mustChangePassword: Boolean(result.oms.mustChangePassword),
      },
    }
  }

  private toPublicCustomer(row: {
    catalogPriceTier?: string
    id: bigint
    customerCode: string
    customerName: string
    companyName: string | null
    contactEmail: string | null
    contactName: string | null
    contactPhone: string | null
    balance: unknown
    status: number
    createdAt: Date
    updatedAt: Date
  }) {
    return {
      id: Number(row.id),
      customerCode: row.customerCode,
      catalogPriceTier: row.catalogPriceTier ?? 'A',
      customerName: readableDisplayText(row.customerName, row.customerCode),
      companyName: readableDisplayText(row.companyName, row.customerCode),
      contactEmail: row.contactEmail,
      contactName: readableDisplayText(row.contactName, row.customerCode),
      contactPhone: row.contactPhone,
      balance: Number(row.balance),
      status: row.status,
      statusLabel: row.status === 1 ? 'active' : 'disabled',
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }
  }

  private async listSkuInventory(customerId: bigint, db: Pick<Prisma.TransactionClient, 'customerSkuInventory'> = this.prisma) {
    const rows = await db.customerSkuInventory.findMany({
      where: { customerId },
      orderBy: { updatedAt: 'desc' },
    })
    return rows.map((row) => ({
      id: Number(row.id),
      customerId: Number(row.customerId),
      sku: row.sku,
      productName: row.productName,
      quantity: row.quantity,
      unitPrice: row.unitPrice != null ? Number(row.unitPrice) : null,
      pricingId: row.pricingId ? Number(row.pricingId) : null,
      updatedAt: row.updatedAt,
    }))
  }
}
