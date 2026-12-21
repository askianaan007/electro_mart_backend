import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentStatus } from '@prisma/client';
import { IsDateString, IsIn, IsOptional, IsUUID } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

/** Not stored: a PAID invoice whose cleared money does not yet cover it. */
export const CHEQUE_PENDING = 'CHEQUE_PENDING';
export type InvoiceStatusFilter = PaymentStatus | typeof CHEQUE_PENDING;
const STATUS_FILTERS: InvoiceStatusFilter[] = [
  ...Object.values(PaymentStatus),
  CHEQUE_PENDING,
];

export class QueryInvoiceDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: STATUS_FILTERS })
  @IsOptional()
  @IsIn(STATUS_FILTERS)
  paymentStatus?: InvoiceStatusFilter;

  @ApiPropertyOptional({ description: 'Admin only: filter by dealer' })
  @IsOptional()
  @IsUUID()
  dealerId?: string;

  @ApiPropertyOptional({
    description: 'Start of date range (inclusive), matches Invoice.createdAt',
  })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({
    description: 'End of date range (exclusive), matches Invoice.createdAt',
  })
  @IsOptional()
  @IsDateString()
  dateTo?: string;
}
