import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common'
import { CurrentUser } from '../../common/decorators/current-user.decorator'
import { RequireAnyPerm, RequirePerms } from '../../common/decorators/require-perms.decorator'
import {
  FeeTemplateQueryDto,
  UpdateFeeTemplateStatusDto,
  UpsertFeeTemplateDto,
} from './dto/work-order.dto'
import { WorkOrderFeeTemplateService } from './work-order-fee-template.service'

@Controller('work-order-fee-templates')
export class WorkOrderFeeTemplateController {
  constructor(private readonly service: WorkOrderFeeTemplateService) {}

  @RequireAnyPerm('work_order_fee_template.view', 'work_order_fee_template.manage')
  @Get('options')
  options(@Query('customerKeyword') customerKeyword?: string) {
    return this.service.options(customerKeyword)
  }

  @RequireAnyPerm('work_order_fee_template.view', 'work_order_fee_template.manage')
  @Get()
  list(@Query() q: FeeTemplateQueryDto) {
    return this.service.list(q)
  }

  @RequireAnyPerm('work_order_fee_template.view', 'work_order_fee_template.manage')
  @Get(':id')
  detail(@Param('id', ParseIntPipe) id: number) {
    return this.service.detail(id)
  }

  @RequirePerms('work_order_fee_template.manage')
  @Post()
  create(@Body() dto: UpsertFeeTemplateDto, @CurrentUser('userId') userId: number) {
    return this.service.create(dto, userId)
  }

  @RequirePerms('work_order_fee_template.manage')
  @Put(':id')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpsertFeeTemplateDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.update(id, dto, userId)
  }

  @RequirePerms('work_order_fee_template.manage')
  @Patch(':id/status')
  updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateFeeTemplateStatusDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.updateStatus(id, dto, userId)
  }
}
