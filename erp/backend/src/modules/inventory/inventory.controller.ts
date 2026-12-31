import { CatalogPurchaseQueryDto } from './dto/catalog-purchase-query.dto'
import { CatalogReclaimDto, CatalogReclaimPreviewDto, CatalogReclaimHistoryQueryDto } from './dto/catalog-reclaim.dto'
import { Body, Controller, Get, Headers, Ip, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common'
import { InventoryService } from './inventory.service'
import { PaginationDto } from '../../common/dto/pagination.dto'
import { RequireAnyPerm, RequirePerms } from '../../common/decorators/require-perms.decorator'
import { CurrentUser } from '../../common/decorators/current-user.decorator'
import { Roles } from '../../common/decorators/roles.decorator'
import { LogisticsTransferDto } from './dto/logistics-transfer.dto'
import { auditClientIp } from '../../common/audit-client-ip.util'

@Controller('inventory')
export class InventoryController {
  constructor(private readonly service: InventoryService) {}

  @RequireAnyPerm('inventory_query.view', 'logistics_wh.view', 'outbound.view', 'outbound.create')
  @Get()
  query(
    @Query()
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
      keyword?: string
      customerKeyword?: string
      dataSource?: string
      includeSourceCounts?: string
    },
  ) {
    return this.service.query(q)
  }

  @RequireAnyPerm('inventory_query.view', 'inventory_query.detail', 'outbound.view', 'outbound.create')
  @Get('sku-query')
  skuQuery(
    @Query()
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
    return this.service.querySkuCatalog(q)
  }

  @RequirePerms('inventory_query.adjust')
  @Post('location-change/batch/close')
  closeLocationChangeBatch(@Body() body: { clientRequestId: string; rows: any[] }, @CurrentUser('userId') userId: number) {
    return this.service.closeLocationChangeBatch(body, userId)
  }

  @RequirePerms('inventory_query.adjust')
  @Patch('sku-query/:id')
  updateSkuCatalogItem(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: Record<string, unknown>,
    @CurrentUser('userId') userId: number,
    @Headers('x-erp-client-ip') forwardedIp?: string,
    @Ip() peerIp?: string,
  ) {
    return this.service.updateSkuCatalogItem(id, body, userId, auditClientIp(forwardedIp, peerIp))
  }

  @RequireAnyPerm('inventory_query.view', 'inventory_query.detail')
  @Get('sku-query/:sku/history')
  skuHistory(@Param('sku') sku: string, @Query() query: PaginationDto) {
    return this.service.skuHistory(sku, query)
  }

  @RequireAnyPerm('inventory_query.view', 'inventory_query.detail', 'outbound.view', 'outbound.create')
  @Get('by-location')
  byLocation(@Query() q: { warehouseCode?: string; sku?: string; locationCode?: string }) {
    return this.service.queryByLocation(q)
  }

  @RequireAnyPerm('inventory_query.view', 'inventory_query.detail', 'outbound.view', 'inbound.view')
  @Get('boxes')
  queryBoxes(
    @Query()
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
    return this.service.queryBoxes(q)
  }

  @RequirePerms('inventory_query.adjust')
  @Post('by-location')
  addLocationStock(
    @Body() body: {
      sku: string
      warehouseCode: string
      locationCode: string
      qty: number
      remark?: string
      customerCode: string
    },
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.addLocationStock(body, userId)
  }

  @RequirePerms('inventory_query.adjust')
  @Post('location-change')
  changeLocationStock(
    @Body() body: {
      clientRequestId?: string
      customerCode: string
      sku: string
      warehouseCode: string
      fromLocationCode?: string
      toLocationCode: string
      qty: number
      remark?: string
    },
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.applyLocationChange(body, userId)
  }

  @RequirePerms('inventory_query.adjust')
  @Post('location-change/batch')
  batchChangeLocationStock(
    @Body() body: {
      clientRequestId?: string
      rows?: Array<{
        customerCode: string
        sku: string
        warehouseCode: string
        fromLocationCode?: string
        toLocationCode: string
        qty: number
        remark?: string
      }>
      content?: string
      defaultWarehouse?: string
    },
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.batchApplyLocationChange(body, userId)
  }

  @RequirePerms('inventory_query.adjust')
  @Patch('by-location/:id')
  adjustLocation(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { clientRequestId?: string; qty?: number; locationCode?: string; remark?: string; customerCode: string },
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.updateLocationLine(id, body, userId)
  }

  @Roles('admin', 'finance')
  @RequirePerms('inventory_query.reclaim_refund')
  @Post('catalog-reclaim/preview')
  previewCatalogReclaim(@Body() body: CatalogReclaimPreviewDto, @CurrentUser('userId') userId: number) {
    return this.service.previewCatalogReclaim(body, userId)
  }

  @Roles('admin', 'finance')
  @RequirePerms('inventory_query.reclaim_refund')
  @Post('catalog-reclaim')
  reclaimCatalogHolding(
    @Body() body: CatalogReclaimDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.reclaimCatalogHolding(body, userId)
  }

  @RequirePerms('pricing.view')
  @Get('catalog-holdings')
  catalogHoldings(@Query() q: PaginationDto & { customerKeyword?: string; productCode?: string }) {
    return this.service.queryCatalogHoldings(q)
  }

  @RequireAnyPerm('pricing.view', 'inventory_query.view', 'inventory_query.detail', 'logistics_wh.view')
  @Get('catalog-purchases')
  catalogPurchases(
    @Query() q: CatalogPurchaseQueryDto,
  ) {
    return this.service.catalogPurchases(q)
  }

  @Roles('admin', 'finance')
  @RequirePerms('inventory_query.reclaim_refund')
  @Get('catalog-reclaims')
  catalogReclaimHistory(@Query() q: CatalogReclaimHistoryQueryDto, @CurrentUser('userId') userId: number) {
    return this.service.catalogReclaimHistory(q, userId)
  }

  @Roles('admin', 'finance')
  @RequirePerms('inventory_query.reclaim_refund')
  @Post('catalog-reclaims/:id/retry-sync')
  retryCatalogReclaimSync(@Param('id', ParseIntPipe) id: number, @CurrentUser('userId') userId: number) {
    return this.service.retryCatalogReclaimSync(id, userId)
  }

  @RequireAnyPerm('inventory_query.view', 'inventory_query.detail')
  @Get('logs/:sku/movements')
  stockMovements(@Param('sku') sku: string, @Query() query: PaginationDto & { warehouseCode?: string }) {
    return this.service.stockMovements(sku, query)
  }

  @RequireAnyPerm('inventory_query.view', 'inventory_query.detail', 'logistics_wh.view')
  @Get('logs/:sku/outbound')
  outboundLogs(@Param('sku') sku: string, @Query('warehouseCode') warehouseCode?: string) {
    return this.service.outboundLogs(sku, warehouseCode)
  }

  @RequireAnyPerm('inventory_query.view', 'inventory_query.detail', 'logistics_wh.view')
  @Get('logs/:sku')
  logs(@Param('sku') sku: string, @Query('warehouseCode') warehouseCode?: string) {
    return this.service.logs(sku, warehouseCode)
  }

  @RequireAnyPerm('logistics_wh.manage', 'logistics_wh.receive')
  @Post('logistics-transfer')
  transferLogistics(@Body() body: LogisticsTransferDto, @CurrentUser('userId') userId: number) {
    return this.service.transferLogistics(body as unknown as Record<string, unknown>, userId)
  }
}
