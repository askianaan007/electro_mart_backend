import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMode, RefundParty } from '@prisma/client';
import {
  IsDateString,
  IsEnum,
  IsIn,
  IsOptional,
  IsUUID,
} from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class QueryRefundsDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: RefundParty })
  @IsOptional()
  @IsEnum(RefundParty)
  party?: RefundParty;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  dealerId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  purchaseId?: string;

  @ApiPropertyOptional({ enum: PaymentMode })
  @IsOptional()
  @IsEnum(PaymentMode)
  mode?: PaymentMode;

  @ApiPropertyOptional({
    enum: ['ACTIVE', 'CANCELLED', 'CHEQUE_PENDING'],
    description: 'Active refunds, cancelled ones, or cheques not yet cleared',
  })
  @IsOptional()
  @IsIn(['ACTIVE', 'CANCELLED', 'CHEQUE_PENDING'])
  state?: 'ACTIVE' | 'CANCELLED' | 'CHEQUE_PENDING';

  @ApiPropertyOptional({
    description: 'Start of date range (inclusive), on refundDate',
  })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({ description: 'End of date range, on refundDate' })
  @IsOptional()
  @IsDateString()
  dateTo?: string;
}
