import { ApiProperty } from '@nestjs/swagger';
import { IsDateString } from 'class-validator';

export class SetReturnDateDto {
  @ApiProperty({ description: 'The corrected return date' })
  @IsDateString()
  returnDate: string;
}
