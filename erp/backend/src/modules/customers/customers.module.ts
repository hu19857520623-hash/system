import { Module } from '@nestjs/common'
import { CustomersService } from './customers.service'
import { CustomersController } from './customers.controller'
import { CustomerProvisioningService } from './customer-provisioning.service'
import { RechargeApplicationController } from './recharge-application.controller'

@Module({
  controllers: [CustomersController, RechargeApplicationController],
  providers: [
    CustomersService,
    CustomerProvisioningService,
  ],
  exports: [CustomersService],
})
export class CustomersModule {}
