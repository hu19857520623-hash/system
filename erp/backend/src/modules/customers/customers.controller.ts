import { RechargeRecordQueryDto } from './dto/recharge-record-query.dto'
import { Body, Controller, Get, GoneException, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common'
import { CustomersService } from './customers.service'
import { PaginationDto } from '../../common/dto/pagination.dto'
import { CurrentUser, type AuthUser } from '../../common/decorators/current-user.decorator'
import { RequireAnyPerm, RequirePerms } from '../../common/decorators/require-perms.decorator'
import { OmsBridge } from '../../common/decorators/oms-bridge.decorator'
import { Roles } from '../../common/decorators/roles.decorator'
import {
  ConsumeOmsImpersonateTicketDto,
  CreateCustomerDto,
  InternalSetPortalTemporaryPasswordDto,
  RechargeCustomerDto,
  SetPortalTemporaryPasswordDto,
  UpdateCustomerDto,
  UpdateCustomerPriceTemplatesDto,
} from './dto/customer.dto'

@Controller('customers')
export class CustomersController {
  constructor(private readonly service: CustomersService) {}

  @RequireAnyPerm('budget_credit.view', 'billing.view', 'outbound.view')
  @Get()
  list(@Query() q: PaginationDto & Record<string, string>) {
    return this.service.list(q)
  }

  @RequirePerms('budget_credit.view')
  @Get('recharges')
  rechargeRecords(@Query() q:RechargeRecordQueryDto){return this.service.rechargeRecords(q)}

  /** OMS server：使用共享数据库执行与 ERP 开户相同的原子开通流程 */
  @OmsBridge()
  @Post('oms/provision')
  provisionFromOms(@Body() body: CreateCustomerDto) {
    return this.service.provisionFromOms(body)
  }

  /** 生产部署：读取容器内 customers-import.json，为已有 ERP 客户开通 OMS */
  @OmsBridge()
  @Post('oms/import-legacy')
  importLegacyFromFile() {
    return this.service.importLegacyFromFile()
  }

  /** OMS server：由内部调用方重置 OMS 登录密码。 */
  @OmsBridge()
  @Post('oms/reset-temporary-password')
  setPortalTemporaryPasswordFromOms(
    @Body() body: InternalSetPortalTemporaryPasswordDto,
  ) {
    return this.service.setPortalTemporaryPasswordFromOms(body.customerCode, body)
  }

  /** OMS：按客户编码查主数据与余额 */
  @OmsBridge()
  @Get('oms/by-code/:customerCode')
  omsCustomerByCode(@Param('customerCode') customerCode: string) {
    return this.service.findByCodeForOms(customerCode)
  }

  /** OMS 账号管理：修改客户资料、账号类型、仓库或启用/禁用。 */
  @OmsBridge()
  @Put('oms/by-code/:customerCode')
  updateFromOms(
    @Param('customerCode') customerCode: string,
    @Body() body: UpdateCustomerDto,
  ) {
    return this.service.updateFromOms(customerCode, body)
  }

  /** OMS 账号管理：按客户编码重置门户登录密码。 */
  @OmsBridge()
  @Post('oms/by-code/:customerCode/portal-password')
  setPortalTemporaryPasswordByCode(
    @Param('customerCode') customerCode: string,
    @Body() body: SetPortalTemporaryPasswordDto,
  ) {
    return this.service.setPortalTemporaryPasswordFromOms(customerCode, body)
  }

  /** OMS：按客户编码查货盘持有库存 */
  @OmsBridge()
  @Get('oms/by-code/:customerCode/sku-inventory')
  omsSkuInventoryByCode(@Param('customerCode') customerCode: string) {
    return this.service.skuInventoryByCodeForOms(customerCode)
  }

  /** OMS P1：客户库存视图（持有 + 仓存） */
  @OmsBridge()
  @Get('oms/by-code/:customerCode/inventory-view')
  omsInventoryView(
    @Param('customerCode') customerCode: string,
    @Query('warehouseCode') warehouseCode?: string,
  ) {
    return this.service.inventoryViewForOms(customerCode, warehouseCode || 'WMS-JHB-01')
  }

  /** OMS P2：客户自助充值 */
  @OmsBridge()
  @Post('oms/by-code/:customerCode/recharge')
  omsRecharge() {
    throw new GoneException('请在 OMS 账户充值上传凭证，等待财务审核')
  }

  /** OMS server：一次性核销 ERP 管理员进入 OMS 客户视角的短效票据 */
  @OmsBridge()
  @Post('oms/consume-impersonate-ticket')
  consumeOmsImpersonateTicket(@Body() body: ConsumeOmsImpersonateTicketDto) {
    return this.service.consumeOmsImpersonateTicket(body.ticket)
  }

  /** OMS P2：充值记录 */
  @OmsBridge()
  @Get('oms/by-code/:customerCode/recharges')
  omsRecharges(@Param('customerCode') customerCode: string) {
    return this.service.listRechargesForOms(customerCode)
  }

  @RequireAnyPerm('budget_credit.view', 'billing.view', 'outbound.view')
  @Get(':id/sku-inventory')
  skuInventory(@Param('id', ParseIntPipe) id: number) {
    return this.service.skuInventory(id)
  }

  @RequireAnyPerm('budget_credit.view', 'billing.view', 'outbound.view')
  @Get(':id')
  detail(@Param('id', ParseIntPipe) id: number) {
    return this.service.detail(id)
  }

  @RequirePerms('budget_credit.view')
  @Get(':id/recharges')
  history(@Param('id', ParseIntPipe) id: number) {
    return this.service.rechargeHistory(id)
  }

  @RequirePerms('budget_credit.create')
  @Post()
  create(@Body() body: CreateCustomerDto) {
    return this.service.create(body)
  }

  @RequirePerms('budget_credit.create')
  @Put(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() body: UpdateCustomerDto) {
    return this.service.update(id, body)
  }

  @RequirePerms('budget_credit.create')
  @Put(':id/price-templates')
  updatePriceTemplates(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UpdateCustomerPriceTemplatesDto,
    @CurrentUser('userId') userId: number,
  ) {
    return this.service.updatePriceTemplates(id, body.priceTemplateByRegion, userId)
  }

  @Roles('admin')
  @Post(':id/oms-impersonate-ticket')
  createOmsImpersonateTicket(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user: AuthUser,
  ) {
    return this.service.createOmsImpersonateTicket(id, user)
  }

  @RequirePerms('budget_credit.create')
  @Roles('admin')
  @Post(':id/portal-password')
  setPortalTemporaryPassword(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: SetPortalTemporaryPasswordDto,
  ) {
    return this.service.setPortalTemporaryPassword(id, body)
  }

  @RequirePerms('budget_credit.create')
  @Post(':id/recharge')
  recharge(@Param('id', ParseIntPipe) id: number, @Body() body: RechargeCustomerDto, @CurrentUser('userId') userId: number) {
    return this.service.recharge(id, body, userId)
  }

  /** 客户信用额度调整（记录原因与前后额度，不改余额） */
  @RequirePerms('budget_credit.create')
  @Post(':id/credit')
  setCredit(@Param('id', ParseIntPipe) id: number, @Body() body: any, @CurrentUser('userId') userId: number) {
    return this.service.setCredit(id, body, userId)
  }
}
