import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { AgentId } from "@/lib/team/roster";

/**
 * The record of one piece of work by an agent. Saving never throws into the
 * caller: an agent's work is not lost because its record could not be written,
 * and a failed record never breaks the scheduler tick.
 */
export interface AgentRunInput {
  organizationId: string;
  agent: AgentId;
  clientId?: string | null;
  period?: string | null;
  status?: "ok" | "failed";
  provider: "anthropic" | "rules";
  model?: string | null;
  headline: string;
  output: unknown;
  facts?: unknown;
  tasksCreated?: number;
  tokensUsed?: number;
  costEstimate?: number;
  error?: string | null;
}

export async function saveAgentRun(input: AgentRunInput): Promise<string | null> {
  try {
    const run = await prisma.agentRun.create({
      data: {
        organizationId: input.organizationId,
        agent: input.agent,
        clientId: input.clientId ?? null,
        period: input.period ?? null,
        status: input.status ?? "ok",
        provider: input.provider,
        model: input.model ?? null,
        headline: input.headline.slice(0, 300),
        output: (input.output ?? {}) as Prisma.InputJsonValue,
        facts: input.facts === undefined ? undefined : (input.facts as Prisma.InputJsonValue),
        tasksCreated: input.tasksCreated ?? 0,
        tokensUsed: input.tokensUsed ?? null,
        costEstimate: input.costEstimate ?? null,
        error: input.error ? input.error.slice(0, 500) : null,
      },
      select: { id: true },
    });
    return run.id;
  } catch {
    return null;
  }
}

/** YYYY-MM-DD (UTC) */
export function dayKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}
