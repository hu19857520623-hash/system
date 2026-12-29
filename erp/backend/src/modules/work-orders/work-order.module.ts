import { Module } from '@nestjs/common'
import { FileStoreService } from '../../common/file-store.service'
import { BillingModule } from '../billing/billing.module'
import { OperationLogModule } from '../operation-log/operation-log.module'
import { WorkOrderController } from './work-order.controller'
import { WorkOrderFeeTemplateController } from './work-order-fee-template.controller'
import { WorkOrderFeeTemplateService } from './work-order-fee-template.service'
import { WorkOrderService } from './work-order.service'

@Module({
  imports: [BillingModule, OperationLogModule],
  controllers: [WorkOrderController, WorkOrderFeeTemplateController],
  providers: [FileStoreService, WorkOrderFeeTemplateService, WorkOrderService],
  exports: [WorkOrderService, WorkOrderFeeTemplateService],
})
export class WorkOrderModule {}
