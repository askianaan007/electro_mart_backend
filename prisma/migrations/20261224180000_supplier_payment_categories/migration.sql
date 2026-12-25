-- AlterTable
ALTER TABLE "SupplierPayment" ADD COLUMN     "categoryId" TEXT;

-- CreateTable
CREATE TABLE "SupplierPaymentCategory" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "createdByAdminId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierPaymentCategory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierPaymentCategory_key_key" ON "SupplierPaymentCategory"("key");

-- CreateIndex
CREATE INDEX "SupplierPayment_categoryId_idx" ON "SupplierPayment"("categoryId");

-- AddForeignKey
ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "SupplierPaymentCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

