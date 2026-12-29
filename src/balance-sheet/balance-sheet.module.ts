import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { BalanceWatchService } from './balance-watch.service';
import { BalanceWatchInterceptor } from './balance-watch.interceptor';
import { BalanceSheetService } from './balance-sheet.service';
import { BalanceSheetController } from './balance-sheet.controller';
import { LiquidCashModule } from '../liquid-cash/liquid-cash.module';
import { CreditBalanceModule } from '../credit-balance/credit-balance.module';
import { EquityModule } from '../equity/equity.module';

@Module({
  imports: [LiquidCashModule, CreditBalanceModule, EquityModule],
  providers: [
    BalanceSheetService,
    BalanceWatchService,
    // Every saving request asks for a balance check afterwards.
    { provide: APP_INTERCEPTOR, useClass: BalanceWatchInterceptor },
  ],
  controllers: [BalanceSheetController],
})
export class BalanceSheetModule {}
