-- The Researcher's review of a lead's website (additive: two nullable columns).
ALTER TABLE "Lead" ADD COLUMN "researchedAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN "researchClaimedAt" TIMESTAMP(3);
