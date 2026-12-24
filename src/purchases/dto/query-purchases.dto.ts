import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsIn, IsOptional, IsUUID } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class QueryPurchasesDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Filter by supplier' })
  @IsOptional()
  @IsUUID()
  supplierId?: string;

  @ApiPropertyOptional({
    description:
      'Start of date range (inclusive), matches Purchase.purchaseDate',
  })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({
    description: 'End of date range (inclusive), matches Purchase.purchaseDate',
  })
  @IsOptional()
  @IsDateString()
  dateTo?: string;

  @ApiPropertyOptional({
    enum: ['ACTIVE', 'RETURNS', 'CANCELLED'],
    description: 'Open orders, ones with goods sent back, or called off',
  })
  @IsOptional()
  @IsIn(['ACTIVE', 'RETURNS', 'CANCELLED'])
  state?: 'ACTIVE' | 'RETURNS' | 'CANCELLED';
}
