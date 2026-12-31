import { BadRequestException, ForbiddenException, Body, Controller, Get, Header, Headers, Ip, Param, ParseIntPipe, Post, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import { auditClientIp } from '../../common/audit-client-ip.util'
import { OutboundService, OutboundListQuery } from './outbound.service'
import { CurrentUser } from '../../common/decorators/current-user.decorator'
import { RequireAnyPerm, RequirePerms } from '../../common/decorators/require-perms.decorator'
import { OmsBridge } from '../../common/decorators/oms-bridge.decorator'
import { CreateOmsOutboundDto } from './dto/oms-outbound.dto'
import { AssignPickerDto, PickOutboundDto } from './dto/pick-outbound.dto'
import { PackOutboundDto } from './dto/pack-outbound.dto'
import { ShipOutboundDto } from './dto/ship-outbound.dto'

function sendPdf(res: Response, file: { fileName: string; content: Buffer }) {
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`)
  res.setHeader('Content-Length', String(file.content.length))
  res.send(file.content)
}

@Controller('outbound')
export class OutboundController {
  constructor(private readonly service: OutboundService) {}

  /** OMS P1：客户预约出库 */
  @OmsBridge()
  @Post('oms')
  omsCreate(@Body() body: CreateOmsOutboundDto) {
    return this.service.createFromOms(body)
  }

  @OmsBridge()
  @Get('oms/by-customer/:customerCode')
  omsListByCustomer(@Param('customerCode') customerCode: string) {
    return this.service.listByOmsCustomer(customerCode)
  }

  @OmsBridge()
  @Get('oms/by-customer/:customerCode/sku/:sku/outbounds')
  omsSkuOutbounds(
    @Param('customerCode') customerCode: string,
    @Param('sku') sku: string,
  ) {
    return this.service.listSkuOutboundsForOms(customerCode, sku)
  }

  @OmsBridge()
  @Get('oms/by-customer/:customerCode/logistics')
  omsLogisticsByCustomer(@Param('customerCode') customerCode: string) {
    return this.service.listLogisticsByOmsCustomer(customerCode)
  }

  @OmsBridge()
  @Get('oms/by-no/:outboundNo')
  omsGetByNo(@Param('outboundNo') outboundNo: string) {
    return this.service.getByOutboundNoForOms(outboundNo)
  }

  /** OMS 客户仅可撤回待拣货出库单。 */
  @OmsBridge()
  @Post('oms/by-no/:outboundNo/cancel')
  omsCancel(@Param('outboundNo') outboundNo: string, @Body() body: { customerCode?: string }) {
    if (!String(body.customerCode || '').trim()) throw new BadRequestException('缺少客户编码')
    return this.service.cancelFromOms(outboundNo, body.customerCode!)
  }

  /** 签收单仅由 ERP 上传并回传 OMS。 */
  @OmsBridge()
  @Post('oms/by-no/:outboundNo/pod')
  omsUploadPod() {
    throw new ForbiddenException('签收单由 ERP 回传，OMS 仅可查看或下载')
  }

  /** OMS 下载 POD 签收单 */
  @OmsBridge()
  @Get('oms/by-no/:outboundNo/pod')
  async omsDownloadPod(
    @Param('outboundNo') outboundNo: string,
    @Query('customerCode') customerCode: string,
    @Res() res: Response,
  ) {
    const file = await this.service.downloadPodForOms(outboundNo, customerCode)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequirePerms('outbound.view')
  @Get('status-counts')
  statusCounts(@Query() q: OutboundListQuery) {
    return this.service.statusCounts(q)
  }

  @RequirePerms('outbound.export')
  @Get('export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="outbound-export.csv"')
  async exportList(@Query() q: OutboundListQuery, @Res() res: Response) {
    res.send(await this.service.exportList(q))
  }

  @RequirePerms('outbound.view')
  @Get()
  list(@Query() q: OutboundListQuery) {
    return this.service.list(q)
  }

  @RequirePerms('outbound.pick')
  @Get('pickers')
  pickers() {
    return this.service.pickers()
  }

  @RequireAnyPerm('outbound.view', 'outbound.pack', 'outbound.relabel')
  @Get('review-queue')
  reviewQueue(
    @Query('warehouseCode') warehouseCode?: string,
    @Query('keyword') keyword?: string,
    @Query('includeReviewed') includeReviewed?: string,
  ) {
    return this.service.reviewQueue({
      warehouseCode,
      keyword,
      includeReviewed: includeReviewed === 'true' || includeReviewed === '1',
    })
  }

  @RequireAnyPerm('outbound.view', 'outbound.pack', 'outbound.relabel')
  @Get('scan-lookup')
  scanLookupForReview(@Query('code') code: string) {
    return this.service.scanLookupForReview(code)
  }

  @RequireAnyPerm('outbound.view', 'outbound.pack', 'outbound_price_template.view', 'outbound_price_template.manage')
  @Get('carton-specs')
  listCartonSpecs(
    @Query('warehouseCode') warehouseCode?: string,
    @Query('customerId') customerId?: string,
    @Query('barcode') barcode?: string,
  ) {
    return this.service.listCartonSpecs({
      warehouseCode,
      customerId: customerId ? Number(customerId) : undefined,
      barcode,
    })
  }

  @RequirePerms('outbound_price_template.manage')
  @Post('carton-specs')
  upsertCartonSpec(@Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.upsertCartonSpec(body, userId)
  }

  @RequireAnyPerm('outbound.pick', 'outbound.export', 'outbound.view')
  @Post('batch-pick-details')
  batchPickDetails(@Body() body: { ids?: number[] }) {
    return this.service.batchPickDetails(body?.ids || [])
  }

  @RequirePerms('outbound.pick')
  @Post('assign-picker')
  assignPicker(@Body() body: AssignPickerDto, @CurrentUser('userId') userId: number) {
    return this.service.assignPicker(body.ids || [], body.pickerId, body, userId)
  }

  @RequirePerms('outbound.pick')
  @Get('assignment-requests/:requestId')
  assignmentRequest(@Param('requestId') requestId: string, @CurrentUser('userId') userId: number) {
    return this.service.assignmentRequest(requestId, userId)
  }

  @RequirePerms('outbound.pick')
  @Post('assignment-requests/:requestId/cancel')
  cancelAssignment(@Param('requestId') requestId: string, @Body() body: AssignPickerDto, @CurrentUser('userId') userId: number) {
    if (body.clientRequestId !== requestId) throw new BadRequestException('原分配操作标识不一致，请核对原请求')
    return this.service.cancelAssignment(body.ids, body.pickerId, body, userId)
  }

  @RequirePerms('outbound.view')
  @Get(':id/pod')
  async downloadPod(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const file = await this.service.downloadPodAttachment(id)
    const isPdf = /\.pdf$/i.test(file.fileName)
    res.setHeader('Content-Type', isPdf ? 'application/pdf' : 'application/octet-stream')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.setHeader('Content-Length', String(file.content.length))
    res.send(file.content)
  }

  @RequirePerms('outbound.view')
  @Get(':id/attachment/:attachmentId')
  @Header('Content-Type', 'application/octet-stream')
  async downloadAttachmentById(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Res() res: Response,
  ) {
    const file = await this.service.downloadAttachment(id, attachmentId)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequirePerms('outbound.view')
  @Get(':id/attachment')
  @Header('Content-Type', 'application/octet-stream')
  async downloadAttachment(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const file = await this.service.downloadAttachment(id)
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequireAnyPerm('outbound.view', 'outbound.pick')
  @Get(':id/pick-suggestions')
  pickSuggestions(@Param('id', ParseIntPipe) id: number) {
    return this.service.getPickSuggestions(id)
  }

  @RequireAnyPerm('outbound.view', 'outbound.pick')
  @Get(':id/pick-list')
  @Header('Content-Type', 'text/html;charset=utf-8')
  async pickList(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const file = await this.service.buildPickListHtml(id)
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.fileName)}"`)
    res.send(file.content)
  }

  @RequireAnyPerm('outbound.view', 'outbound.pack', 'outbound.relabel')
  @Get(':id/review-station')
  reviewStation(@Param('id', ParseIntPipe) id: number) {
    return this.service.getReviewStation(id)
  }

  @RequireAnyPerm('outbound.view', 'outbound.pack', 'outbound.relabel')
  @Get(':id/labels/sku/:sku/unit/:unitIndex')
  async downloadUnitLabel(
    @Param('id', ParseIntPipe) id: number,
    @Param('sku') sku: string,
    @Param('unitIndex', ParseIntPipe) unitIndex: number,
    @Res() res: Response,
  ) {
    sendPdf(res, await this.service.downloadUnitLabel(id, sku, unitIndex))
  }

  @RequirePerms('outbound.view')
  @Get(':id/labels/sku/:sku')
  async downloadSkuLabels(
    @Param('id', ParseIntPipe) id: number,
    @Param('sku') sku: string,
    @Res() res: Response,
  ) {
    sendPdf(res, await this.service.downloadSkuLabels(id, sku))
  }

  @RequirePerms('outbound.view')
  @Get(':id/labels')
  async downloadOutboundLabels(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    sendPdf(res, await this.service.downloadOutboundLabels(id))
  }

  @RequirePerms('outbound.view')
  @Get(':id')
  detail(@Param('id', ParseIntPipe) id: number) {
    return this.service.detail(id)
  }

  /** ERP 不再手动创建出库单，统一由 OMS 客户预约后同步 */
  @RequirePerms('outbound.create')
  @Post()
  create() {
    throw new BadRequestException('出库单请由客户在 OMS 预约创建，ERP 仅负责拣货、打包与发运')
  }

  @RequirePerms('outbound.create')
  @Post(':id/attachment')
  uploadAttachment(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.uploadAttachment(id, body)
  }

  @RequireAnyPerm('outbound.create', 'outbound.pick', 'outbound.pack')
  @Post(':id/problem')
  setProblem(@Param('id', ParseIntPipe) id: number, @Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.setProblem(id, body, userId)
  }

  @RequirePerms('outbound.relabel')
  @Post(':id/confirm-relabel')
  confirmRelabel(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.confirmRelabel(id, body)
  }

  @RequirePerms('outbound.pick')
  @Get(':id/pick-requests/:requestId')
  pickRequest(@Param('id', ParseIntPipe) id: number, @Param('requestId') requestId: string, @CurrentUser('userId') userId: number) {
    return this.service.pickRequest(id, requestId, userId)
  }

  @RequirePerms('outbound.pick')
  @Post(':id/pick-requests/:requestId/cancel')
  cancelPickRequest(@Param('id', ParseIntPipe) id: number, @Param('requestId') requestId: string, @CurrentUser('userId') userId: number) {
    return this.service.cancelPickRequest(id, requestId, userId)
  }

  @RequirePerms('outbound.pick')
  @Post(':id/claim-pick')
  claimPick(@Param('id', ParseIntPipe) id: number, @CurrentUser('userId') userId: number) {
    return this.service.claimPick(id, userId)
  }

  @RequirePerms('outbound.pick')
  @Post(':id/pick')
  pick(@Param('id', ParseIntPipe) id: number, @Body() body: PickOutboundDto, @CurrentUser('userId') userId: number) {
    return this.service.pick(id, body, userId)
  }

  @RequirePerms('outbound.pick')
  @Post(':id/return-pending-pick')
  returnToPendingPick(@Param('id', ParseIntPipe) id: number, @CurrentUser('userId') userId: number) {
    return this.service.returnToPendingPick(id, userId)
  }

  @RequirePerms('outbound.pack')
  @Post(':id/start-review')
  startReview(@Param('id', ParseIntPipe) id: number, @CurrentUser('userId') userId: number) {
    return this.service.startReview(id, userId)
  }

  @RequireAnyPerm('outbound.pack', 'outbound.relabel')
  @Get(':id/review-progress')
  getReviewProgress(@Param('id', ParseIntPipe) id: number) {
    return this.service.getReviewProgress(id)
  }

  @RequireAnyPerm('outbound.pack', 'outbound.relabel')
  @Post(':id/review-progress')
  saveReviewProgress(@Param('id', ParseIntPipe) id: number, @Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.saveReviewProgress(id, body, userId)
  }

  @RequirePerms('outbound.pick')
  @Post(':id/pick-exception')
  reportPickException(@Param('id', ParseIntPipe) id: number, @Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.reportPickException(id, body, userId)
  }

  @RequireAnyPerm('outbound.pack', 'outbound.relabel')
  @Post(':id/complete-review-relabel')
  completeReviewRelabel(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.completeReviewRelabel(id, body, userId)
  }

  @RequirePerms('outbound.pack')
  @Get(':id/pack-requests/:requestId')
  packRequest(@Param('id', ParseIntPipe) id: number, @Param('requestId') requestId: string, @CurrentUser('userId') userId: number) {
    return this.service.packRequest(id, requestId, userId)
  }

  @RequirePerms('outbound.pack')
  @Post(':id/pack-requests/:requestId/cancel')
  cancelPackRequest(@Param('id', ParseIntPipe) id: number, @Param('requestId') requestId: string, @CurrentUser('userId') userId: number) {
    return this.service.cancelPackRequest(id, requestId, userId)
  }

  @RequirePerms('outbound.pack')
  @Post(':id/pack')
  pack(@Param('id', ParseIntPipe) id: number, @Body() body: PackOutboundDto, @CurrentUser('userId') userId: number) {
    return this.service.pack(id, body, userId)
  }

  @RequirePerms('outbound.ship')
  @Post(':id/deliver')
  deliver(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.deliver(id, body)
  }

  @RequirePerms('outbound.create')
  @Post(':id/appointment')
  setAppointment(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.service.setAppointment(id, body)
  }

  @RequirePerms('outbound.ship')
  @Post(':id/ship')
  ship(@Param('id', ParseIntPipe) id: number, @Body() body: ShipOutboundDto, @CurrentUser('userId') userId: number,
    @Headers('x-erp-client-ip') forwardedIp?: string, @Ip() peerIp?: string) {
    return this.service.ship(id, userId, body, auditClientIp(forwardedIp, peerIp))
  }

  @RequirePerms('outbound.ship')
  @Post(':id/sync-shipment')
  syncShipment(@Param('id', ParseIntPipe) id: number) {
    return this.service.syncShipment(id)
  }

  /** 财务人工核对后补记历史发运支付凭据：只写凭据，不改余额、不重复扣款 */
  @RequirePerms('billing.manual')
  @Post(':id/verify-payment-evidence')
  verifyPaymentEvidence(@Param('id', ParseIntPipe) id: number, @Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.verifyHistoricShipPayment(id, body, userId)
  }

  @RequirePerms('outbound.create')
  @Post(':id/cancel')
  cancel(@Param('id', ParseIntPipe) id: number) {
    return this.service.cancel(id)
  }

  @RequirePerms('outbound.create')
  @Post(':id/reissue')
  reissue(@Param('id', ParseIntPipe) id: number, @CurrentUser('userId') userId: number) {
    return this.service.reissue(id, userId)
  }
}
