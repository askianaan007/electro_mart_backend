import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentMode } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { IsMoneyAmount } from '../../common/decorators/is-money-amount.decorator';

/** Part of a payment's extra put on another unpaid invoice of the same customer. */
export class ApplyExcessDto {
  @ApiProperty()
  @IsUUID()
  invoiceId: string;

  @ApiProperty({ minimum: 0.01 })
  @IsMoneyAmount()
  amount: number;
}

export class CreatePaymentDto {
  @ApiProperty()
  @IsUUID()
  invoiceId: string;

  @ApiProperty({ minimum: 0.01 })
  @IsMoneyAmount()
  amount: number;

  @ApiProperty({ enum: PaymentMode })
  @IsEnum(PaymentMode)
  mode: PaymentMode;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reference?: string;

  @ApiProperty()
  @IsDateString()
  paymentDate: string;

  @ApiPropertyOptional({ description: 'Required when mode is CHEQUE' })
  @IsOptional()
  @IsString()
  bankName?: string;

  @ApiPropertyOptional({ description: 'Required when mode is CHEQUE' })
  @IsOptional()
  @IsString()
  chequeNumber?: string;

  @ApiPropertyOptional({
    description:
      'Cheque only: crossed with A/C Payee Only, so it can only be deposited',
  })
  @IsOptional()
  @IsBoolean()
  chequeCrossed?: boolean;

  @ApiPropertyOptional({
    description:
      'Required when mode is CHEQUE: the date printed on the cheque (may be post-dated)',
  })
  @IsOptional()
  @IsDateString()
  chequeDate?: string;

  @ApiPropertyOptional({
    description:
      'Required when mode is CHEQUE: the date the cheque was physically collected from the dealer',
  })
  @IsOptional()
  @IsDateString()
  collectedDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  remarks?: string;

  @ApiPropertyOptional({
    description:
      'Set after the server reported a POSSIBLE_DUPLICATE, to record an identical payment on purpose',
  })
  @IsOptional()
  @IsBoolean()
  confirmDuplicate?: boolean;

  @ApiPropertyOptional({
    description:
      "Accept an amount above what's due on the invoice: the excess goes to the dealer's wallet for later purchases",
  })
  @IsOptional()
  @IsBoolean()
  excessToWallet?: boolean;

  @ApiPropertyOptional({
    type: [ApplyExcessDto],
    description:
      "One cheque for several invoices: puts the extra above this invoice on the customer's other unpaid invoices, even while the cheque is pending. Needs excessToWallet.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ApplyExcessDto)
  applyExcessTo?: ApplyExcessDto[];
}
