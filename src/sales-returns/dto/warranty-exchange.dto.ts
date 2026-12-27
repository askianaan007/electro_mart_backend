import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/** A defective unit swapped under warranty for a unit of another product. */
export class WarrantyExchangeDto {
  @ApiProperty({ description: 'The defective unit on the order' })
  @IsUUID()
  unitId: string;

  @ApiProperty({ description: 'The other product given instead' })
  @IsUUID()
  replacementProductId: string;

  @ApiProperty({
    description: 'Serial of the in-stock, good unit of that product',
  })
  @IsString()
  @MaxLength(200)
  replacementSerial: string;

  @ApiProperty({
    description:
      'What the customer pays for the new unit on this invoice, from 0 up to its price; the invoice changes by this minus what the old unit cost them',
  })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  price: number;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  faultNote?: string;

  @ApiProperty()
  @IsUUID()
  idempotencyKey: string;
}
