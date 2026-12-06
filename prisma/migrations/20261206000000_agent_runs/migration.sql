-- One piece of work done by a member of the AI team (additive: a new table only).
-- CreateTable
CREATE TABLE "AgentRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agent" TEXT NOT NULL,
    "clientId" TEXT,
    "period" TEXT,
    "status" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT,
    "headline" TEXT NOT NULL,
    "output" JSONB NOT NULL,
    "facts" JSONB,
    "tasksCreated" INTEGER NOT NULL DEFAULT 0,
    "tokensUsed" INTEGER,
    "costEstimate" DECIMAL(12,4),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentRun_organizationId_agent_createdAt_idx" ON "AgentRun"("organizationId", "agent", "createdAt");

-- CreateIndex
CREATE INDEX "AgentRun_organizationId_clientId_agent_createdAt_idx" ON "AgentRun"("organizationId", "clientId", "agent", "createdAt");

-- AddForeignKey
ALTER TABLE "AgentRun" ADD CONSTRAINT "AgentRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentRun" ADD CONSTRAINT "AgentRun_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE SET NULL ON UPDATE CASCADE;

