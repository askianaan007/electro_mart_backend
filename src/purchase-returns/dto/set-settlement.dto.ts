import { ApiProperty } from '@nestjs/swagger';
import { PurchaseReturnSettlement } from '@prisma/client';
import { IsIn } from 'class-validator';

export class SetSettlementDto {
  @ApiProperty({
    enum: [PurchaseReturnSettlement.PENDING, PurchaseReturnSettlement.CREDIT],
    description: 'CREDIT: the supplier gave credit. PENDING: still waiting',
  })
  @IsIn([PurchaseReturnSettlement.PENDING, PurchaseReturnSettlement.CREDIT])
  settlement: PurchaseReturnSettlement;
}
