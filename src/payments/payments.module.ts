import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { ActivityLogModule } from '../activity-log/activity-log.module';
import { DealerWalletModule } from '../dealer-wallet/dealer-wallet.module';

@Module({
  imports: [ActivityLogModule, DealerWalletModule],
  providers: [PaymentsService],
  controllers: [PaymentsController],
  exports: [PaymentsService],
})
export class PaymentsModule {}
