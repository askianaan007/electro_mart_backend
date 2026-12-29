import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { BalanceSheetService } from './balance-sheet.service';
import { BalanceWatchService } from './balance-watch.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';

@ApiTags('Balance Sheet')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('balance-sheet')
export class BalanceSheetController {
  constructor(
    private balanceSheetService: BalanceSheetService,
    private balanceWatch: BalanceWatchService,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      'Live Assets/Liabilities/Equity snapshot composed from Liquid Cash, Credit Balance, and Equity, ' +
      'plus inventory valuation and AR — with an explicit reconciliation of any known timing/allocation ' +
      'differences and Commission Payable reported as a memorandum item (see balance_sheet.md)',
  })
  async getSummary() {
    const startedAt = new Date();
    const summary = await this.balanceSheetService.getSummary();
    // Opening the page is a check too: it also catches a change no saved
    // action explains (a script or a direct database edit). Never blocks the page.
    await this.balanceWatch
      .record(summary, 'Balance sheet opened', startedAt)
      .catch(() => undefined);
    return summary;
  }

  @Get('history')
  @ApiOperation({
    summary:
      'How the unexplained difference came about: each check where it moved, with the lines that moved and ' +
      'the actions saved meanwhile; hand stock adjustments from before tracking started; products whose units do not add up',
  })
  getHistory() {
    return this.balanceWatch.history();
  }
}
