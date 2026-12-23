-- Crossed cheques (A/C Payee Only) on customer payments.
ALTER TABLE "Payment" ADD COLUMN "chequeCrossed" BOOLEAN NOT NULL DEFAULT false;
