import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import type { Request, Response } from 'express'
import { WORK_ORDER_VIDEO_MAX_BYTES } from '@erp/shared/work-orders'
import { CurrentUser } from '../../common/decorators/current-user.decorator'
import { OmsBridge } from '../../common/decorators/oms-bridge.decorator'
import { RequireAnyPerm, RequirePerms } from '../../common/decorators/require-perms.decorator'
import {
  AssignWorkOrderDto,
  ClaimWorkOrderDto,
  CompleteWorkOrderDto,
  CreateOmsWorkOrderDto,
  RejectWorkOrderDto,
  UpdateWorkOrderProgressDto,
  WorkOrderEstimateDto,
  WorkOrderQueryDto,
} from './dto/work-order.dto'
import { WorkOrderService, type UploadedFileLike } from './work-order.service'

const MULTER_OPTIONS = {
  limits: {
    fileSize: WORK_ORDER_VIDEO_MAX_BYTES,
  },
}

function sendBinaryWithRange(
  req: Request,
  res: Response,
  file: { fileName: string; mimeType: string; content: Buffer },
  download = false,
) {
  const total = file.content.length
  const encodedName = encodeURIComponent(file.fileName)
  res.setHeader('Content-Type', file.mimeType)
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodedName}`,
  )

  const range = req.headers.range
  if (range && /^bytes=\d*-\d*$/i.test(range)) {
    const [startStr, endStr] = range.replace(/^bytes=/i, '').split('-')
    const start = startStr ? Math.min(Number(startStr), total - 1) : 0
    const end = endStr ? Math.min(Number(endStr), total - 1) : total - 1
    if (start > end || start < 0) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end()
      return
    }
    const chunk = file.content.subarray(start, end + 1)
    res.status(206)
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
    res.setHeader('Content-Length', chunk.length)
    res.send(chunk)
    return
  }

  res.setHeader('Content-Length', total)
  res.send(file.content)
}

@Controller('work-orders')
export class WorkOrderController {
  constructor(private readonly service: WorkOrderService) {}

  // ─────────────── OMS 桥接接口 ───────────────

  @OmsBridge()
  @Get('oms/options')
  omsOptions(@Query('customerCode') customerCode?: string) {
    return this.service.omsOptions(customerCode)
  }

  @OmsBridge()
  @Post('oms/estimate')
  omsEstimate(@Body() dto: WorkOrderEstimateDto) {
    return this.service.estimateForOms(dto)
  }

  @OmsBridge()
  @Post('oms/temp-attachments')
  @UseInterceptors(FileInterceptor('file', MULTER_OPTIONS))
  omsUploadTempAttachment(
    @Query('customerCode') customerCode: string | undefined,
    @Query('scene') scene: string | undefined,
    @UploadedFile() file?: UploadedFileLike,
  ) {
    if (!file) throw new BadRequestException('请选择要上传的文件')
    return this.service.uploadStagedAttachmentFromOms(
      customerCode || null,
      scene || 'customer_attachment',
      file,
    )
  }

  @OmsBridge()
  @Post('oms')
  omsCreate(@Body() dto: CreateOmsWorkOrderDto) {
    return this.service.createFromOms(dto)
  }

  @OmsBridge()
  @Get('oms/list')
  omsList(@Query() q: WorkOrderQueryDto) {
    return this.service.listForOms(q.customerCode || null, q)
  }

  @OmsBridge()
  @Get('oms/by-no/:workOrderNo')
  omsDetail(
    @Param('workOrderNo') workOrderNo: string,
    @Query('customerCode') customerCode?: string,
  ) {
    return this.service.detailByNoForOms(workOrderNo, customerCode || null)
  }

  @OmsBridge()
  @Post('oms/by-no/:workOrderNo/cancel')
  omsCancel(
    @Param('workOrderNo') workOrderNo: string,
    @Body() body: { customerCode?: string; operatorName?: string; remark?: string },
  ) {
    return this.service.cancelFromOms(
      workOrderNo,
      body?.customerCode || null,
      body?.operatorName,
      body?.remark,
    )
  }

  @OmsBridge()
  @Post('oms/by-no/:workOrderNo/attachments')
  @UseInterceptors(FileInterceptor('file', MULTER_OPTIONS))
  omsUploadAttachment(
    @Param('workOrderNo') workOrderNo: string,
    @Query('customerCode') customerCode: string | undefined,
    @Query('scene') scene: string | undefined,
    @Query('operatorName') operatorName: string | undefined,
    @UploadedFile() file?: UploadedFileLike,
  ) {
    if (!file) throw new BadRequestException('请选择要上传的文件')
    return this.service.uploadAttachmentFromOms(
      workOrderNo,
      customerCode || null,
      scene || 'customer_attachment',
      file,
      operatorName,
    )
  }

  @OmsBridge()
  @Get('oms/by-no/:workOrderNo/attachments/:attachmentId')
  async omsReadAttachment(
    @Param('workOrderNo') workOrderNo: string,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Query('customerCode') customerCode: string | undefined,
    @Query('download') download: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const file = await this.service.readAttachmentForOms(workOrderNo, attachmentId, customerCode || null)
    sendBinaryWithRange(req, res, file, download === '1' || download === 'true')
  }

  // ─────────────── ERP 仓库处理接口 ───────────────

  @RequireAnyPerm('work_order.view', 'work_order.assign', 'work_order.process')
  @Get('options')
  erpOptions(
    @CurrentUser() user: { userId: number; roleCode: string },
    @Query('customerKeyword') customerKeyword?: string,
  ) {
    return this.service.erpOptions(user, customerKeyword)
  }

  @RequireAnyPerm('work_order.view', 'work_order.assign', 'work_order.process')
  @Get()
  list(@Query() q: WorkOrderQueryDto, @CurrentUser() user: { userId: number; roleCode: string }) {
    return this.service.listForErp(q, user)
  }

  @RequireAnyPerm('work_order.view', 'work_order.assign', 'work_order.process')
  @Get(':id')
  detail(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.detailForErp(id, user)
  }

  @RequireAnyPerm('work_order.assign', 'work_order.process')
  @Post(':id/claim')
  claim(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ClaimWorkOrderDto,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.claim(id, dto, user)
  }

  @RequirePerms('work_order.assign')
  @Post(':id/assign')
  assign(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignWorkOrderDto,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.assign(id, dto, user)
  }

  @RequirePerms('work_order.process')
  @Post(':id/start')
  start(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.start(id, user)
  }

  @RequirePerms('work_order.process')
  @Patch(':id/progress')
  updateProgress(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateWorkOrderProgressDto,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.updateProgress(id, dto, user)
  }

  @RequirePerms('work_order.process')
  @Post(':id/attachments')
  @UseInterceptors(FileInterceptor('file', MULTER_OPTIONS))
  uploadAttachment(
    @Param('id', ParseIntPipe) id: number,
    @Query('scene') scene: string,
    @CurrentUser() user: { userId: number; roleCode: string },
    @UploadedFile() file?: UploadedFileLike,
  ) {
    if (!file) throw new BadRequestException('请选择要上传的文件')
    return this.service.uploadAttachmentFromErp(id, scene || 'result_attachment', file, user)
  }

  @RequirePerms('work_order.process')
  @Delete(':id/attachments/:attachmentId')
  deleteAttachment(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.deleteAttachmentFromErp(id, attachmentId, user)
  }

  @RequireAnyPerm('work_order.view', 'work_order.assign', 'work_order.process')
  @Get(':id/attachments/:attachmentId')
  async readAttachment(
    @Param('id', ParseIntPipe) id: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
    @Query('download') download: string | undefined,
    @CurrentUser() user: { userId: number; roleCode: string },
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const file = await this.service.readAttachmentForErp(id, attachmentId, user)
    sendBinaryWithRange(req, res, file, download === '1' || download === 'true')
  }

  @RequirePerms('work_order.process')
  @Post(':id/complete')
  complete(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CompleteWorkOrderDto,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.complete(id, dto, user)
  }

  @RequirePerms('work_order.process')
  @Post(':id/reject')
  reject(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RejectWorkOrderDto,
    @CurrentUser() user: { userId: number; roleCode: string },
  ) {
    return this.service.reject(id, dto, user)
  }
}
