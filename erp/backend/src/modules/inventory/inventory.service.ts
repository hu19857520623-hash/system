import { readCatalogPurchases } from './catalog-purchases.util'
import { readStockMovements } from './stock-movements.util'
import type { CatalogPurchaseQueryDto } from './dto/catalog-purchase-query.dto'
import { userFacingError } from '@erp/shared/user-facing-error'
import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import { billingSourceSnapshot } from '../billing/billing-snapshot.util'
import { previewCatalogReclaim, reclaimCatalog } from './catalog-reclaim.util'
import { catalogReclaimHistory, catalogReclaimSyncReceipt } from './catalog-reclaim-history.util'
import type { CatalogReclaimHistoryQueryDto } from './dto/catalog-reclaim.dto'
import type { CatalogReclaimDto } from './dto/catalog-reclaim.dto'
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { PrismaService } from '../../common/prisma/prisma.service'
import { PaginationDto, getPagination } from '../../common/dto/pagination.dto'
import { buildInboundPipelineQtyMap, INBOUND_PIPELINE_STATUSES } from '../../common/inbound-pipeline.util'
import { OperationLogService } from '../operation-log/operation-log.service'
import {
  countOmsProductRows,
  fetchCatalogInventoryRows,
  fetchOmsInventoryRows,
  fetchOmsProductRows,
  mergePaginate,
  type MergedInventoryFilters,
  type MergedSkuFilters,
} from './oms-data-bridge.util'
import { parseOmsCustomerCodeFromRemark } from '../../common/oms-sync-meta.util'
import { deriveCustomerCodeFromInternalSku, buildInternalSku } from '../../common/sku-code.util'
import { buildErpWarehouseInventoryRow, finalizeInventoryRow, resolveCustomerIdentity } from '../../common/inventory-row-mapper.util'
import { JHB_WAREHOUSE_NAME } from '../../common/warehouse-display.util'
import { parseInventoryAdjustCsv, type InventoryAdjustImportRow } from './inventory-adjust-import.util'
import { notifyOms } from '../../common/oms-notify.util'
import { pushCatalogStockToOms } from '../pricing/oms-catalog-sync.util'
import { CATALOG_CUSTOMER_CODE, catalogSkuLookupKeys } from '../../common/catalog-customer.util'
import {
  formatDimLabel,
  numDim,
  resolveBillingDimensions,
} from '../../common/product-dimension.util'
import { InventoryMutationService } from '../../common/inventory/inventory-mutation.service'
import { ERP_MASTER_PRODUCT_WHERE, OMS_MANAGED_PRODUCT_WHERE } from '../../common/product-source.util'
import type { InventoryTx } from '../../common/inventory/inventory-mutation.types'
import { inventoryOwnerKey, matchesOmsInventoryQuantity, omsInventoryWithoutErpDuplicates } from './inventory-source.util'
import { openReturnQtyByOwner } from '../returns/return-pipeline-qty.util'
import { skuOperationStatusLabel } from './sku-operation-status.util'
import {
  assertLogisticsWarehouse,
  parseLogisticsTransferBody,
  transferLogRemarks,
} from './logistics-transfer.util'

type Tx = InventoryTx

@Injectable()
export class InventoryService {
  constructor(
    private prisma: PrismaService,
    private opLog: OperationLogService,
    private inventoryMutation: InventoryMutationService,
  ) {}

