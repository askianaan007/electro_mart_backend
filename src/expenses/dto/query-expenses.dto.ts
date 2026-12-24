import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class QueryExpensesDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Start of date range (inclusive), matches Expense.expenseDate',
  })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({
    description: 'End of date range (inclusive), matches Expense.expenseDate',
  })
  @IsOptional()
  @IsDateString()
  dateTo?: string;

  @ApiPropertyOptional({
    enum: ['COMMISSION', 'OTHER'],
    description:
      'COMMISSION: commission settlement payouts. OTHER: everything else',
  })
  @IsOptional()
  @IsIn(['COMMISSION', 'OTHER'])
  kind?: 'COMMISSION' | 'OTHER';

  @ApiPropertyOptional({
    description:
      'Only expenses of this type: description contains it, case ignored',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  category?: string;
}
