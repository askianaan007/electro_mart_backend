import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsOptional } from 'class-validator';

export class QueryStatementDto {
  @ApiPropertyOptional({
    description:
      'Start of the period; earlier rows fold into the opening balance',
  })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({
    description: 'Statement date (inclusive); defaults to today',
  })
  @IsOptional()
  @IsDateString()
  dateTo?: string;
}
