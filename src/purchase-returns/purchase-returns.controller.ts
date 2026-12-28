import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { PurchaseReturnsService } from './purchase-returns.service';
import { CreatePurchaseReturnDto } from './dto/create-purchase-return.dto';
import { UpdatePurchaseReturnDto } from './dto/update-purchase-return.dto';
import { QueryPurchaseReturnsDto } from './dto/query-purchase-returns.dto';
import { LinkPurchaseReturnDto } from './dto/link-purchase-return.dto';
import { PurchasePricesQueryDto } from './dto/purchase-prices.dto';
import { SetReturnDateDto } from './dto/set-return-date.dto';
import { SetSettlementDto } from './dto/set-settlement.dto';
import { ReceiveReplacementDto } from './dto/receive-replacement.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';

@ApiTags('Purchase Returns')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('purchase-returns')
export class PurchaseReturnsController {
  constructor(private purchaseReturnsService: PurchaseReturnsService) {}

  @Post()
  @ApiOperation({
    summary:
      'Record a purchase return: reduces inventory sent back to the supplier',
  })
  create(
    @Body() dto: CreatePurchaseReturnDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.purchaseReturnsService.create(dto, adminId);
  }

  @Get('purchase-prices')
  @ApiOperation({
    summary:
      'What Electro Mart paid per unit: the last bill from the supplier, else any supplier, else the product cost',
  })
  purchasePrices(@Query() query: PurchasePricesQueryDto) {
    return this.purchaseReturnsService.purchasePrices(
      query.productIds,
      query.supplierId,
    );
  }

  @Get()
  @ApiOperation({ summary: 'List purchase returns' })
  findAll(@Query() query: QueryPurchaseReturnsDto) {
    return this.purchaseReturnsService.findAll(query);
  }

  @Get('by-purchase/:purchaseId')
  @ApiOperation({ summary: 'List purchase returns for a specific purchase' })
  findAllForPurchase(@Param('purchaseId') purchaseId: string) {
    return this.purchaseReturnsService.findAllForPurchase(purchaseId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get purchase return details' })
  findOne(@Param('id') id: string) {
    return this.purchaseReturnsService.findOne(id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Correct a mistaken return — only within 1 day of recording it',
  })
  update(
    @Param('id') id: string,
    @Body() dto: UpdatePurchaseReturnDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.purchaseReturnsService.update(id, dto, adminId);
  }

  @Patch(':id/date')
  @ApiOperation({
    summary:
      'Correct the date of a return at any time; stock, serials and amounts stay as they are',
  })
  setReturnDate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetReturnDateDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.purchaseReturnsService.setReturnDate(
      id,
      dto.returnDate,
      adminId,
    );
  }

  @Patch(':id/settlement')
  @ApiOperation({
    summary:
      "The supplier's answer for a return: CREDIT, or back to PENDING (replacement is set by recording the goods)",
  })
  setSettlement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetSettlementDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.purchaseReturnsService.setSettlement(
      id,
      dto.settlement,
      adminId,
    );
  }

  @Post(':id/replacements')
  @ApiOperation({
    summary:
      'Record replacement goods the supplier sent for a return (any product and price); adds stock and adds the value back to what is owed',
  })
  receiveReplacement(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReceiveReplacementDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.purchaseReturnsService.receiveReplacement(id, dto, adminId);
  }

  @Patch(':id/link')
  @ApiOperation({
    summary:
      'Tie a standalone return to the purchase its goods came from (no financial effect)',
  })
  link(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkPurchaseReturnDto,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.purchaseReturnsService.link(id, dto.purchaseId, adminId);
  }

  @Patch(':id/unlink')
  @ApiOperation({ summary: 'Make a linked return standalone again' })
  unlink(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('sub') adminId: string,
  ) {
    return this.purchaseReturnsService.unlink(id, adminId);
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete a mistaken return — only within 1 day of recording it',
  })
  remove(@Param('id') id: string, @CurrentUser('sub') adminId: string) {
    return this.purchaseReturnsService.remove(id, adminId);
  }
}
