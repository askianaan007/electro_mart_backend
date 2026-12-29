-- Balance tracker: two new tables, read only by the balance sheet.
-- Additive only: no existing table, column or row is changed.
-- CreateEnum
CREATE TYPE "BalanceCheckKind" AS ENUM ('BASELINE', 'CHANGE');

-- CreateTable
CREATE TABLE "BalanceCheck" (
    "id" TEXT NOT NULL,
    "kind" "BalanceCheckKind" NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "windowFrom" TIMESTAMP(3),
    "windowTo" TIMESTAMP(3) NOT NULL,
    "previousUnexplained" DECIMAL(65,30),
    "unexplained" DECIMAL(65,30) NOT NULL,
    "change" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "lines" JSONB NOT NULL,
    "lineChanges" JSONB,
    "activityIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "activityCount" INTEGER NOT NULL DEFAULT 0,
    "trigger" TEXT,

    CONSTRAINT "BalanceCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BalanceCheckState" (
    "id" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "windowTo" TIMESTAMP(3) NOT NULL,
    "unexplained" DECIMAL(65,30) NOT NULL,
    "lines" JSONB NOT NULL,
    "recentIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BalanceCheckState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BalanceCheck_checkedAt_idx" ON "BalanceCheck"("checkedAt");

