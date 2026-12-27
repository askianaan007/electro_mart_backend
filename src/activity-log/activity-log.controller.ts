import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { ActivityLogService } from './activity-log.service';
import { QueryActivityLogDto } from './dto/query-activity-log.dto';
import { ClearActivityLogDto } from './dto/clear-activity-log.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';

@ApiTags('Activity Log')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('activity-logs')
export class ActivityLogController {
  constructor(private activityLogService: ActivityLogService) {}

  @Get()
  @ApiOperation({ summary: 'Audit trail of admin actions' })
  findAll(@Query() query: QueryActivityLogDto) {
    return this.activityLogService.findAll(query);
  }

  @Get('admins')
  @ApiOperation({ summary: 'List admins for filtering the activity log' })
  listAdmins() {
    return this.activityLogService.listAdmins();
  }

  @Get('summary')
  @ApiOperation({ summary: 'Entry counts: today, last 7 days, all' })
  summary() {
    return this.activityLogService.summary();
  }

  @Get('actions')
  @ApiOperation({ summary: 'Every logged action with its count' })
  actions() {
    return this.activityLogService.actions();
  }

  // Declared after the fixed paths so they aren't read as an id.
  @Get(':id')
  @ApiOperation({
    summary: 'One entry, what it points at, and the history of that record',
  })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.activityLogService.findOne(id);
  }

  @Delete()
  @ApiOperation({
    summary:
      "Permanently clear the entire activity log (writes one final entry recording the clear). Requires the admin's password to confirm.",
  })
  clearAll(
    @Body() dto: ClearActivityLogDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.activityLogService.clearAll(adminId, dto.password);
  }
}
