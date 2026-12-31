import { Module } from '@nestjs/common'
import { FileStoreService } from '../../common/file-store.service'
import { BillingModule } from '../billing/billing.module'
import { PricingModule } from '../pricing/pricing.module'
import { InboundController } from './inbound.controller'
import { InboundFeeController } from './inbound-fee.controller'
import { InboundFeeService } from './inbound-fee.service'
import { InboundService } from './inbound.service'
import { EcomInboundService } from './ecom-inbound.service'

@Module({
  imports: [PricingModule, BillingModule],
  controllers: [InboundController, InboundFeeController],
  providers: [InboundService, InboundFeeService, EcomInboundService, FileStoreService],
  exports: [EcomInboundService],
})
export class InboundModule {}
