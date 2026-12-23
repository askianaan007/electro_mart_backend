-- One cheque can pay several invoices: wallet credit records which cheque it came from.
-- Adds a nullable column and an index only. No existing row is changed.
ALTER TABLE "DealerCreditUse" ADD COLUMN "sourcePaymentId" TEXT;

CREATE INDEX "DealerCreditUse_sourcePaymentId_idx" ON "DealerCreditUse"("sourcePaymentId");
