import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common'
import { CurrentUser } from '../../common/decorators/current-user.decorator'
import { OmsBridge } from '../../common/decorators/oms-bridge.decorator'
import { RequireAnyPerm, RequirePerms } from '../../common/decorators/require-perms.decorator'
import { OutboundPricingService } from './outbound-pricing.service'

@Controller('outbound-price-templates')
export class OutboundPricingController {
  constructor(private readonly service: OutboundPricingService) {}

  @RequireAnyPerm('outbound_price_template.view', 'budget_credit.view', 'billing.view')
  @Get('bundle')
  getBundle() {
    return this.service.getBundle()
  }

  @RequirePerms('outbound_price_template.manage')
  @Put('bundle')
  saveBundle(@Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.saveBundle(body, userId)
  }

  @RequirePerms('outbound_price_template.manage')
  @Post('price')
  createPriceTemplate(@Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.upsertPriceTemplate(body, userId)
  }

  @RequirePerms('outbound_price_template.manage')
  @Put('price/:id')
  updatePriceTemplate(
    @Param('id') id: string,
    @Body() body: any,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.upsertPriceTemplate({ ...body, id }, userId)
  }

  @RequirePerms('outbound_price_template.manage')
  @Delete('price/:id')
  deletePriceTemplate(@Param('id') id: string, @CurrentUser('userId') userId: number) {
    return this.service.deletePriceTemplate(id, userId)
  }

  @RequirePerms('outbound_price_template.manage')
  @Put('storage')
  saveStorageTemplate(@Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.saveStorageTemplate(body, userId)
  }

  @RequirePerms('outbound_price_template.manage')
  @Put('regions')
  saveRegionRules(@Body() body: any, @CurrentUser('userId') userId: number) {
    const rules = Array.isArray(body) ? body : body?.regionDispatchRules
    return this.service.saveRegionRules(rules, userId)
  }

  @RequirePerms('outbound_price_template.manage')
  @Delete('regions/:id')
  deleteRegionRule(@Param('id') id: string, @CurrentUser('userId') userId: number) {
    return this.service.deleteRegionRule(id, userId)
  }

  @RequireAnyPerm('outbound_price_template.view', 'billing.view')
  @Post('simulate')
  simulate(@Body() body: any) {
    return this.service.simulateOutboundPreDeduct(body)
  }

  /** OMS 内部桥接：读取权威价格模板、仓租模板、地区配送规则及客户绑定 */
  @OmsBridge()
  @Get('oms/bundle')
  getOmsBundle(@Query('customerCode') customerCode?: string) {
    return this.service.getOmsBundle(customerCode)
  }

  /** OMS 内部桥接：按客户编码查询按地区绑定的出库价格模板 */
  @OmsBridge()
  @Get('oms/customer-bindings/:customerCode')
  getOmsCustomerBindings(@Param('customerCode') customerCode: string) {
    return this.service.getCustomerPriceBindingsByCode(customerCode)
  }
}
