import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class CreatePaymentCategoryDto {
  @ApiProperty({ example: 'Transport charge', maxLength: 40 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  name: string;
}

export class UpdateSettlementCategoryDto {
  @ApiProperty({
    nullable: true,
    description: 'A saved category id, or null for none',
  })
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  categoryId: string | null;
}
