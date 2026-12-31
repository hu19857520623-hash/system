import { Body, Controller, Delete, Get, Header, Headers, Ip, Param, ParseIntPipe, Post, Put, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import { auditClientIp } from '../../common/audit-client-ip.util'
import { InboundService } from './inbound.service'
import { PaginationDto } from '../../common/dto/pagination.dto'
import { CurrentUser } from '../../common/decorators/current-user.decorator'
import { RequireAnyPerm, RequirePerms } from '../../common/decorators/require-perms.decorator'
import { OmsBridge } from '../../common/decorators/oms-bridge.decorator'
import { CancelOmsAsnDto, CreateOmsAsnDto, OmsAsnOriginalDto } from './dto/oms-asn.dto'
import { ApplyShipmentFreightDto, CreateErpShipmentDto, SaveInboundDraftDto, ShipmentFreightMutationDto, UploadInboundAttachmentDto } from './dto/erp-shipment.dto'
import { MeasureInboundDto, RecordInboundCartonsDto, ScanInboundCartonDto, ScanInboundQcDto, SubmitInboundQcDto } from './dto/inbound-receiving.dto'
import { PutawayInboundDto } from './dto/inbound-putaway.dto'
import { InboundControlDto } from './dto/inbound-control.dto'
import { EcomInboundService } from './ecom-inbound.service'
import {
  EcomConfirmCountDto,
  EcomPutawayBoxDto,
  EcomReceiveBoxDto,
  EcomReportExceptionDto,
  EcomResolveExceptionDto,
  EcomSaveCountDraftDto,
  EcomScanCountDto,
  EcomScanPutawayDto,
} from './dto/ecom-inbound.dto'

@Controller('inbound')
export class InboundController {
  constructor(
    private readonly service: InboundService,
    private readonly ecom: EcomInboundService,
  ) {}

  /** OMS P1：客户预约入库 ASN */
  @OmsBridge()
  @Post('oms/asn')
  omsCreateAsn(@Body() body: CreateOmsAsnDto) {
    return this.service.createAsnFromOms(body)
  }

  @OmsBridge()
  @Put('oms/asn/:inboundNo')
  omsUpdateAsn(@Param('inboundNo') inboundNo: string, @Body() body: CreateOmsAsnDto) {
    return this.service.updateAsnFromOms(inboundNo, body)
  }

  @OmsBridge()
  @Post('oms/asn/:inboundNo/cancel')
  omsCancelAsn(
    @Param('inboundNo') inboundNo: string,
    @Body() body: CancelOmsAsnDto,
  ) {
    return this.service.cancelAsnFromOms(inboundNo, body)
  }

  @OmsBridge()
  @Post('oms/asn/:inboundNo/reactivate')
  omsReactivateAsn(@Param('inboundNo') inboundNo: string, @Body() body: CreateOmsAsnDto) {
    return this.service.reactivateAsnFromOms(inboundNo, body)
  }

  @OmsBridge()
  @Get('oms/by-customer/:customerCode')
  omsListByCustomer(@Param('customerCode') customerCode: string) {
    return this.service.listByOmsCustomer(customerCode)
  }

  @OmsBridge()
  @Post('oms/asn/:inboundNo/original/check')
  omsCheckOriginal(@Param('inboundNo') inboundNo: string, @Body() body: OmsAsnOriginalDto) {
    return this.service.resolveAsnOriginal(inboundNo, body)
  }

  @OmsBridge()
  @Post('oms/asn/:inboundNo/original/cancel')
  omsCancelOriginal(@Param('inboundNo') inboundNo: string, @Body() body: OmsAsnOriginalDto) {
    return this.service.resolveAsnOriginal(inboundNo, body, true)
  }

  @OmsBridge()
  @Get('oms/by-no/:inboundNo/receiving-list')
  @Header('Content-Type', 'text/html;charset=utf-8')
  async omsReceivingList(
    @Param('inboundNo') inboundNo: string,
    @Query('customerCode') customerCode: string,
    @Res() res: Response,
  ) {
    const file = await this.service.getReceivingListForOms(inboundNo, customerCode)
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @OmsBridge()
  @Get('oms/by-no/:inboundNo')
  omsGetByNo(@Param('inboundNo') inboundNo: string) {
    return this.service.getByInboundNoForOms(inboundNo)
  }

  @OmsBridge()
  @Get('oms/by-no/:inboundNo/attachment/:attachmentId')
  @Header('Content-Type', 'application/octet-stream')
  async omsDownloadAttachment(
    @Param('inboundNo') inboundNo: string,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Query('customerCode') customerCode: string,
    @Res() res: Response,
  ) {
    const file = await this.service.downloadOmsAttachment(inboundNo, attachmentId, customerCode)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequirePerms('create_inbound.view')
  @Get('drafts')
  listDrafts(@CurrentUser('userId') userId: number) {
    return this.service.listDrafts(userId)
  }

  @RequirePerms('create_inbound.create')
  @Post('drafts')
  saveDraft(@Body() body: SaveInboundDraftDto, @CurrentUser('userId') userId: number) {
    return this.service.saveDraft(body.draftNo, body.form, userId)
  }

  @RequirePerms('create_inbound.create')
  @Delete('drafts/:draftNo')
  deleteDraft(@Param('draftNo') draftNo: string, @CurrentUser('userId') userId: number) {
    return this.service.deleteDraft(draftNo, userId)
  }

  @RequirePerms('create_inbound.create')
  @Post('attachments')
  uploadAttachment(@Body() body: UploadInboundAttachmentDto, @CurrentUser('userId') userId: number) {
    return this.service.uploadAttachment(body, userId)
  }

  @RequirePerms('create_inbound.view')
  @Get('drafts/:draftNo/attachments/:attachmentId')
  async downloadDraftAttachment(@Param('draftNo') draftNo: string, @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @CurrentUser('userId') userId: number, @Res() res: Response) {
    const file = await this.service.downloadDraftAttachment(draftNo, attachmentId, userId)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.type('application/octet-stream').send(file.content)
  }

  @RequireAnyPerm(
    'create_inbound.view',
    'inbound.view',
    'inbound.arrival_scan',
    'inbound.receive',
    'inbound.qc',
    'inbound.putaway',
  )
  @Get()
  list(@Query() q: PaginationDto & { status?: string; source?: string; warehouseCode?: string }) {
    return this.service.list(q)
  }

  @RequireAnyPerm('inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway')
  @Get('scan-lookup')
  scanLookup(@Query('scanCode') scanCode: string, @Query('warehouseCode') warehouseCode: string) {
    return this.service.scanLookup(scanCode, warehouseCode)
  }

  @RequireAnyPerm('inbound.arrival_scan', 'inbound.view')
  @Get('arrival-scans')
  listArrivalScans(@Query() q: { warehouseCode?: string; limit?: string }) {
    return this.service.listArrivalScans({
      warehouseCode: q.warehouseCode,
      limit: q.limit ? Number(q.limit) : undefined,
    })
  }

  @RequireAnyPerm('inbound.view', 'inbound.arrival_scan', 'inbound.receive', 'inbound.qc', 'inbound.putaway')
  @Get('work-orders')
  listWorkOrders(@Query() q: PaginationDto & { warehouseCode?: string }) {
    return this.service.listWorkOrders(q)
  }

  @RequirePerms('inbound.arrival_scan')
  @Post('arrival-scan')
  arrivalScan(@Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.arrivalScan(body, userId)
  }

  @RequirePerms('inbound.arrival_scan', 'inbound.qc')
  @Post('catalog-bind')
  bindCatalogInbound(@Body() body: { scanCode: string; warehouseCode: string }, @CurrentUser('userId') userId: number) {
    return this.service.bindCatalogInbound(body, userId)
  }

  // ───────────── 电商按外箱独立作业流程（收货 / 清点 / 断点续作 / 上架 / 异常 / 差异 / 追溯） ─────────────

  @RequireAnyPerm('inbound.receive', 'inbound.arrival_scan')
  @Post('ecom/boxes/receive')
  ecomReceiveBox(@Body() body: EcomReceiveBoxDto, @CurrentUser('userId') userId: number) {
    return this.ecom.receiveBox(body, userId)
  }

  @RequirePerms('inbound.qc')
  @Post('ecom/boxes/scan-count')
  ecomScanCountBox(@Body() body: EcomScanCountDto, @CurrentUser('userId') userId: number) {
    return this.ecom.scanCountBox(body, userId)
  }

  @RequirePerms('inbound.qc')
  @Post('ecom/boxes/:boxCode/count-draft')
  ecomSaveCountDraft(
    @Param('boxCode') boxCode: string,
    @Body() body: EcomSaveCountDraftDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.ecom.saveCountDraft(boxCode, body, userId)
  }

  @RequirePerms('inbound.qc')
  @Post('ecom/boxes/:boxCode/confirm-count')
  ecomConfirmCount(
    @Param('boxCode') boxCode: string,
    @Body() body: EcomConfirmCountDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.ecom.confirmCount(boxCode, body, userId)
  }

  @RequirePerms('inbound.putaway')
  @Post('ecom/boxes/scan-putaway')
  ecomScanPutawayBox(@Body() body: EcomScanPutawayDto) {
    return this.ecom.scanPutawayBox(body)
  }

  @RequirePerms('inbound.putaway')
  @Post('ecom/boxes/putaway')
  ecomPutawayBox(
    @Body() body: EcomPutawayBoxDto,
    @CurrentUser('userId') userId: number,
    @Headers('x-erp-client-ip') forwardedIp?: string,
    @Ip() peerIp?: string,
  ) {
    return this.ecom.putawayBox(body, userId, auditClientIp(forwardedIp, peerIp))
  }

  @RequireAnyPerm('inbound.view', 'create_inbound.view', 'inventory_query.view', 'inbound.receive', 'inbound.qc', 'inbound.putaway')
  @Get('ecom/boxes/search')
  ecomSearchBoxes(
    @Query()
    q: PaginationDto & {
      boxCode?: string
      inboundNo?: string
      sku?: string
      customerCode?: string
      warehouseCode?: string
      workStatus?: string
      keyword?: string
    },
  ) {
    return this.ecom.searchBoxes(q)
  }

  @RequireAnyPerm('inbound.view', 'inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.handle_exception', 'inventory_query.view')
  @Get('ecom/boxes/:boxCode/status')
  ecomGetBoxStatus(@Param('boxCode') boxCode: string) {
    return this.ecom.getBoxStatus(boxCode)
  }

  @RequireAnyPerm('inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.handle_exception')
  @Post('ecom/boxes/:boxCode/exception')
  ecomReportBoxException(
    @Param('boxCode') boxCode: string,
    @Body() body: EcomReportExceptionDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.ecom.reportBoxException(boxCode, body, userId)
  }

  @RequireAnyPerm('create_inbound.label', 'inbound.view', 'inbound.receive', 'inbound.qc', 'inbound.putaway', 'inbound.handle_exception')
  @Get('ecom/boxes/:boxCode/label')
  @Header('Content-Type', 'application/pdf')
  async ecomReprintBoxLabel(@Param('boxCode') boxCode: string, @Res() res: Response) {
    const file = await this.ecom.reprintSingleBoxLabel(boxCode)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequireAnyPerm('inbound.view', 'inbound.handle_exception', 'inbound.qc', 'inbound.receive')
  @Get('ecom/exceptions')
  ecomListExceptions(
    @Query()
    q: PaginationDto & {
      warehouseCode?: string
      status?: string
      exceptionType?: string
      inboundNo?: string
      boxCode?: string
      keyword?: string
    },
  ) {
    return this.ecom.listExceptions(q)
  }

  @RequirePerms('inbound.handle_exception')
  @Post('ecom/exceptions/:exceptionId/resolve')
  ecomResolveException(
    @Param('exceptionId', ParseIntPipe) exceptionId: number,
    @Body() body: EcomResolveExceptionDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.ecom.resolveBoxException(exceptionId, body, userId)
  }

  @RequireAnyPerm('inbound.view', 'inbound.confirm_diff', 'inbound.handle_exception', 'create_inbound.view')
  @Get('ecom/discrepancies')
  ecomListDiscrepancies(
    @Query()
    q: PaginationDto & {
      warehouseCode?: string
      inboundNo?: string
      boxCode?: string
      customerCode?: string
      sku?: string
      discrepancyType?: string
      acknowledged?: string
      keyword?: string
    },
  ) {
    return this.ecom.listDiscrepancies(q)
  }

  @RequireAnyPerm('inbound.view', 'inbound.confirm_diff', 'inbound.handle_exception')
  @Post('ecom/discrepancies/:id/acknowledge')
  ecomAcknowledgeDiscrepancy(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser('userId') userId: number,
  ) {
    return this.ecom.acknowledgeDiscrepancy(id, userId)
  }

  @RequireAnyPerm('inbound.view', 'create_inbound.view', 'inbound.handle_exception')
  @Get('ecom/void-logs')
  ecomListVoidLogs(
    @Query()
    q: PaginationDto & {
      inboundNo?: string
      customerCode?: string
      keyword?: string
    },
  ) {
    return this.ecom.listVoidLogs(q)
  }

  @RequirePerms('create_inbound.label')
  @Get(':id/labels/sku')
  @Header('Content-Type', 'application/pdf')
  async skuLabel(@Param('id', ParseIntPipe) id: number, @Query('sku') sku: string, @Res() res: Response) {
    const file = await this.service.getSkuLabel(id, sku)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequirePerms('create_inbound.label')
  @Get(':id/labels/outer')
  @Header('Content-Type', 'application/pdf')
  async outerLabel(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const file = await this.service.getOuterLabel(id)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequireAnyPerm(
    'create_inbound.view',
    'inbound.view',
    'inbound.arrival_scan',
    'inbound.receive',
    'inbound.qc',
    'inbound.putaway',
  )
  @Get(':id/receiving-list')
  @Header('Content-Type', 'text/html;charset=utf-8')
  async receivingList(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const file = await this.service.getReceivingList(id)
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequireAnyPerm('create_inbound.view', 'inbound.view')
  @Get(':id/attachments/:attachmentId')
  @Header('Content-Type', 'application/octet-stream')
  async downloadStaffAttachment(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Res() res: Response,
  ) {
    const file = await this.service.downloadStaffAttachment(id, attachmentId)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequireAnyPerm(
    'create_inbound.view',
    'inbound.view',
    'inbound.arrival_scan',
    'inbound.receive',
    'inbound.qc',
    'inbound.putaway',
  )
  @Get(':id')
  detail(@Param('id', ParseIntPipe) id: number, @Query('reconcileCatalog') reconcileCatalog?: string) {
    const reconcile = reconcileCatalog !== 'false'
    return this.service.detail(id, { reconcileCatalog: reconcile, backfillClosedCartons: reconcile })
  }

  @RequirePerms('create_inbound.create')
  @Get('shipment-requests/:requestId')
  readShipmentOutcome(@Param('requestId') requestId:string,@CurrentUser('userId') userId:number){return this.service.readShipmentOutcome(requestId,userId)}

  @RequirePerms('create_inbound.create')
  @Post()
  create(@Body() body: CreateErpShipmentDto, @CurrentUser('userId') userId: number) {
    return this.service.create(body, userId)
  }

  @RequirePerms('create_inbound.create')
  @Post(':id/sea-freight')
  applySeaFreight(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: ApplyShipmentFreightDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.applySeaFreight(id, body, userId)
  }

  @RequirePerms('create_inbound.create')
  @Delete(':id/sea-freight')
  clearSeaFreight(@Param('id', ParseIntPipe) id: number, @Body() body: ShipmentFreightMutationDto, @CurrentUser('userId') userId: number) {
    return this.service.clearSeaFreight(id, body, userId)
  }

  @RequirePerms('create_inbound.create')
  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser('userId') userId: number) {
    return this.service.remove(id, userId)
  }

  @RequirePerms('inbound.receive')
  @Post(':id/receive-box')
  receiveBox(@Param('id', ParseIntPipe) id: number, @Body() body: ScanInboundCartonDto, @CurrentUser('userId') userId: number) {
    return this.service.receiveBox(id, body, userId)
  }

  @RequirePerms('inbound.receive')
  @Post(':id/received-carton-count')
  recordReceivedCartonCount(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: RecordInboundCartonsDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.recordReceivedCartonCount(id, body, userId)
  }

  @RequirePerms('inbound.receive')
  @Post(':id/start-receive')
  startReceive(@Param('id', ParseIntPipe) id: number, @CurrentUser('userId') userId: number) {
    return this.service.startReceive(id, userId)
  }

  @RequirePerms('inbound.qc')
  @Post(':id/reopen-count')
  reopenCount(@Param('id', ParseIntPipe) id: number, @Body() body: InboundControlDto, @CurrentUser('userId') userId: number) {
    return this.service.manageCount(id, 'reopen', body, userId)
  }

  @RequireAnyPerm('inbound.confirm_diff', 'inbound.handle_exception')
  @Post(':id/close-zero')
  closeZero(@Param('id', ParseIntPipe) id: number, @Body() body: InboundControlDto, @CurrentUser('userId') userId: number) {
    return this.service.manageCount(id, 'close-zero', body, userId)
  }

  @RequirePerms('inbound.qc')
  @Post(':id/qc')
  qc(@Param('id', ParseIntPipe) id: number, @Body() body: SubmitInboundQcDto, @CurrentUser('userId') userId: number) {
    return this.service.qc(id, body, userId)
  }

  @RequirePerms('inbound.qc', 'inbound.putaway')
  @Post(':id/qc-and-measure')
  qcAndMeasure(@Param('id', ParseIntPipe) id: number, @Body() body: SubmitInboundQcDto, @CurrentUser('userId') userId: number) {
    return this.service.qcAndMeasure(id, body, userId)
  }

  @RequirePerms('inbound.qc')
  @Post(':id/scan-qc')
  scanQc(@Param('id', ParseIntPipe) id: number, @Body() body: ScanInboundQcDto, @CurrentUser('userId') userId: number) {
    return this.service.scanQc(id, body, userId)
  }

  @RequirePerms('inbound.qc')
  @Post(':id/reduce-qc')
  reduceQc(@Param('id', ParseIntPipe) id: number, @Body() body: InboundControlDto, @CurrentUser('userId') userId: number) {
    return this.service.reduceQuantity(id, 'qc', body, userId)
  }

  @RequirePerms('inbound.receive')
  @Post(':id/reduce-carton')
  reduceCarton(@Param('id', ParseIntPipe) id: number, @Body() body: InboundControlDto, @CurrentUser('userId') userId: number) {
    return this.service.reduceQuantity(id, 'carton', body, userId)
  }

  @RequirePerms('inbound.putaway')
  @Post(':id/reduce-putaway')
  reducePutaway(@Param('id', ParseIntPipe) id: number, @Body() body: InboundControlDto, @CurrentUser('userId') userId: number) {
    return this.service.reduceQuantity(id, 'putaway', body, userId)
  }

  @RequireAnyPerm('inbound.receive', 'inbound.qc', 'inbound.putaway')
  @Post(':id/report-exception')
  reportException(@Param('id', ParseIntPipe) id: number, @Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.reportException(id, body, userId)
  }

  @RequirePerms('inbound.qc')
  @Post(':id/scan-receipt-label')
  scanReceiptLabel(@Param('id', ParseIntPipe) id: number, @Body() body: { scanCode?: string }) {
    return this.service.scanReceiptLabel(id, body?.scanCode || '')
  }

  @RequirePerms('inbound.handle_exception')
  @Post(':id/resolve-exception')
  resolveException(@Param('id', ParseIntPipe) id: number, @Body() body: InboundControlDto, @CurrentUser('userId') userId: number) {
    return this.service.resolveException(id, body, userId)
  }

  @RequirePerms('inbound.putaway')
  @Post(':id/measure-dimensions')
  measureDimensions(@Param('id', ParseIntPipe) id: number, @Body() body: MeasureInboundDto, @CurrentUser('userId') userId: number) {
    return this.service.measureDimensions(id, body, userId)
  }

  @RequirePerms('inbound.putaway')
  @Post(':id/putaway')
  putaway(@Param('id', ParseIntPipe) id: number, @Body() body: PutawayInboundDto, @CurrentUser('userId') userId: number,
    @Headers('x-erp-client-ip') forwardedIp?: string, @Ip() peerIp?: string) {
    return this.service.putaway(id, body, userId, auditClientIp(forwardedIp, peerIp))
  }

  /** @deprecated 旧的一键确认仅说明实际清点、测量与库位上架的正确入口。 */
  @RequireAnyPerm('inbound.confirm_diff', 'inbound.putaway')
  @Post(':id/confirm')
  confirm(@Param('id', ParseIntPipe) id: number, @Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.confirm(id, body, userId)
  }
}
