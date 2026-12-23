import { ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsOptional,
  IsUUID,
} from 'class-validator';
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

  @ApiPropertyOptional({
    description:
      'Admin only: only invoices whose order has tracked units without a serial',
  })
  @IsOptional()
  // Read the raw value: implicit conversion would turn the string 'false' into true.
  @Transform(
    ({ obj, key }: { obj: Record<string, unknown>; key: string }) =>
      obj[key] === true || obj[key] === 'true',
  )
  @IsBoolean()
  missingSerials?: boolean;
}
