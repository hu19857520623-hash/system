import { Module } from '@nestjs/common'
import { OutboundPricingController } from './outbound-pricing.controller'
import { OutboundPricingService } from './outbound-pricing.service'

@Module({
  controllers: [OutboundPricingController],
  providers: [OutboundPricingService],
  exports: [OutboundPricingService],
})
export class OutboundPricingModule {}
