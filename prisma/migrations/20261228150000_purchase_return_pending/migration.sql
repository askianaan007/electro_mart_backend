-- A return whose settlement the supplier has not decided yet.
-- Adds an allowed value only: no row changes.
ALTER TYPE "PurchaseReturnSettlement" ADD VALUE 'PENDING' BEFORE 'CREDIT';
