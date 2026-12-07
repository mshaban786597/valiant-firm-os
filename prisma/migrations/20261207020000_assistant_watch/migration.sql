-- A standing request the owner gave the Assistant, e.g. "send me this report when it is final" (additive: one new table).
CREATE TABLE "AssistantWatch" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "clientId" TEXT,
    "subject" TEXT NOT NULL,
    "deliver" TEXT NOT NULL DEFAULT 'both',
    "status" TEXT NOT NULL DEFAULT 'waiting',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "outcome" TEXT,
    "requestedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "doneAt" TIMESTAMP(3),

    CONSTRAINT "AssistantWatch_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AssistantWatch_organizationId_status_idx" ON "AssistantWatch"("organizationId", "status");

ALTER TABLE "AssistantWatch" ADD CONSTRAINT "AssistantWatch_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