  async query(
    q: PaginationDto & {
      warehouseCode?: string
      warehouseCodes?: string
      warehouseType?: string
      onlyAvailable?: string
      supplierKeyword?: string
      skuCodes?: string
      productCode?: string
      exactSku?: string
      barcode?: string
      category?: string
      qtyType?: string
      qtyMin?: string
      qtyMax?: string
      lowStockOnly?: string
      customerKeyword?: string
      dataSource?: string
      includeSourceCounts?: string
    },
    exportAll = false,
  ) {
    if (q.dataSource === 'catalog_holdings') throw new BadRequestException('请在货盘库存的「货盘持有」中查询申购记录')
    const { page, pageSize } = getPagination(q, 20)
    const whList = (q.warehouseCodes || q.warehouseCode || '')
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
    const inboundMeta = await this.loadInboundReceivedMeta(
      whList.length === 1 ? whList[0] : whList.length ? undefined : q.warehouseCode,
      q.warehouseType,
    )
    if (whList.length > 1) {
      for (const key of [...inboundMeta.bySkuWh.keys()]) {
        const wh = key.split('::')[1]
        if (!whList.includes(wh)) inboundMeta.bySkuWh.delete(key)
      }
      const skusInWh = new Set([...inboundMeta.bySkuWh.keys()].map((k) => k.split('::')[0]))
      const prods = skusInWh.size
        ? await this.prisma.product.findMany({ where: { sku: { in: [...skusInWh] } }, select: { id: true } })
        : []
      inboundMeta.productIds = prods.map((p) => p.id)
      inboundMeta.productIdSet = new Set(inboundMeta.productIds)
    }
    let productIdFilter = [...inboundMeta.productIds]
    let erpItems: Array<Record<string, unknown>> = []

    // 期初和中转库存可能没有上架记录，仓内有其他上架记录时也要纳入查询。
    const requestedWarehouses = await this.prisma.warehouse.findMany({
      where: {
        ...(whList.length ? { warehouseCode: { in: whList } } : {}),
        ...(q.warehouseType ? { warehouseType: q.warehouseType } : {}),
      },
      select: { warehouseCode: true },
    })
    const inventoryWarehouseCodes = requestedWarehouses.map((warehouse) => warehouse.warehouseCode)
    if (inventoryWarehouseCodes.length) {
      const inventoryProducts = await this.prisma.inventory.findMany({
        where: { warehouseCode: { in: inventoryWarehouseCodes } },
        select: { productId: true },
        distinct: ['productId'],
      })
      productIdFilter = [...new Set([...productIdFilter, ...inventoryProducts.map((row) => row.productId)])]
    }

    const customerKeyword = q.customerKeyword?.trim().toUpperCase()
    if (!customerKeyword && q.supplierKeyword?.trim()) {
      const suppliers = await this.prisma.supplier.findMany({
        where: {
          OR: [
            { supplierName: { contains: q.supplierKeyword.trim() } },
            { supplierCode: { contains: q.supplierKeyword.trim() } },
          ],
        },
        select: { id: true },
        take: 50,
      })
      const supplierIds = suppliers.map((s) => s.id)
      if (!supplierIds.length) productIdFilter = []
      else {
        const prods = await this.prisma.product.findMany({
          where: { id: { in: productIdFilter }, supplierId: { in: supplierIds } },
          select: { id: true },
        })
        productIdFilter = prods.map((p) => p.id)
      }
    }

    if (productIdFilter.length) {
    const productAnd: any[] = [{ id: { in: productIdFilter } }]
    const skuTokens = (q.skuCodes || '').split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean)
    if (skuTokens.length) {
      productAnd.push({
        OR: skuTokens.map((sku) => ({ sku: { contains: sku } })),
      })
    }
    const code = (q.productCode || q.keyword || '').trim()
    if (code) {
      productAnd.push(q.exactSku === '1' || q.exactSku === 'true'
        ? { sku: code }
        : { OR: [{ sku: { contains: code } }, { productName: { contains: code } }] })
    }
    if (q.barcode?.trim()) productAnd.push({ barcode: { contains: q.barcode.trim() } })
    if (q.category?.trim()) productAnd.push({ category: { contains: q.category.trim() } })

    const matchedProducts = await this.prisma.product.findMany({
      where: { AND: productAnd },
      select: { id: true },
    })
    productIdFilter = matchedProducts.map((p) => p.id)
    if (productIdFilter.length) {
    const where: any = { productId: { in: productIdFilter } }
    if (whList.length) where.warehouseCode = { in: whList }
    else if (q.warehouseCode && q.warehouseCode !== 'all') where.warehouseCode = q.warehouseCode

    if (q.warehouseType) {
      const whs = await this.prisma.warehouse.findMany({
        where: { warehouseType: q.warehouseType },
        select: { warehouseCode: true },
      })
      const codes = whs.map((w) => w.warehouseCode)
      where.warehouseCode = q.warehouseCode && q.warehouseCode !== 'all'
        ? q.warehouseCode
        : { in: codes }
    }

    if (q.onlyAvailable === 'true' || q.onlyAvailable === '1' || q.lowStockOnly === 'yes') {
      where.availableQty = { gt: 0 }
    }

    const qtyField = q.qtyType === 'locked' ? 'lockedQty' : q.qtyType === 'total' ? 'totalQty' : 'availableQty'
    const qtyMin = q.qtyMin != null && q.qtyMin !== '' ? Number(q.qtyMin) : null
    const qtyMax = q.qtyMax != null && q.qtyMax !== '' ? Number(q.qtyMax) : null
    if ((qtyMin != null && Number.isFinite(qtyMin)) || (qtyMax != null && Number.isFinite(qtyMax))) {
      const qtyCond: { gte?: number; lte?: number } = {}
      if (qtyMin != null && Number.isFinite(qtyMin)) qtyCond.gte = qtyMin
      if (qtyMax != null && Number.isFinite(qtyMax)) qtyCond.lte = qtyMax
      where[qtyField] = qtyCond
    }

    if (code && !q.productCode) {
      const pids = await this.productIdsByKeyword(code)
      const keywordIds = pids.filter((id) => productIdFilter.includes(id))
      if (keywordIds.length) {
        where.AND = [
          { productId: { in: productIdFilter } },
          { OR: [{ sku: { contains: code } }, { productId: { in: keywordIds } }] },
        ]
        delete where.productId
      }
    }

    const rows = await this.prisma.inventory.findMany({
      where,
      orderBy: { id: 'desc' },
    })
    const productIds = [...new Set(rows.map((r) => r.productId))]
    const products = productIds.length
      ? await this.prisma.product.findMany({ where: { id: { in: productIds } } })
      : []
    const prodMap = new Map(products.map((p) => [Number(p.id), p] as [number, typeof p]))

    const whCodes = [...new Set(rows.map((r) => r.warehouseCode))]
    const warehouses = whCodes.length
      ? await this.prisma.warehouse.findMany({ where: { warehouseCode: { in: whCodes } } })
      : []
    const whMap = new Map(warehouses.map((w) => [w.warehouseCode, w] as [string, typeof w]))
    const skus = rows.map((r) => r.sku)
    const supplierIds = [...new Set(products.map((p) => p.supplierId).filter(Boolean))] as bigint[]
    const [suppliers, pricingRows, pipelineMap, locationRows] = await Promise.all([
      supplierIds.length
        ? this.prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, supplierCode: true, supplierName: true } })
        : [],
      skus.length
        ? this.prisma.productPricing.findMany({
            where: { sku: { in: [...new Set(skus.flatMap((sku) => catalogSkuLookupKeys(sku)))] } },
            select: { sku: true, finalPrice: true },
          })
        : [],
      this.loadPipelineQtyMap(whList.length ? whList : whCodes),
      skus.length && whCodes.length && this.prisma.inventoryLocation
        ? this.prisma.inventoryLocation.findMany({
            where: {
              sku: { in: [...new Set(skus)] },
              warehouseCode: { in: whCodes },
              qty: { gt: 0 },
            },
            select: { sku: true, warehouseCode: true, locationCode: true, qty: true },
            orderBy: [{ locationCode: 'asc' }],
          })
        : [],
    ])
    const supMap = new Map(suppliers.map((s) => [Number(s.id), s] as [number, typeof s]))
    const locationMapBySkuWh = new Map<string, Map<string, number>>()
    for (const loc of locationRows) {
      const locCode = String(loc.locationCode || '').trim()
      if (!locCode) continue
      const key = `${loc.sku}::${loc.warehouseCode}`
      const locQtyMap = locationMapBySkuWh.get(key) || new Map<string, number>()
      locQtyMap.set(locCode, (locQtyMap.get(locCode) || 0) + (Number(loc.qty) || 0))
      locationMapBySkuWh.set(key, locQtyMap)
    }
    const priceMap = new Map<string, (typeof pricingRows)[number]>()
    for (const p of pricingRows) {
      for (const key of catalogSkuLookupKeys(p.sku)) {
        const current = priceMap.get(key)
        if (!current || p.sku.toUpperCase().startsWith(`${CATALOG_CUSTOMER_CODE}-`)) priceMap.set(key, p)
      }
    }

    const customerCodesToResolve = new Set([CATALOG_CUSTOMER_CODE])
    for (const r of rows) {
      const prod = prodMap.get(Number(r.productId))
      if (!prod) continue
      const fromRemark = parseOmsCustomerCodeFromRemark(prod.remark)
      if (fromRemark) customerCodesToResolve.add(fromRemark)
      const fromSku = deriveCustomerCodeFromInternalSku(r.sku)
      if (fromSku) customerCodesToResolve.add(fromSku)
    }
    const erpCustomers = customerCodesToResolve.size
      ? await this.prisma.customer.findMany({
          where: { customerCode: { in: [...customerCodesToResolve] } },
          select: { customerCode: true, customerName: true },
        })
      : []
    const customerNameByCode = new Map(
      erpCustomers.map((c) => [String(c.customerCode).toUpperCase(), c.customerName] as const),
    )
    const openReturns = await this.prisma.returnOrder.findMany({
      where: { status: { notIn: ['cancelled', 'completed'] } },
      select: { status: true, omsCustomerCode: true, returnWarehouse: true, items: { select: { sku: true, quantity: true } } },
    })
    const returnQtyByOwner = openReturnQtyByOwner(openReturns)

    erpItems = rows.map((r) => {
      const prod = prodMap.get(Number(r.productId))
      const metaKey = `${r.sku}::${r.warehouseCode}`
      const inbound = inboundMeta.bySkuWh.get(metaKey)
      const locEntries = [...(locationMapBySkuWh.get(metaKey)?.entries() || [])].sort(([a], [b]) => a.localeCompare(b))
      const locationCodes = locEntries.map(([locCode]) => locCode).join('; ')
      const locationSummary = locEntries.map(([locCode, qty]) => `${locCode}(${qty})`).join('; ')
      const wh = whMap.get(r.warehouseCode)
      const supplier = prod?.supplierId ? supMap.get(Number(prod.supplierId)) : undefined
      const pricing = priceMap.get(r.sku)
      const owner = resolveCustomerIdentity({
        sku: r.sku, productRemark: prod?.remark, customerNameByCode, defaultCustomerCode: CATALOG_CUSTOMER_CODE,
      }).customerCode
      const pipeline = pipelineMap.get(inventoryOwnerKey(owner, r.sku, r.warehouseCode)) || { inTransit: 0, pendingPutaway: 0 }
      return buildErpWarehouseInventoryRow({
        id: Number(r.id),
        sku: r.sku,
        productId: Number(r.productId),
        productName: prod?.productName || '',
        spec: prod?.spec || '',
        category: prod?.category || '',
        spu: prod?.spu || '',
        barcode: prod?.barcode || '',
        productRemark: prod?.remark,
        rawWarehouseCode: r.warehouseCode,
        warehouseName: wh?.warehouseName || JHB_WAREHOUSE_NAME,
        available: r.availableQty,
        locked: r.lockedQty,
        total: r.totalQty,
        inTransit: pipeline.inTransit,
        pendingPutaway: pipeline.pendingPutaway,
        returnQty: returnQtyByOwner.get(inventoryOwnerKey(owner, r.sku, r.warehouseCode)) ?? 0,
        fallbackSupplierCode: supplier?.supplierCode,
        fallbackSupplierName: supplier?.supplierName,
        customerNameByCode,
        defaultCustomerCode: CATALOG_CUSTOMER_CODE,
        finalPrice: pricing?.finalPrice != null ? Number(pricing.finalPrice) : null,
        lastInboundDate: inbound?.lastPutawayAt
          ? inbound.lastPutawayAt.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })
          : '',
        referenceNo: inbound?.lastInboundNo || '',
        inboundNo: inbound?.lastInboundNo || '',
        putawayQty: inbound?.totalPutawayQty ?? 0,
        locationCodes,
        locationSummary,
        sortKey: Number(r.id),
      })
    }).filter((row) => !customerKeyword || [row.customerCode, row.customerName].some(
      (value) => value.toUpperCase().includes(customerKeyword),
    ))
    }
    }

    const mergedFilters: MergedInventoryFilters = {
      customerCode: (q.customerKeyword || q.supplierKeyword)?.trim(),
      skuCodes: q.skuCodes,
      productCode: (q.productCode || q.keyword || '').trim() || undefined,
      exactSku: q.exactSku === '1' || q.exactSku === 'true',
      barcode: q.barcode?.trim(),
      category: q.category?.trim(),
      warehouseCodes: whList.length
        ? whList
        : q.warehouseCode && q.warehouseCode !== 'all'
          ? [q.warehouseCode]
          : undefined,
      qtyType: q.qtyType,
      qtyMin: q.qtyMin != null && q.qtyMin !== '' ? Number(q.qtyMin) : null,
      qtyMax: q.qtyMax != null && q.qtyMax !== '' ? Number(q.qtyMax) : null,
      lowStockOnly: q.lowStockOnly === 'yes',
      onlyAvailable: q.onlyAvailable === 'true' || q.onlyAvailable === '1',
      dataSource: q.dataSource === 'erp' || q.dataSource === 'oms' ? q.dataSource : 'all',
    }

    const omsCandidates = q.dataSource !== 'erp' || q.includeSourceCounts === 'true'
      ? await fetchOmsInventoryRows(this.prisma, mergedFilters)
      : []

    // Resolve existence independently of quantity filters and the selected source tab.
    // A filtered-out ERP row must not be replaced with its stale OMS mirror.
    const authoritativeStock = omsCandidates.length
      ? await this.prisma.inventory.findMany({
          where: { sku: { in: [...new Set(omsCandidates.map((row) => row.sku))] } },
          select: { sku: true, warehouseCode: true, productId: true },
        })
      : []
    const stockProducts = authoritativeStock.length
      ? await this.prisma.product.findMany({
          where: { id: { in: [...new Set(authoritativeStock.map((row) => row.productId))] } },
          select: { id: true, remark: true },
        })
      : []
    const stockProductById = new Map(stockProducts.map((row) => [String(row.id), row]))
    const omsItems = omsInventoryWithoutErpDuplicates(omsCandidates, authoritativeStock.map((row) => ({
      sku: row.sku,
      warehouseCode: row.warehouseCode,
      customerCode: resolveCustomerIdentity({
        sku: row.sku,
        productRemark: stockProductById.get(String(row.productId))?.remark,
        defaultCustomerCode: CATALOG_CUSTOMER_CODE,
      }).customerCode,
    }))).filter(row => matchesOmsInventoryQuantity(row, mergedFilters))

    const catalogItems = erpItems.filter((row) => row.customerCode === CATALOG_CUSTOMER_CODE)
    const customerItems = [...erpItems.filter((row) => row.customerCode !== CATALOG_CUSTOMER_CODE), ...omsItems]
    const allMerged = mergedFilters.dataSource === 'erp' ? catalogItems
      : mergedFilters.dataSource === 'oms' ? customerItems
        : [...catalogItems, ...customerItems]
    const { items, total } = mergePaginate(
      [allMerged],
      exportAll ? 1 : page,
      exportAll ? Math.max(allMerged.length, 1) : pageSize,
    )
    const summary = {
      available: allMerged.reduce(
        (sum, r) => sum + Number((r as { sellableQty?: number; availableQty?: number }).sellableQty ?? (r as { availableQty?: number }).availableQty ?? 0),
        0,
      ),
      total: allMerged.reduce(
        (sum, r) => sum + Number((r as { totalQty?: number }).totalQty ?? 0),
        0,
      ),
      locked: allMerged.reduce(
        (sum, r) => sum + Number((r as { lockedQty?: number; pendingOutboundQty?: number }).lockedQty ?? (r as { pendingOutboundQty?: number }).pendingOutboundQty ?? 0),
        0,
      ),
    }

    return {
      items,
      total,
      page,
      pageSize,
      summary,
      sourceCounts: {
        all: catalogItems.length + customerItems.length,
        erp: catalogItems.length,
        oms: customerItems.length,
      },
    }
  }

  async queryCatalogHoldings(q: PaginationDto & { customerKeyword?: string; productCode?: string }) {
    const { page, pageSize } = getPagination(q, 20)
    const holdings = await fetchCatalogInventoryRows(this.prisma, {
      customerCode: q.customerKeyword,
      productCode: q.productCode,
    })
    return { ...mergePaginate([holdings], page, pageSize), page, pageSize }
  }

  /**
   * SKU 查询：客户创建/维护的商品主数据（尺寸、品名等），不含海外仓实收库存。
   */
  async querySkuCatalog(
    q: PaginationDto & {
      keyword?: string
      title?: string
      skuCodes?: string
      barcode?: string
      category?: string
      brand?: string
      supplierKeyword?: string
      dataSource?: string
      includeSourceCounts?: string
      statusFilter?: string
      stockFilter?: string
      costMin?: string
      costMax?: string
      createdFrom?: string
      createdTo?: string
      updatedFrom?: string
      updatedTo?: string
    },
  ) {
    const { page, pageSize } = getPagination(q, 20)
    const statusFilter = (q.statusFilter || q.stockFilter || 'all').trim()
    const includeSourceCounts = q.includeSourceCounts === 'true'
    const includeErp = q.dataSource !== 'oms'
    const supplierKeyword = q.supplierKeyword?.trim()
    const includeOms = q.dataSource !== 'erp' && !supplierKeyword
    const title = (q.title || q.keyword || '').trim()
    const and: any[] = []

    if (statusFilter === 'active') and.push({ status: 'active' })
    else if (statusFilter === 'inactive') and.push({ status: 'inactive' })
    else if (statusFilter === 'missing_dims') {
      and.push({
        AND: [
          { OR: [{ lengthCm: null }, { widthCm: null }, { heightCm: null }] },
          { OR: [{ measuredLengthCm: null }, { measuredWidthCm: null }, { measuredHeightCm: null }] },
        ],
      })
    } else if (statusFilter === 'pending') and.push({ status: 'pending' })

    if (title) {
      and.push({
        OR: [
          { productName: { contains: title } },
          { sku: { contains: title } },
          { spec: { contains: title } },
        ],
      })
    }

    const skuTokens = (q.skuCodes || '')
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (skuTokens.length === 1) {
      and.push({ sku: { contains: skuTokens[0] } })
    } else if (skuTokens.length > 1) {
      and.push({ OR: skuTokens.map((sku) => ({ sku: { contains: sku } })) })
    }

    if (q.barcode?.trim()) and.push({ barcode: { contains: q.barcode.trim() } })
    if (q.category?.trim()) and.push({ category: { contains: q.category.trim() } })
    if (q.brand?.trim()) and.push({ brand: { contains: q.brand.trim() } })

    const costMin = q.costMin != null && q.costMin !== '' ? Number(q.costMin) : null
    const costMax = q.costMax != null && q.costMax !== '' ? Number(q.costMax) : null
    if ((costMin != null && Number.isFinite(costMin)) || (costMax != null && Number.isFinite(costMax))) {
      const costRmb: { gte?: number; lte?: number } = {}
      if (costMin != null && Number.isFinite(costMin)) costRmb.gte = costMin
      if (costMax != null && Number.isFinite(costMax)) costRmb.lte = costMax
      and.push({ costRmb })
    }

    const parseDayStart = (d: string) => new Date(`${d}T00:00:00`)
    const parseDayEnd = (d: string) => new Date(`${d}T23:59:59.999`)
    if (q.createdFrom?.trim() || q.createdTo?.trim()) {
      const createdAt: { gte?: Date; lte?: Date } = {}
      if (q.createdFrom?.trim()) createdAt.gte = parseDayStart(q.createdFrom.trim())
      if (q.createdTo?.trim()) createdAt.lte = parseDayEnd(q.createdTo.trim())
      and.push({ createdAt })
    }
    if (q.updatedFrom?.trim() || q.updatedTo?.trim()) {
      const updatedAt: { gte?: Date; lte?: Date } = {}
      if (q.updatedFrom?.trim()) updatedAt.gte = parseDayStart(q.updatedFrom.trim())
      if (q.updatedTo?.trim()) updatedAt.lte = parseDayEnd(q.updatedTo.trim())
      and.push({ updatedAt })
    }

    if ((includeErp || includeSourceCounts) && supplierKeyword) {
      const suppliers = await this.prisma.supplier.findMany({
        where: {
          OR: [
            { supplierName: { contains: supplierKeyword } },
            { supplierCode: { contains: supplierKeyword } },
          ],
        },
        select: { id: true },
        take: 50,
      })
      const supplierIds = suppliers.map((s) => s.id)
      if (supplierIds.length) and.push({ supplierId: { in: supplierIds } })
      else and.push({ id: { in: [] as bigint[] } })
    }

    // 旧仓内档案若没有对应的 OMS 商品，仍需留在 SKU 查询供仓库追溯。
    // 有 OMS 商品的档案则由 oms_product 展示，避免同一 SKU 出现两行。
    const needOmsCounts = includeSourceCounts && !supplierKeyword
    const orphanRows = includeOms || needOmsCounts ? await this.prisma.$queryRaw<{ id: bigint }[]>`
      SELECT p.id FROM product p
      WHERE (p.remark LIKE '%OMS客户:%' OR p.remark LIKE '%OMS 预约入库自动建档%')
        AND p.sku NOT LIKE 'TKL-%'
        AND NOT EXISTS (
          SELECT 1 FROM oms_product o
          LEFT JOIN oms_customeraccount c ON c.id = o.customerId
          WHERE o.internalSku = p.sku
            AND COALESCE(c.code, o.customerId, '') <> 'TKL'
            AND NOT (o.inCatalog = 1 AND (o.customerId IS NULL OR o.customerId = ''))
        )
    ` : []
    const orphanWhere = { id: { in: orphanRows.map((row) => row.id) } }
    const productSources: Prisma.ProductWhereInput[] = []
    if (includeErp) productSources.push(ERP_MASTER_PRODUCT_WHERE)
    if (includeOms && orphanRows.length) productSources.push(orphanWhere)
    const where: Prisma.ProductWhereInput = {
      AND: [
        { OR: productSources },
        ...and,
      ],
    }
    const omsFilters: MergedSkuFilters = {
      title: (q.title || q.keyword || '').trim() || undefined,
      skuCodes: q.skuCodes,
      barcode: q.barcode?.trim(),
      category: q.category?.trim(),
      brand: q.brand?.trim(),
      statusFilter,
      costMin: costMin != null && Number.isFinite(costMin) ? costMin : null,
      costMax: costMax != null && Number.isFinite(costMax) ? costMax : null,
      createdFrom: q.createdFrom?.trim(),
      createdTo: q.createdTo?.trim(),
      updatedFrom: q.updatedFrom?.trim(),
      updatedTo: q.updatedTo?.trim(),
    }

    const [selectedProductTotal, allOmsItems, erpSourceTotal, orphanTotal, omsProductCount] = await Promise.all([
      !includeSourceCounts && productSources.length ? this.prisma.product.count({ where }) : 0,
      includeOms ? fetchOmsProductRows(this.prisma, omsFilters) : [],
      includeSourceCounts ? this.prisma.product.count({ where: { AND: [ERP_MASTER_PRODUCT_WHERE, ...and] } }) : 0,
      needOmsCounts && orphanRows.length ? this.prisma.product.count({ where: { AND: [orphanWhere, ...and] } }) : 0,
      needOmsCounts && !includeOms ? countOmsProductRows(this.prisma, omsFilters) : 0,
    ])
    const productTableTotal = includeSourceCounts
      ? (includeErp ? erpSourceTotal : 0) + (includeOms ? orphanTotal : 0)
      : selectedProductTotal
    const omsSourceTotal = orphanTotal + allOmsItems.length + omsProductCount

    // 先分页读取 product（含历史仓内档案），再补充 oms_product 中的客户商品。
    const pageStart = (page - 1) * pageSize
    const erpSkip = Math.min(pageStart, productTableTotal)
    const erpTake = Math.max(0, Math.min(pageSize, productTableTotal - erpSkip))
    const products = erpTake
      ? await this.prisma.product.findMany({
          where,
          orderBy: [{ sku: 'asc' }, { updatedAt: 'desc' }],
          skip: erpSkip,
          take: erpTake,
        })
      : []

    const skus = products.map((p) => p.sku)
    const supplierIds = [...new Set(products.map((p) => p.supplierId).filter(Boolean))] as bigint[]
    const developerIds = [...new Set(products.map((p) => p.developerId).filter(Boolean))] as bigint[]

    const [suppliers, developers, pricingRows] = await Promise.all([
      supplierIds.length
        ? this.prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, supplierCode: true, supplierName: true } })
        : [],
      developerIds.length
        ? this.prisma.sysUser.findMany({ where: { id: { in: developerIds } }, select: { id: true, realName: true, username: true } })
        : [],
      skus.length
        ? this.prisma.productPricing.findMany({
            where: { sku: { in: skus } },
            select: { sku: true, visibleOnOms: true, orderableOnOms: true, finalPrice: true },
          })
        : [],
    ])

    const supMap = new Map(suppliers.map((s) => [Number(s.id), s] as [number, typeof s]))
    const devMap = new Map(developers.map((d) => [Number(d.id), d] as [number, typeof d]))
    const pricingMap = new Map(pricingRows.map((p) => [p.sku, p] as [string, typeof p]))
    const orphanIds = new Set(orphanRows.map((row) => row.id))
    const customerCodes = [...new Set(products.filter((product) => orphanIds.has(product.id)).map((product) =>
      parseOmsCustomerCodeFromRemark(product.remark) || deriveCustomerCodeFromInternalSku(product.sku),
    ).filter(Boolean))]
    const customers = customerCodes.length
      ? await this.prisma.customer.findMany({
          where: { customerCode: { in: customerCodes } },
          select: { customerCode: true, customerName: true },
        })
      : []
    const customerNameByCode = new Map(customers.map((customer) => [customer.customerCode.toUpperCase(), customer.customerName]))

    const statusLabel = (s: string) => {
      if (s === 'active') return '正式产品'
      if (s === 'inactive') return '停用产品'
      if (s === 'pending') return '待完善'
      return s
    }

    const erpItems = products.map((p) => {
      const supplier = p.supplierId ? supMap.get(Number(p.supplierId)) : undefined
      const developer = p.developerId ? devMap.get(Number(p.developerId)) : undefined
      const isOms = orphanIds.has(p.id)
      const pricing = pricingMap.get(p.sku)
      const dims = {
        lengthCm: numDim(p.lengthCm),
        widthCm: numDim(p.widthCm),
        heightCm: numDim(p.heightCm),
        measuredLengthCm: numDim(p.measuredLengthCm),
        measuredWidthCm: numDim(p.measuredWidthCm),
        measuredHeightCm: numDim(p.measuredHeightCm),
      }
      const billing = resolveBillingDimensions(dims)
      const hasCustomerDims = dims.lengthCm != null && dims.widthCm != null && dims.heightCm != null
      const hasMeasuredDims =
        dims.measuredLengthCm != null && dims.measuredWidthCm != null && dims.measuredHeightCm != null
      const wt = numDim(p.weightKg)
      const customer = resolveCustomerIdentity({
        sku: p.sku,
        customerCode: isOms ? undefined : CATALOG_CUSTOMER_CODE,
        productRemark: isOms ? p.remark : null,
        customerNameByCode: isOms ? customerNameByCode : undefined,
      })

      let salesStatus = '未上架'
      if (pricing?.orderableOnOms) salesStatus = '允许销售'
      else if (pricing?.visibleOnOms) salesStatus = '仅展示'

      return finalizeInventoryRow({
        id: Number(p.id),
        erpProductId: Number(p.id),
        sku: p.sku,
        spu: p.spu || '',
        productName: p.productName,
        spec: p.spec || '',
        category: p.category || '',
        brand: p.brand || '',
        barcode: p.barcode || '',
        ...dims,
        weightKg: wt,
        costRmb: p.costRmb != null ? Number(p.costRmb) : null,
        status: p.status,
        statusLabel: statusLabel(p.status),
        syncStatus: isOms ? null : p.syncStatus || 'pending',
        receiptFlag: hasMeasuredDims ? '已测量' : hasCustomerDims ? '客户申报' : '新产品',
        hasDimensions: billing.source !== 'none',
        customerCode: customer.customerCode,
        customerSku: customer.customerSku,
        customerName: customer.customerName,
        supplierName: isOms ? '' : supplier?.supplierName || '',
        developerName: developer?.realName || '',
        salesStatus,
        orderableOnOms: Boolean(pricing?.orderableOnOms),
        visibleOnOms: Boolean(pricing?.visibleOnOms),
        finalPrice: pricing?.finalPrice != null ? Number(pricing.finalPrice) : null,
        remark: p.remark || '',
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        measuredAt: p.measuredAt,
        customerDimLabel: formatDimLabel(dims.lengthCm, dims.widthCm, dims.heightCm),
        measuredDimLabel: formatDimLabel(dims.measuredLengthCm, dims.measuredWidthCm, dims.measuredHeightCm),
        billingDimLabel: formatDimLabel(billing.lengthCm, billing.widthCm, billing.heightCm),
        billingDimSource: billing.source,
        dimLabel: formatDimLabel(billing.lengthCm, billing.widthCm, billing.heightCm),
        weightLabel: wt != null ? wt.toFixed(3) : '',
        dataSource: isOms ? 'oms' : 'erp',
        dataSourceLabel: isOms
          ? 'OMS·仓内档案'
          : 'ERP·货盘/主数据',
        editable: true,
        sortKey: p.updatedAt.getTime(),
      })
    })

    const omsStart = Math.max(0, pageStart - productTableTotal)
    const omsTake = Math.max(0, pageSize - erpItems.length)
    const omsItems = omsTake ? allOmsItems.slice(omsStart, omsStart + omsTake) : []
    const items = [...erpItems, ...omsItems]
    const total = productTableTotal + allOmsItems.length

    // OMS 商品仍可能有仓内作业档案（实测尺寸/库存关联）；只用于补充
    // SKU 查询，不作为第二条 ERP 商品主数据展示。
    const omsSkus = omsItems.map((row) => String(row.sku || '')).filter(Boolean)
    const omsWarehouseProducts = omsSkus.length
      ? await this.prisma.product.findMany({
          where: { AND: [OMS_MANAGED_PRODUCT_WHERE, { sku: { in: omsSkus } }] },
        })
      : []
    const erpProductBySku = new Map([...products, ...omsWarehouseProducts].map((p) => [p.sku, p] as const))

    const allSkus = [...new Set(items.map((r) => String(r.sku || '')).filter(Boolean))]
    const invFlags = await this.loadSkuInventoryFlags(allSkus)

    const enriched = items.map((row) => {
      const r = row as Record<string, unknown>
      const sku = String(r.sku || '')
      const erpProd = erpProductBySku.get(sku)
      const hasInventory = invFlags.get(sku) ?? false
      const measuredLengthCm = numDim(erpProd?.measuredLengthCm ?? r.measuredLengthCm)
      const measuredWidthCm = numDim(erpProd?.measuredWidthCm ?? r.measuredWidthCm)
      const measuredHeightCm = numDim(erpProd?.measuredHeightCm ?? r.measuredHeightCm)
      const lengthCm = numDim(r.lengthCm)
      const widthCm = numDim(r.widthCm)
      const heightCm = numDim(r.heightCm)
      const billing = resolveBillingDimensions({
        lengthCm,
        widthCm,
        heightCm,
        measuredLengthCm,
        measuredWidthCm,
        measuredHeightCm,
      })
      const customerDimLabel = formatDimLabel(lengthCm, widthCm, heightCm)
      const measuredDimLabel = formatDimLabel(measuredLengthCm, measuredWidthCm, measuredHeightCm)
      const billingDimLabel = formatDimLabel(billing.lengthCm, billing.widthCm, billing.heightCm)
      const erpProductId = r.erpProductId ?? (typeof r.id === 'number' ? r.id : erpProd ? Number(erpProd.id) : null)
      return {
        ...r,
        erpProductId,
        ...(r.dataSource === 'oms' ? {
          salesStatus: null,
          orderableOnOms: null,
          visibleOnOms: null,
          operationStatus: r.operationStatus || r.status,
          operationStatusLabel: r.operationStatusLabel || skuOperationStatusLabel(String(r.status || '')),
        } : {}),
        measuredLengthCm,
        measuredWidthCm,
        measuredHeightCm,
        measuredAt: erpProd?.measuredAt ?? r.measuredAt ?? null,
        customerDimLabel: r.customerDimLabel || customerDimLabel,
        measuredDimLabel: r.measuredDimLabel || measuredDimLabel,
        billingDimLabel: r.billingDimLabel || billingDimLabel,
        billingDimSource: r.billingDimSource || billing.source,
        dimLabel: billingDimLabel || customerDimLabel,
        hasInventory,
        editMode: hasInventory ? 'measured_only' : 'full',
        editable: Boolean(erpProductId),
      }
    })

    return {
      items: enriched, total, page, pageSize,
      ...(includeSourceCounts ? { sourceCounts: { all: erpSourceTotal + omsSourceTotal, erp: erpSourceTotal, oms: omsSourceTotal } } : {}),
    }
  }

  skuHistory(sku: string, { page, pageSize }: PaginationDto) {
    return this.opLog.list({ page, pageSize, module: 'product', targetType: 'product', targetId: sku }, { includeIpAddress: true })
  }

  async updateSkuCatalogItem(id: number, body: Record<string, unknown>, operatorId?: number, ipAddress?: string) {
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM product WHERE id = ${BigInt(id)} FOR UPDATE`

      const product = await tx.product.findUnique({ where: { id: BigInt(id) } })
      if (!product) throw new NotFoundException('产品不存在')

      const hasInventory = await this.skuHasInventory(product.sku, tx)
      const parsePosNum = (v: unknown, label: string) => {
        if (v == null || v === '') return null
        const n = Number(v)
        if (!Number.isFinite(n) || n <= 0) throw new BadRequestException(`${label} 须为大于 0 的数字`)
        return n
      }

      const data: Record<string, unknown> = {}
      const lockedFields = ['productName', 'spec', 'barcode', 'brand', 'category', 'weightKg', 'lengthCm', 'widthCm', 'heightCm', 'costRmb', 'status', 'spu']

      if (hasInventory) {
        for (const k of lockedFields) {
          if (body[k] !== undefined) throw new BadRequestException('该 SKU 已有库存，仅可修改仓库实测长宽高')
        }
        if (body.measuredLengthCm !== undefined) data.measuredLengthCm = parsePosNum(body.measuredLengthCm, '实测长')
        if (body.measuredWidthCm !== undefined) data.measuredWidthCm = parsePosNum(body.measuredWidthCm, '实测宽')
        if (body.measuredHeightCm !== undefined) data.measuredHeightCm = parsePosNum(body.measuredHeightCm, '实测高')
        if (Object.keys(data).length) data.measuredAt = new Date()
      } else {
        if (body.productName !== undefined) {
          const name = String(body.productName).trim()
          if (!name) throw new BadRequestException('商品名不能为空')
          data.productName = name
        }
        if (body.spec !== undefined) data.spec = String(body.spec).trim()
        if (body.barcode !== undefined) data.barcode = String(body.barcode).trim()
        if (body.brand !== undefined) data.brand = String(body.brand).trim()
        if (body.category !== undefined) data.category = String(body.category).trim()
        if (body.spu !== undefined) data.spu = String(body.spu).trim()
        if (body.weightKg !== undefined) {
          const w = Number(body.weightKg)
          if (!Number.isFinite(w) || w < 0) throw new BadRequestException('重量无效')
          data.weightKg = w
        }
        if (body.costRmb !== undefined) {
          const c = Number(body.costRmb)
          if (!Number.isFinite(c) || c < 0) throw new BadRequestException('申报成本无效')
          data.costRmb = c
        }
        if (body.lengthCm !== undefined) data.lengthCm = parsePosNum(body.lengthCm, '客户申报长')
        if (body.widthCm !== undefined) data.widthCm = parsePosNum(body.widthCm, '客户申报宽')
        if (body.heightCm !== undefined) data.heightCm = parsePosNum(body.heightCm, '客户申报高')
        if (body.measuredLengthCm !== undefined) data.measuredLengthCm = parsePosNum(body.measuredLengthCm, '实测长')
        if (body.measuredWidthCm !== undefined) data.measuredWidthCm = parsePosNum(body.measuredWidthCm, '实测宽')
        if (body.measuredHeightCm !== undefined) data.measuredHeightCm = parsePosNum(body.measuredHeightCm, '实测高')
        if (
          body.measuredLengthCm !== undefined
          || body.measuredWidthCm !== undefined
          || body.measuredHeightCm !== undefined
        ) {
          data.measuredAt = new Date()
        }
      }

      if (!Object.keys(data).length) throw new BadRequestException('没有可更新的字段')

      const updated = await tx.product.update({
        where: { id: BigInt(id) },
        data,
      })

      const changes: Record<string, { from: string | null; to: string | null }> = {}
      for (const key of Object.keys(data) as Array<keyof typeof product>) {
        if (key === 'measuredAt') continue
        const from = product[key]?.toString() ?? null
        const to = updated[key]?.toString() ?? null
        if (from !== to) changes[key] = { from, to }
      }
      if (Object.keys(changes).length) {
        await this.opLog.log({
          operatorId,
          ipAddress,
          module: 'product',
          action: 'sku_catalog_update',
          targetType: 'product',
          targetId: updated.sku,
          detail: { hasInventory, editMode: hasInventory ? 'measured_only' : 'full', changes },
        }, tx)
      }

      const invFlags = await this.loadSkuInventoryFlags([updated.sku], tx)
      const billing = resolveBillingDimensions({
        lengthCm: numDim(updated.lengthCm),
        widthCm: numDim(updated.widthCm),
        heightCm: numDim(updated.heightCm),
        measuredLengthCm: numDim(updated.measuredLengthCm),
        measuredWidthCm: numDim(updated.measuredWidthCm),
        measuredHeightCm: numDim(updated.measuredHeightCm),
      })

      return {
        id: Number(updated.id),
        erpProductId: Number(updated.id),
        sku: updated.sku,
        productName: updated.productName,
        spec: updated.spec || '',
        barcode: updated.barcode || '',
        brand: updated.brand || '',
        category: updated.category || '',
        spu: updated.spu || '',
        weightKg: numDim(updated.weightKg),
        costRmb: updated.costRmb != null ? Number(updated.costRmb) : null,
        lengthCm: numDim(updated.lengthCm),
        widthCm: numDim(updated.widthCm),
        heightCm: numDim(updated.heightCm),
        measuredLengthCm: numDim(updated.measuredLengthCm),
        measuredWidthCm: numDim(updated.measuredWidthCm),
        measuredHeightCm: numDim(updated.measuredHeightCm),
        measuredAt: updated.measuredAt,
        customerDimLabel: formatDimLabel(numDim(updated.lengthCm), numDim(updated.widthCm), numDim(updated.heightCm)),
        measuredDimLabel: formatDimLabel(numDim(updated.measuredLengthCm), numDim(updated.measuredWidthCm), numDim(updated.measuredHeightCm)),
        billingDimLabel: formatDimLabel(billing.lengthCm, billing.widthCm, billing.heightCm),
        billingDimSource: billing.source,
        hasInventory: invFlags.get(updated.sku) ?? false,
        editMode: invFlags.get(updated.sku) ? 'measured_only' : 'full',
        editable: true,
        dataSource: 'erp',
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  }

  private async skuHasInventory(sku: string, db: Tx = this.prisma): Promise<boolean> {
    const flags = await this.loadSkuInventoryFlags([sku], db)
    return flags.get(sku) ?? false
  }

  private async loadSkuInventoryFlags(skus: string[], db: Tx = this.prisma): Promise<Map<string, boolean>> {
    const map = new Map<string, boolean>()
    const unique = [...new Set(skus.filter(Boolean))]
    if (!unique.length) return map

    const erpInv = await db.inventory.findMany({
      where: { sku: { in: unique } },
      select: { sku: true, totalQty: true, availableQty: true, lockedQty: true },
    })
    for (const r of erpInv) {
      const qty = Math.max(Number(r.totalQty) || 0, Number(r.availableQty) || 0, Number(r.lockedQty) || 0)
      if (qty > 0) map.set(r.sku, true)
    }

    const locRows = await db.inventoryLocation.findMany({
      where: { sku: { in: unique }, qty: { gt: 0 } },
      select: { sku: true },
      distinct: ['sku'],
    })
    for (const r of locRows) map.set(r.sku, true)

    try {
      const placeholders = unique.map(() => '?').join(',')
      const omsRows = await db.$queryRawUnsafe<{ sku: string; available: unknown; locked: unknown }[]>(
        `SELECT sku, available, locked FROM oms_inventoryitem WHERE sku IN (${placeholders})`,
        ...unique,
      )
      for (const r of omsRows) {
        const qty = Number(r.available || 0) + Number(r.locked || 0)
        if (qty > 0) map.set(r.sku, true)
      }
    } catch {
      // OMS 表可能不存在
    }
    return map
  }

  /** 海外仓实收入库：来自上架记录的 SKU / 仓库维度汇总 */
  private async loadInboundReceivedMeta(warehouseCode?: string, warehouseType?: string) {
    let whCodes: string[] | undefined
    if (warehouseCode && warehouseCode !== 'all') {
      whCodes = [warehouseCode]
    } else if (warehouseType) {
      const whs = await this.prisma.warehouse.findMany({
        where: { warehouseType },
        select: { warehouseCode: true },
      })
      whCodes = whs.map((w) => w.warehouseCode)
    }

    const putaways = await this.prisma.inboundPutawayItem.findMany({
      orderBy: { putawayAt: 'desc' },
      select: {
        inboundItemId: true,
        qty: true,
        putawayAt: true,
        order: { select: { inboundNo: true, warehouseCode: true } },
      },
    })

    const itemIds = [...new Set(putaways.map((p) => p.inboundItemId))]
    const orderItems = itemIds.length
      ? await this.prisma.inboundOrderItem.findMany({
          where: { id: { in: itemIds } },
          select: { id: true, productId: true, sku: true },
        })
      : []
    const itemMap = new Map(orderItems.map((i) => [i.id, i] as [typeof i.id, typeof i]))

    const productIdSet = new Set<bigint>()
    const bySkuWh = new Map<string, { lastInboundNo: string; lastPutawayAt: Date; totalPutawayQty: number }>()

    for (const p of putaways) {
      const item = itemMap.get(p.inboundItemId)
      if (!item) continue
      const wh = p.order.warehouseCode
      if (whCodes?.length && !whCodes.includes(wh)) continue

      productIdSet.add(item.productId)
      const key = `${item.sku}::${wh}`
      const prev = bySkuWh.get(key)
      if (!prev) {
        bySkuWh.set(key, {
          lastInboundNo: p.order.inboundNo,
          lastPutawayAt: p.putawayAt,
          totalPutawayQty: p.qty,
        })
      } else {
        prev.totalPutawayQty += p.qty
      }
    }

    return {
      productIds: [...productIdSet],
      productIdSet,
      bySkuWh,
    }
  }

  /** 在途 / 待上架数量按库存归属、SKU、仓库分别计算。 */
  private async loadPipelineQtyMap(warehouseCodes: string[]) {
    const where: any = {
      status: { in: INBOUND_PIPELINE_STATUSES },
    }
    if (warehouseCodes.length) where.warehouseCode = { in: warehouseCodes }

    const orders = await this.prisma.inboundOrder.findMany({
      where,
      select: {
        warehouseCode: true,
        status: true,
        omsCustomerCode: true,
        stockSource: true,
        items: {
          select: {
            sku: true,
            expectedQty: true,
            actualQty: true,
            putawayQty: true,
          },
        },
      },
    })

    return buildInboundPipelineQtyMap(orders, (order, sku) => {
      const owner = order.stockSource === 'catalog' ? CATALOG_CUSTOMER_CODE
        : order.omsCustomerCode?.trim() || resolveCustomerIdentity({ sku, defaultCustomerCode: CATALOG_CUSTOMER_CODE }).customerCode
      return inventoryOwnerKey(owner, sku, order.warehouseCode)
    })
  }

  private async productIdsByKeyword(keyword: string): Promise<bigint[]> {
    const rows = await this.prisma.product.findMany({
      where: { productName: { contains: keyword } },
      select: { id: true },
      take: 50,
    })
    return rows.map((r) => r.id)
  }

  /** OMS货盘采购记录：独立于当前持有量，保留历史成交与已审核退回。 */
  catalogPurchases(q: CatalogPurchaseQueryDto) { return readCatalogPurchases(this.prisma,q) }

  /**
   * ERP 收回客户货盘持有：客户申购后虽可发货，控制权仍在 ERP。
   * 收回后库存回流货盘池，并同步 OMS 扣减客户锁定量（收回发货权限）。
   */
  previewCatalogReclaim(body: {customerCode: string;sku: string}, operatorId?: number) { return previewCatalogReclaim(this.prisma, body, operatorId) }

  catalogReclaimHistory(query: CatalogReclaimHistoryQueryDto, operatorId?: number) { return catalogReclaimHistory(this.prisma, query, operatorId) }

  async retryCatalogReclaimSync(id: number, operatorId?: number) {
    const result = await catalogReclaimSyncReceipt(this.prisma, id, operatorId)
    return this.deliverCatalogReclaim(result, 'ERP 核对原收回退款同步')
  }

  async reclaimCatalogHolding(
    body: CatalogReclaimDto,
    operatorId?: number,
  ) {
    const result = await reclaimCatalog(this.prisma, body, operatorId)
    return this.deliverCatalogReclaim(result, body.remark || 'ERP 收回货盘持有')
  }

  private async deliverCatalogReclaim(result: any, reason: string) {
    let syncPending = false
    try { await pushCatalogStockToOms(this.prisma, result.sku) } catch { syncPending = true }
    const sent = await notifyOms('inventory.changed', result.customerCode, {
      action: 'catalog_reclaim', sku: result.sku, quantity: result.quantity,
      remainingQty: result.remainingQty, reason, referenceNo: result.referenceNo,
    }).catch(() => false)
    if (!sent) syncPending = true
    try {
      const customer = await this.prisma.customer.findUnique({ where: { customerCode: result.customerCode } })
      if (!customer) throw new Error('退款客户待核对')
      const snapshot = await billingSourceSnapshot(this.prisma, customer)
      if (!await notifyOms('billing.changed', result.customerCode, { balance: Number(customer.balance), monthlySpent: snapshot.monthlyTotal, pendingBill: snapshot.pendingTotal,
        refunds: snapshot.refunds.map(r => ({ referenceNo:r.referenceNo, amount:r.amount, createdAt:r.createdAt, allocations:r.allocations })) })) syncPending = true
    } catch { syncPending = true }
    return { ...result, syncPending,
      ...(syncPending ? { warning: '收回与退款已保存，OMS同步待核对，请重试原收回操作，勿再次收回' }
        : result.duplicate ? { message: '原收回操作已完成，本次仅核对同步，未重复扣减持有或退款' } : {}),
    }
  }

  logs(sku: string, warehouseCode?: string) {
    const where: any = { sku }
    if (warehouseCode) where.warehouseCode = warehouseCode
    return this.prisma.inventoryLog.findMany({ where, orderBy: { id: 'desc' }, take: 100 })
  }

  stockMovements(sku: string, query: PaginationDto & { warehouseCode?: string }) {
    return readStockMovements(this.prisma, sku, query)
  }

  /** SKU 出库流水：发运扣减记录 + 关联出库单信息 */
  async outboundLogs(sku: string, warehouseCode?: string) {
    const where: any = { sku, changeType: 'outbound' }
    if (warehouseCode && warehouseCode !== 'all') where.warehouseCode = warehouseCode

    const rows = await this.prisma.inventoryLog.findMany({
      where,
      orderBy: { id: 'desc' },
      take: 200,
    })
    if (!rows.length) return []

    const outboundNos = [...new Set(rows.map((r) => r.referenceNo).filter(Boolean))] as string[]
    const operatorIds = [...new Set(rows.map((r) => r.operatorId).filter(Boolean))] as bigint[]

    const orders = outboundNos.length
      ? await this.prisma.outboundOrder.findMany({
          where: { outboundNo: { in: outboundNos } },
          include: { items: { include: { pickAllocations: { orderBy: { id: 'asc' } } } } },
        })
      : []
    const operators = operatorIds.length
      ? await this.prisma.sysUser.findMany({
          where: { id: { in: operatorIds } },
          select: { id: true, realName: true },
        })
      : []

    const customerIds = [...new Set(orders.map((o) => o.customerId).filter(Boolean))] as bigint[]
    const customers = customerIds.length
      ? await this.prisma.customer.findMany({
          where: { id: { in: customerIds } },
          select: { id: true, customerName: true },
        })
      : []
    const customerMap = new Map(customers.map((c) => [Number(c.id), c.customerName] as [number, string]))
    const orderMap = new Map(orders.map((o) => [o.outboundNo, o] as [string, typeof o]))
    const operatorMap = new Map(operators.map((u) => [Number(u.id), u.realName] as [number, string]))

    const DEST_LABEL: Record<string, string> = {
      cpt: 'CPT',
      jhb: 'JHB',
      fba: 'FBA',
      local: '本地',
    }
    const STATUS_LABEL: Record<string, string> = {
      shipped: '已发运',
      delivered: '已签收',
      cancelled: '已取消',
      packed: '已打包',
      pending_pick: '待拣货',
      picking: '拣货中',
      picked: '已拣货',
      reviewing: '复核中',
      exception: '异常',
    }

    return rows.map((r) => {
      const order = r.referenceNo ? orderMap.get(r.referenceNo) : undefined
      const line = order?.items.find((i) => i.sku === r.sku)
      const qty = Math.abs(r.changeQty)
      const locationMatch = r.remark?.match(/库位\s+(\S+)/)
      const shippedAt = order?.shippedAt || r.createdAt
      return {
        id: Number(r.id),
        sku: r.sku,
        warehouseCode: r.warehouseCode,
        outboundNo: r.referenceNo || '',
        outboundId: order ? Number(order.id) : null,
        qty: line?.pickedQty || line?.qty || qty,
        logQty: qty,
        shippedAt,
        createdAt: r.createdAt,
        customerName: order?.customerId ? customerMap.get(Number(order.customerId)) || '—' : '—',
        destType: order?.destType || '',
        destLabel: order ? DEST_LABEL[order.destType] || order.destType.toUpperCase() : '—',
        status: order?.status || '',
        statusLabel: order ? STATUS_LABEL[order.status] || order.status : '—',
        operatorName: r.operatorId ? operatorMap.get(Number(r.operatorId)) || '—' : '—',
        locationCode: line?.locationCode || locationMatch?.[1] || '',
        inboundLots: (line?.pickAllocations || [])
          .map((a) => `${a.inboundNo || a.batchNo || '期初'}×${a.qty}`)
          .join('；'),
        unitCostRmb: line?.pickAllocations?.[0]?.unitCostRmb != null
          ? Number(line.pickAllocations[0].unitCostRmb)
          : null,
        remark: r.remark || '',
        beforeQty: r.beforeQty,
        afterQty: r.afterQty,
      }
    })
  }

  async queryByLocation(q: { warehouseCode?: string; sku?: string; locationCode?: string }) {
    const where: any = {
      qty: { gt: 0 },
    }
    if (q.warehouseCode) where.warehouseCode = q.warehouseCode
    if (q.sku) where.sku = q.sku
    if (q.locationCode) where.locationCode = q.locationCode

    const rows = await this.prisma.inventoryLocation.findMany({
      where,
      orderBy: [{ warehouseCode: 'asc' }, { locationCode: 'asc' }, { sku: 'asc' }],
      take: 500,
    })

    const productIds = [...new Set(rows.map((r) => r.productId))]
    const locationIds = [...new Set(rows.map((r) => r.locationId))]
    const [products, invBoxes] = await Promise.all([
      productIds.length
        ? this.prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, productName: true } })
        : [],
      locationIds.length && this.prisma.inventoryBox
        ? this.prisma.inventoryBox.findMany({
            where: {
              locationId: { in: locationIds },
              ...(q.sku ? { sku: q.sku } : {}),
              ...(q.warehouseCode ? { warehouseCode: q.warehouseCode } : {}),
            },
            orderBy: [{ putawayAt: 'asc' }, { id: 'asc' }],
          })
        : [],
    ])
    const prodMap = new Map(products.map((p) => [Number(p.id), p.productName] as [number, string]))
    const boxesByLocSku = new Map<string, any[]>()
    for (const box of invBoxes) {
      const key = `${box.locationId.toString()}::${box.sku}::${box.inboundNo || ''}`
      const list = boxesByLocSku.get(key) || []
      list.push({
        id: Number(box.id),
        boxCode: box.boxCode,
        cartonId: Number(box.cartonId),
        inboundId: Number(box.inboundId),
        inboundNo: box.inboundNo,
        customerCode: box.customerCode,
        sku: box.sku,
        locationCode: box.locationCode,
        putawayQty: box.putawayQty,
        outboundQty: box.outboundQty,
        remainingQty: box.remainingQty,
        inventoryStatus: box.inventoryStatus,
        putawayAt: box.putawayAt,
      })
      boxesByLocSku.set(key, list)
    }

    return rows.map((r) => {
      const key = `${r.locationId.toString()}::${r.sku}::${r.inboundNo || ''}`
      const boxes = boxesByLocSku.get(key) || []
      return {
        id: Number(r.id),
        productId: Number(r.productId),
        sku: r.sku,
        productName: prodMap.get(Number(r.productId)) || '',
        warehouseCode: r.warehouseCode,
        locationId: Number(r.locationId),
        locationCode: r.locationCode,
        qty: r.qty,
        batchNo: r.batchNo,
        inboundNo: r.inboundNo,
        costRmb: r.costRmb != null ? Number(r.costRmb) : null,
        seaFreightPerUnit: r.seaFreightPerUnit != null ? Number(r.seaFreightPerUnit) : null,
        domesticFeePerUnit: r.domesticFeePerUnit != null ? Number(r.domesticFeePerUnit) : null,
        unitCostRmb: r.unitCostRmb != null ? Number(r.unitCostRmb) : null,
        receivedAt: r.receivedAt,
        updatedAt: r.updatedAt,
        boxCount: boxes.length,
        boxes,
      }
    })
  }

  /** 按箱库存追踪与永久历史查询（包含已清空/历史归档箱） */
  async queryBoxes(
    q: PaginationDto & {
      boxCode?: string
      sku?: string
      locationCode?: string
      warehouseCode?: string
      customerCode?: string
      inboundNo?: string
      inventoryStatus?: string
      includeEmpty?: string
      keyword?: string
    },
  ) {
    const { page, pageSize } = getPagination(q)
    const where: any = {}
    if (q.boxCode?.trim()) where.boxCode = { contains: q.boxCode.trim().toUpperCase() }
    if (q.sku?.trim()) where.sku = { contains: q.sku.trim() }
    if (q.locationCode?.trim()) where.locationCode = { contains: q.locationCode.trim().toUpperCase() }
    if (q.warehouseCode?.trim() && q.warehouseCode !== 'all') where.warehouseCode = q.warehouseCode.trim()
    if (q.customerCode?.trim()) where.customerCode = { contains: q.customerCode.trim() }
    if (q.inboundNo?.trim()) where.inboundNo = { contains: q.inboundNo.trim() }
    if (q.inventoryStatus?.trim() && q.inventoryStatus !== 'all') {
      where.inventoryStatus = q.inventoryStatus.trim()
    } else if (q.includeEmpty === 'false' || q.includeEmpty === '0') {
      where.remainingQty = { gt: 0 }
    }
    if (q.keyword?.trim()) {
      const kw = q.keyword.trim()
      where.OR = [
        { boxCode: { contains: kw.toUpperCase() } },
        { sku: { contains: kw } },
        { locationCode: { contains: kw.toUpperCase() } },
        { inboundNo: { contains: kw } },
        { customerCode: { contains: kw } },
      ]
    }
    const [rows, total] = await Promise.all([
      this.prisma.inventoryBox.findMany({
        where,
        orderBy: [{ putawayAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.inventoryBox.count({ where }),
    ])
    const productIds = [...new Set(rows.map((r) => r.productId))]
    const products = productIds.length
      ? await this.prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, productName: true } })
      : []
    const prodMap = new Map(products.map((p) => [Number(p.id), p.productName] as [number, string]))
    return {
      items: rows.map((b) => ({
        id: Number(b.id),
        boxCode: b.boxCode,
        cartonId: Number(b.cartonId),
        inboundId: Number(b.inboundId),
        inboundNo: b.inboundNo,
        customerCode: b.customerCode,
        warehouseCode: b.warehouseCode,
        locationId: Number(b.locationId),
        locationCode: b.locationCode,
        productId: Number(b.productId),
        sku: b.sku,
        productName: prodMap.get(Number(b.productId)) || '',
        putawayQty: b.putawayQty,
        outboundQty: b.outboundQty,
        remainingQty: b.remainingQty,
        inventoryStatus: b.inventoryStatus,
        putawayAt: b.putawayAt,
        updatedAt: b.updatedAt,
      })),
      total,
      page,
      pageSize,
    }
  }

  private applyWarehouseQtyDelta(
    tx: Tx,
    productId: bigint,
    sku: string,
    warehouseCode: string,
    diff: number,
    operatorId: number | undefined,
    meta: { changeType: string; remark?: string; referenceNo?: string },
  ) {
    return this.inventoryMutation.applyWarehouseQtyDelta(tx, {
      productId,
      sku,
      warehouseCode,
      diff,
      operatorId,
      ...meta,
    })
  }

  private formatCustomerRemark(customerCode: string, remark?: string) {
    const code = customerCode.trim()
    const base = `[客户:${code}]`
    const extra = remark?.trim()
    return extra ? `${base} ${extra}` : base
  }

  private async assertActiveCustomer(customerCode: string, db: Tx = this.prisma) {
    const code = customerCode.trim()
    if (!code) throw new BadRequestException('请填写客户代码')
    const customer = await db.customer.findUnique({ where: { customerCode: code } })
    if (!customer) throw new NotFoundException(`客户代码 ${code} 不存在`)
    if (customer.status !== 1) throw new BadRequestException(`客户 ${code} 已停用`)
    return customer
  }

  private async resolveProductForCustomer(customerCode: string, skuInput: string, db: Tx = this.prisma) {
    const input = skuInput.trim()
    if (!input) throw new BadRequestException('SKU 不能为空')

    let product = await db.product.findFirst({ where: { sku: input } })
    if (product) return product

    const prefixed = buildInternalSku(customerCode, input)
    product = await db.product.findFirst({ where: { sku: prefixed } })
    if (product) return product

    const code = customerCode.trim().toUpperCase()
    if (input.toUpperCase().startsWith(`${code}-`)) {
      product = await db.product.findFirst({ where: { sku: input } })
      if (product) return product
    }

    throw new NotFoundException(`客户 ${customerCode} 下未找到 SKU ${input}`)
  }

  private inventoryTransaction<T>(work: (tx: Tx) => Promise<T>, existing?: Tx): Promise<T> {
    return existing ? work(existing) : this.prisma.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  }

  async applyLocationChange(
    body: {
      clientRequestId?: string
      batchRequestId?: string
      customerCode: string
      sku: string
      warehouseCode: string
      fromLocationCode?: string
      toLocationCode: string
      qty: number
      remark?: string
    },
    operatorId?: number,
  ) {
    const clientRequestId = String(body.clientRequestId || '').trim()
    if (clientRequestId && (!operatorId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientRequestId))) throw new BadRequestException('库存变更原请求标识无效')
    const requestFingerprint = createHash('sha256').update(JSON.stringify({ customerCode: body.customerCode?.trim(), sku: body.sku?.trim(), warehouseCode: body.warehouseCode?.trim(), fromLocationCode: body.fromLocationCode?.trim() || '', toLocationCode: body.toLocationCode?.trim(), qty: body.qty, remark: body.remark?.trim() || '' })).digest('hex')
    return this.inventoryTransaction(async tx => {
      if (clientRequestId) {
        await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId!)} FOR UPDATE`
        const receipt = await tx.operationLog.findFirst({ where: { module: 'inventory', action: 'location_change_request', operatorId: BigInt(operatorId!), detail: { path: '$.clientRequestId', equals: clientRequestId } }, orderBy: { id: 'desc' } })
        if (receipt) {
          const detail = receipt.detail as any
          if (detail.requestFingerprint !== requestFingerprint || !detail.result) throw new ConflictException('原库存变更内容不同，请核对原请求后继续')
          return { ...detail.result, duplicate: true }
        }
      }
      if (body.batchRequestId) {
        const closed = await tx.operationLog.findFirst({ where: { module: 'inventory', action: 'location_batch_closed', operatorId: BigInt(operatorId!), detail: { path: '$.clientRequestId', equals: body.batchRequestId } }, orderBy: { id: 'desc' } })
        if (closed) throw new ConflictException('原批次已结束，本行未再执行，请按核对结果修正未成功行后新建批次')
      }
      const result = await (async () => {
    const customerCode = body.customerCode?.trim()
    if (!customerCode) throw new BadRequestException('请填写客户代码')
    await this.assertActiveCustomer(customerCode, tx)

    const warehouseCode = body.warehouseCode?.trim()
    const toLocationCode = body.toLocationCode?.trim()
    const fromLocationCode = body.fromLocationCode?.trim() || ''
    const qty = Number(body.qty)

    if (!warehouseCode || !toLocationCode) throw new BadRequestException('仓库与目标库位不能为空')
    if (!Number.isFinite(qty) || qty < 0 || !Number.isInteger(qty)) {
      throw new BadRequestException('数量须为非负整数')
    }

    const product = await this.resolveProductForCustomer(customerCode, body.sku, tx)
    await tx.$queryRaw`SELECT id FROM product WHERE id = ${product.id} FOR UPDATE`
    const remark = this.formatCustomerRemark(customerCode, body.remark)

    if (fromLocationCode && fromLocationCode !== toLocationCode) {
      const source = await tx.inventoryLocation.findFirst({
        where: { productId: product.id, warehouseCode, locationCode: fromLocationCode },
      })
      if (!source) throw new NotFoundException(`原库位 ${fromLocationCode} 无 SKU ${product.sku} 库存`)
      return this.updateLocationLine(Number(source.id), {
        qty,
        locationCode: toLocationCode,
        remark,
        customerCode,
      }, operatorId, tx)
    }

    const target = await tx.inventoryLocation.findFirst({
      where: { productId: product.id, warehouseCode, locationCode: toLocationCode },
    })
    if (target) {
      return this.updateLocationLine(Number(target.id), {
        qty,
        locationCode: toLocationCode,
        remark,
        customerCode,
      }, operatorId, tx)
    }

    if (qty <= 0) throw new BadRequestException('新库位库存数量须大于 0')
    return this.addLocationStock({
      sku: product.sku,
      warehouseCode,
      locationCode: toLocationCode,
      qty,
      remark,
      customerCode,
    }, operatorId, tx)
      })()
      if (clientRequestId) await new OperationLogService(tx as PrismaService).log({ operatorId, module: 'inventory', action: 'location_change_request', targetType: 'inventory_location', targetId: body.sku, detail: { clientRequestId, requestFingerprint, result } })
      return result
    })
  }

  async batchApplyLocationChange(
    input: { clientRequestId?: string; rows?: InventoryAdjustImportRow[]; content?: string; defaultWarehouse?: string },
    operatorId?: number,
  ) {
    let rows: InventoryAdjustImportRow[]
    let sourceLineNos: (number | undefined)[] = []
    try {
      if (input.rows?.length) rows = input.rows
      else {
        const parsed = parseInventoryAdjustCsv(String(input.content || ''), input.defaultWarehouse || 'WMS-JHB-01')
        sourceLineNos = parsed.map(row => row.sourceLineNo)
        rows = parsed.map(({ sourceLineNo: _, ...row }) => row)
      }
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '导入文件格式错误')
    }

    if (input.clientRequestId) {
      if (!operatorId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.clientRequestId)) throw new BadRequestException('批量库存变更原请求标识无效')
      const batchFingerprint = createHash('sha256').update(JSON.stringify(rows)).digest('hex')
      await this.inventoryTransaction(async tx => {
        await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId)} FOR UPDATE`
        const closed = await tx.operationLog.findFirst({ where: { module: 'inventory', action: 'location_batch_closed', operatorId: BigInt(operatorId), detail: { path: '$.clientRequestId', equals: input.clientRequestId } }, orderBy: { id: 'desc' } })
        if (closed) throw new ConflictException('原批次已结束，请核对结束回执后处理未成功行')
        const existing = await tx.operationLog.findFirst({ where: { module: 'inventory', action: 'location_batch_request', operatorId: BigInt(operatorId), detail: { path: '$.clientRequestId', equals: input.clientRequestId } }, orderBy: { id: 'desc' } })
        if (existing) {
          if ((existing.detail as any)?.batchFingerprint !== batchFingerprint) throw new ConflictException('原批量库存变更内容不同，请继续原批次，勿更改、追加或重排行后重试')
        } else {
          await new OperationLogService(tx as PrismaService).log({ operatorId, module: 'inventory', action: 'location_batch_request', targetType: 'inventory_batch', targetId: input.clientRequestId, detail: { clientRequestId: input.clientRequestId, batchFingerprint, rowCount: rows.length } })
        }
      })
    }

    const results: Array<{ line: number; ok: boolean; sku?: string; field?: string; error?: string }> = []
    let ok = 0
    let fail = 0

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const line = sourceLineNos[i] ?? i + 2
      if (row.qty == null || (typeof row.qty === 'string' && !String(row.qty).trim())) {
        results.push({ line, ok: false, sku: row.sku, field: '数量', error: '不能为空；零库存请填写 0' })
        fail++
        continue
      }
      try {
        let clientRequestId: string | undefined
        if (input.clientRequestId) {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.clientRequestId)) throw new BadRequestException('批量库存变更原请求标识无效')
          const h = createHash('sha256').update(input.clientRequestId + ':' + i).digest('hex')
          clientRequestId = `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`
        }
        await this.applyLocationChange({ ...row, clientRequestId, batchRequestId: input.clientRequestId }, operatorId)
        results.push({ line, ok: true, sku: row.sku })
        ok++
      } catch (err) {
        const message = userFacingError(err, undefined, '本行库存变更未确认完成，请核对原批次后继续')
        results.push({ line, ok: false, sku: row.sku, error: message })
        fail++
      }
    }

    return { ok, fail, total: rows.length, results }
  }

  async closeLocationChangeBatch(input: { clientRequestId: string; rows: InventoryAdjustImportRow[] }, operatorId: number) {
    if (!operatorId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.clientRequestId || '') || !Array.isArray(input.rows) || !input.rows.length) throw new BadRequestException('结束原批次需要完整原请求标识和原明细')
    const batchFingerprint = createHash('sha256').update(JSON.stringify(input.rows)).digest('hex')
    return this.inventoryTransaction(async tx => {
      await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId)} FOR UPDATE`
      const where = (action: string) => ({ module: 'inventory', action, operatorId: BigInt(operatorId), detail: { path: '$.clientRequestId', equals: input.clientRequestId } })
      const closed = await tx.operationLog.findFirst({ where: where('location_batch_closed'), orderBy: { id: 'desc' } })
      if (closed) {
        const detail = closed.detail as any
        if (detail.batchFingerprint !== batchFingerprint) throw new ConflictException('结束请求与原批次内容不同，请核对原明细')
        return detail.result
      }
      const manifest = await tx.operationLog.findFirst({ where: where('location_batch_request'), orderBy: { id: 'desc' } })
      if (manifest && (manifest.detail as any)?.batchFingerprint !== batchFingerprint) throw new ConflictException('结束请求与原批次内容不同，请核对原明细')
      const appliedIndices: number[] = [], unappliedIndices: number[] = []
      for (let index = 0; index < input.rows.length; index++) {
        const h = createHash('sha256').update(input.clientRequestId + ':' + index).digest('hex')
        const rowRequest = `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`
        const receipt = await tx.operationLog.findFirst({ where: { module: 'inventory', action: 'location_change_request', operatorId: BigInt(operatorId), detail: { path: '$.clientRequestId', equals: rowRequest } }, orderBy: { id: 'desc' } })
        if (receipt) appliedIndices.push(index); else unappliedIndices.push(index)
      }
      const result = { status: 'closed', clientRequestId: input.clientRequestId, appliedIndices, unappliedIndices, total: input.rows.length }
      await new OperationLogService(tx as PrismaService).log({ operatorId, module: 'inventory', action: 'location_batch_closed', targetType: 'inventory_batch', targetId: input.clientRequestId, detail: { clientRequestId: input.clientRequestId, batchFingerprint, result } })
      return result
    })
  }

  async updateLocationLine(
    id: number,
    body: { clientRequestId?: string; qty?: number; locationCode?: string; remark?: string; customerCode?: string },
    operatorId?: number,
    existing?: Tx,
  ) {
    const clientRequestId = String(body.clientRequestId || '').trim()
    if (clientRequestId && (!operatorId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientRequestId))) throw new BadRequestException('库存调整原请求标识无效，请核对原操作')
    const requestFingerprint = createHash('sha256').update(JSON.stringify({ id, qty: body.qty ?? null, locationCode: body.locationCode?.trim() || null, customerCode: body.customerCode?.trim() || null, remark: body.remark?.trim() || null })).digest('hex')
    return this.inventoryTransaction(async tx => {
      if (clientRequestId) {
        await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId!)} FOR UPDATE`
        const receipt = await tx.operationLog.findFirst({ where: { module: 'inventory', action: 'location_adjust_request', operatorId: BigInt(operatorId!), detail: { path: '$.clientRequestId', equals: clientRequestId } }, orderBy: { id: 'desc' } })
        if (receipt) {
          const detail = receipt.detail as any
          if (detail.requestFingerprint !== requestFingerprint || !detail.result) throw new ConflictException('原库存调整请求内容不同，请核对原请求，勿修改后重复提交')
          return { ...detail.result, duplicate: true }
        }
      }
      const finalResult = await (async () => {
      const initial = await tx.inventoryLocation.findUnique({ where: { id: BigInt(id) } })
      if (!initial) throw new NotFoundException('库位库存不存在')
      await tx.$queryRaw`SELECT id FROM product WHERE id = ${initial.productId} FOR UPDATE`
      await tx.$queryRaw`SELECT id FROM inventory_location WHERE id = ${BigInt(id)} FOR UPDATE`

      const row = await tx.inventoryLocation.findUnique({ where: { id: BigInt(id) } })
      if (!row) throw new NotFoundException('库位库存不存在')
      if (row.qty <= 0) throw new BadRequestException('该库位库存已为空')

      const customerCode = body.customerCode?.trim()
      if (!customerCode) throw new BadRequestException('请填写客户代码')
      await this.assertActiveCustomer(customerCode, tx)

      const oldQty = row.qty
      const oldLocationCode = row.locationCode
      const newQty = body.qty != null ? Number(body.qty) : oldQty
      const newLocationCode = body.locationCode?.trim() || oldLocationCode

      if (!Number.isFinite(newQty) || newQty < 0 || !Number.isInteger(newQty)) {
        throw new BadRequestException('数量须为非负整数')
      }

      const locationChanged = newLocationCode !== oldLocationCode
      const qtyChanged = newQty !== oldQty
      if (!locationChanged && !qtyChanged) {
        return {
          id: Number(row.id),
          sku: row.sku,
          warehouseCode: row.warehouseCode,
          locationCode: row.locationCode,
          qty: row.qty,
          batchNo: row.batchNo,
          inboundNo: row.inboundNo,
        }
      }

      const refNo = `ADJ-${Date.now()}`
      const remark = this.formatCustomerRemark(customerCode, body.remark)

      const result = await (async () => {
        if (locationChanged) {
          const targetLoc = await tx.warehouseLocation.findFirst({
            where: {
              warehouseCode: row.warehouseCode,
              locationCode: newLocationCode,
              status: 'available',
            },
          })
          if (!targetLoc) throw new BadRequestException(`库位 ${newLocationCode} 不可用或不存在`)

          await tx.inventoryLocation.delete({ where: { id: row.id } })

          if (newQty > 0) {
            const existing = await tx.inventoryLocation.findFirst({
              where: {
                productId: row.productId,
                locationId: targetLoc.id,
                batchNo: row.batchNo,
              },
            })
            if (existing) {
              await tx.inventoryLocation.update({
                where: { id: existing.id },
                data: { qty: existing.qty + newQty, inboundNo: row.inboundNo ?? existing.inboundNo },
              })
            } else {
              await tx.inventoryLocation.create({
                data: {
                  productId: row.productId,
                  sku: row.sku,
                  warehouseCode: row.warehouseCode,
                  locationId: targetLoc.id,
                  locationCode: targetLoc.locationCode,
                  qty: newQty,
                  batchNo: row.batchNo,
                  inboundNo: row.inboundNo,
                  costRmb: row.costRmb,
                  seaFreightPerUnit: row.seaFreightPerUnit,
                  domesticFeePerUnit: row.domesticFeePerUnit,
                  unitCostRmb: row.unitCostRmb,
                  receivedAt: row.receivedAt,
                },
              })
            }
          }

          const whDiff = newQty - oldQty
          if (whDiff !== 0) {
            await this.applyWarehouseQtyDelta(tx, row.productId, row.sku, row.warehouseCode, whDiff, operatorId, {
              changeType: 'adjust',
              remark: remark || `移库并调整 ${oldLocationCode}(${oldQty}) → ${newLocationCode}(${newQty})`,
              referenceNo: refNo,
            })
          } else {
            const whInv = await tx.inventory.findUnique({
              where: { productId_warehouseCode: { productId: row.productId, warehouseCode: row.warehouseCode } },
            })
            await tx.inventoryLog.create({
              data: {
                productId: row.productId,
                sku: row.sku,
                warehouseCode: row.warehouseCode,
                changeType: 'move',
                changeQty: newQty,
                beforeQty: whInv?.totalQty ?? oldQty,
                afterQty: whInv?.totalQty ?? oldQty,
                referenceNo: refNo,
                operatorId: operatorId ? BigInt(operatorId) : undefined,
                remark: remark || `移库 ${oldLocationCode} → ${newLocationCode} · ${newQty} 件`,
              },
            })
          }

          return {
            id: Number(row.id),
            sku: row.sku,
            warehouseCode: row.warehouseCode,
            locationCode: newLocationCode,
            qty: newQty,
            batchNo: row.batchNo,
            inboundNo: row.inboundNo,
            moved: true,
          }
        }

        const diff = newQty - oldQty
        if (newQty === 0) {
          await tx.inventoryLocation.delete({ where: { id: row.id } })
        } else {
          await tx.inventoryLocation.update({ where: { id: row.id }, data: { qty: newQty } })
        }

        await this.applyWarehouseQtyDelta(tx, row.productId, row.sku, row.warehouseCode, diff, operatorId, {
          changeType: 'adjust',
          remark: remark || `库位 ${oldLocationCode} 数量 ${oldQty} → ${newQty}`,
          referenceNo: refNo,
        })

        return {
          id: Number(row.id),
          sku: row.sku,
          warehouseCode: row.warehouseCode,
          locationCode: oldLocationCode,
          qty: newQty,
          batchNo: row.batchNo,
          inboundNo: row.inboundNo,
        }
      })()

      await new OperationLogService(tx as PrismaService).log({
        operatorId,
        module: 'inventory',
        action: locationChanged ? 'adjust_location' : 'adjust_qty',
        targetType: 'inventory_location',
        targetId: row.sku,
        detail: {
          warehouseCode: row.warehouseCode,
          fromLocation: oldLocationCode,
          toLocation: newLocationCode,
          fromQty: oldQty,
          toQty: newQty,
          remark: body.remark,
          customerCode,
          referenceNo: refNo,
        },
      })

      return result
      })()
      if (clientRequestId) await new OperationLogService(tx as PrismaService).log({ operatorId, module: 'inventory', action: 'location_adjust_request', targetType: 'inventory_location', targetId: String(id), detail: { clientRequestId, requestFingerprint, result: finalResult } })
      return finalResult
    }, existing)
  }

  async addLocationStock(
    body: {
      sku: string
      warehouseCode: string
      locationCode: string
      qty: number
      remark?: string
      customerCode: string
    },
    operatorId?: number,
    existing?: Tx,
  ) {
    return this.inventoryTransaction(async tx => {

      const customerCode = body.customerCode?.trim()
      if (!customerCode) throw new BadRequestException('请填写客户代码')
      await this.assertActiveCustomer(customerCode, tx)

      const sku = body.sku?.trim()
      const warehouseCode = body.warehouseCode?.trim()
      const locationCode = body.locationCode?.trim()
      const qty = Number(body.qty)

      if (!sku || !warehouseCode || !locationCode) {
        throw new BadRequestException('SKU、仓库、库位不能为空')
      }
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty)) {
        throw new BadRequestException('数量须为正整数')
      }

      const product = await tx.product.findFirst({ where: { sku } })
      if (!product) throw new NotFoundException(`SKU ${sku} 不存在`)

      await tx.$queryRaw`SELECT id FROM product WHERE id = ${product.id} FOR UPDATE`
      const locCodeUpper = locationCode.toUpperCase()
      const loc = await tx.warehouseLocation.findFirst({
        where: {
          warehouseCode,
          locationCode: locCodeUpper,
          status: 'available',
        },
      }) ?? (locationCode !== locCodeUpper
        ? await tx.warehouseLocation.findFirst({
          where: { warehouseCode, locationCode, status: 'available' },
        })
        : null)
      if (!loc) throw new BadRequestException(`库位 ${locationCode} 不可用或不存在`)

      const refNo = `ADJ-${Date.now()}`
      const remark = this.formatCustomerRemark(customerCode, body.remark)

      const result = await (async () => {
        await this.inventoryMutation.addLocationStock(
          tx,
          {
            productId: product.id,
            sku,
            warehouseCode,
            locationId: loc.id,
            locationCode: loc.locationCode,
            qty,
            batchNo: refNo,
            inboundNo: null,
            costRmb: product.costRmb != null ? Number(product.costRmb) : 0,
            seaFreightPerUnit: product.seaFreightPerUnit != null ? Number(product.seaFreightPerUnit) : 0,
            domesticFeePerUnit: product.domesticFeePerUnit != null ? Number(product.domesticFeePerUnit) : 0,
          },
          {
            changeType: 'adjust',
            operatorId,
            referenceNo: refNo,
            remark: remark || `库位 ${loc.locationCode} 增加库存 +${qty}`,
          },
        )

        return {
          sku,
          warehouseCode,
          locationCode: loc.locationCode,
          qty,
          batchNo: refNo,
          inboundNo: null as string | null,
        }
      })()

      await new OperationLogService(tx as PrismaService).log({
        operatorId,
        module: 'inventory',
        action: 'add_location',
        targetType: 'inventory_location',
        targetId: sku,
        detail: {
          warehouseCode,
          locationCode: result.locationCode,
          addQty: qty,
          afterQty: result.qty,
          remark: body.remark,
          customerCode,
          referenceNo: refNo,
        },
      })

      return result
    }, existing)
  }

  /** 中转仓之间调拨可发库存（深圳 → 义乌等） */
  async transferLogistics(body: Record<string, unknown>, operatorId?: number) {
    const input = parseLogisticsTransferBody(body)
    const clientRequestId = String(body.clientRequestId || '').trim()
    if (clientRequestId && (!operatorId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientRequestId))) throw new BadRequestException('调拨原请求标识无效，请核对原操作')
    const requestFingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    return this.prisma.$transaction(async tx => {
      if (clientRequestId) {
        await tx.$queryRaw`SELECT id FROM sys_user WHERE id = ${BigInt(operatorId!)} FOR UPDATE`
        const prior = await tx.operationLog.findFirst({ where: { module: 'inventory', action: 'logistics_transfer', operatorId: BigInt(operatorId!), detail: { path: '$.clientRequestId', equals: clientRequestId } }, orderBy: { id: 'desc' } })
        if (prior) {
          const detail = prior.detail as any
          if (detail.requestFingerprint !== requestFingerprint || !detail.result) throw new ConflictException('原调拨请求内容不同，请使用原操作核对，勿修改后重复提交')
          return { ...detail.result, duplicate: true }
        }
      }
      const [fromWh, toWh] = await Promise.all([
        tx.warehouse.findUnique({ where: { warehouseCode: input.fromWarehouseCode } }),
        tx.warehouse.findUnique({ where: { warehouseCode: input.toWarehouseCode } }),
      ])
      const fromWarehouse = assertLogisticsWarehouse(fromWh, '调出')
      const toWarehouse = assertLogisticsWarehouse(toWh, '调入')

      const product = await tx.product.findFirst({ where: { sku: input.sku } })
      if (!product) throw new NotFoundException(`SKU ${input.sku} 不存在`)

      await tx.$queryRaw`SELECT id FROM product WHERE id = ${product.id} FOR UPDATE`
      const refNo = `LT-${Date.now()}`
      const remarks = transferLogRemarks(fromWarehouse.warehouseName, toWarehouse.warehouseName, input.remark)

      const result = await (async () => {
        const source = await tx.inventory.findUnique({
          where: { productId_warehouseCode: { productId: product.id, warehouseCode: fromWarehouse.warehouseCode } },
        })
        const available = source?.availableQty ?? 0
        if (!source || available < input.qty) {
          throw new BadRequestException(`可发数量不足（可发 ${available}，需调拨 ${input.qty}）`)
        }

        await this.inventoryMutation.applyWarehouseQtyDelta(tx, {
          productId: product.id,
          sku: product.sku,
          warehouseCode: fromWarehouse.warehouseCode,
          diff: -input.qty,
          operatorId,
          changeType: 'logistics_transfer',
          referenceNo: refNo,
          remark: remarks.outRemark,
        })
        await this.inventoryMutation.applyWarehouseQtyDelta(tx, {
          productId: product.id,
          sku: product.sku,
          warehouseCode: toWarehouse.warehouseCode,
          diff: input.qty,
          operatorId,
          changeType: 'logistics_transfer',
          referenceNo: refNo,
          remark: remarks.inRemark,
        })

        return {
          sku: product.sku,
          qty: input.qty,
          fromWarehouseCode: fromWarehouse.warehouseCode,
          fromWarehouseName: fromWarehouse.warehouseName,
          toWarehouseCode: toWarehouse.warehouseCode,
          toWarehouseName: toWarehouse.warehouseName,
          referenceNo: refNo,
        }
      })()

      await new OperationLogService(tx as PrismaService).log({
        operatorId,
        module: 'inventory',
        action: 'logistics_transfer',
        targetType: 'inventory',
        targetId: result.sku,
        detail: { ...result, remark: input.remark || '', clientRequestId: clientRequestId || null, requestFingerprint, result },
      })

      return result
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  }
}
