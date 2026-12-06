-- Pictures of a lead's home page for the Researcher's design review (additive: one new table).
CREATE TABLE "LeadScreenshot" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "view" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "mediaType" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadScreenshot_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "LeadScreenshot_leadId_view_key" ON "LeadScreenshot"("leadId", "view");
CREATE INDEX "LeadScreenshot_organizationId_idx" ON "LeadScreenshot"("organizationId");

ALTER TABLE "LeadScreenshot" ADD CONSTRAINT "LeadScreenshot_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeadScreenshot" ADD CONSTRAINT "LeadScreenshot_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
