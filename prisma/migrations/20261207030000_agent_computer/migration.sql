-- A computer of the owner's that works as the tool's Claude Code agent, with its own connection code (additive: one new table).
CREATE TABLE "AgentComputer" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agent" TEXT NOT NULL DEFAULT 'claude-code',
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "AgentComputer_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AgentComputer_keyHash_key" ON "AgentComputer"("keyHash");
CREATE INDEX "AgentComputer_organizationId_agent_idx" ON "AgentComputer"("organizationId", "agent");

ALTER TABLE "AgentComputer" ADD CONSTRAINT "AgentComputer_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
