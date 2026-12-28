-- How a return to a supplier is settled. Additive only: existing returns
-- become CREDIT, which is how they already count today.
-- CreateEnum
CREATE TYPE "PurchaseReturnSettlement" AS ENUM ('CREDIT', 'REPLACEMENT');

-- AlterTable
ALTER TABLE "PurchaseReturn" ADD COLUMN     "settlement" "PurchaseReturnSettlement" NOT NULL DEFAULT 'CREDIT';
