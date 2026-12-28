import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SerialList } from '../../product-units/dto/product-units.dto';

export class ReplacementLineDto {
  @ApiProperty({
    description: 'Product received; need not be the one sent back',
  })
  @IsUUID()
  productId: string;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  quantity: number;

  @ApiProperty({
    description:
      'What the supplier values each unit at; may differ from the return',
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  unitCost: number;

  @ApiPropertyOptional({
    type: [String],
    description: 'Serials of the new units',
  })
  @IsOptional()
  @SerialList()
  serials?: string[];
}

export class ReceiveReplacementDto {
  @ApiProperty()
  @IsDateString()
  receivedDate: string;

  @ApiPropertyOptional({ description: 'Supplier delivery note or bill number' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @ApiProperty({ type: [ReplacementLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReplacementLineDto)
  items: ReplacementLineDto[];

  @ApiProperty()
  @IsUUID()
  idempotencyKey: string;
}
