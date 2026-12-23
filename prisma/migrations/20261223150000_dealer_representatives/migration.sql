-- Representatives in charge of a customer; a customer can have several.
-- Adds a table only. No existing row is changed.
CREATE TABLE "DealerRepresentative" (
    "dealerId" TEXT NOT NULL,
    "representativeId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DealerRepresentative_pkey" PRIMARY KEY ("dealerId","representativeId")
);

CREATE INDEX "DealerRepresentative_representativeId_idx" ON "DealerRepresentative"("representativeId");

ALTER TABLE "DealerRepresentative" ADD CONSTRAINT "DealerRepresentative_dealerId_fkey" FOREIGN KEY ("dealerId") REFERENCES "Dealer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DealerRepresentative" ADD CONSTRAINT "DealerRepresentative_representativeId_fkey" FOREIGN KEY ("representativeId") REFERENCES "Representative"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Carry over the representative each rep portal customer already has.
INSERT INTO "DealerRepresentative" ("dealerId", "representativeId")
SELECT "dealerId", "assignedRepId" FROM "CustomerProfile" WHERE "assignedRepId" IS NOT NULL
ON CONFLICT DO NOTHING;
