import { leadScoreOutputSchema, type LeadScoreOutput } from "@/lib/schemas/lead-score";
import type { OutreachOutput } from "@/lib/schemas/outreach";
import { outreachOutputSchema } from "@/lib/schemas/outreach";
import type { ProposalOutput } from "@/lib/schemas/proposal";
import { proposalOutputSchema } from "@/lib/schemas/proposal";
import type { ContentBriefOutput } from "@/lib/schemas/content-brief";
import { contentBriefOutputSchema } from "@/lib/schemas/content-brief";
import type { ReportSummaryOutput } from "@/lib/schemas/report-summary";
import { reportSummaryOutputSchema } from "@/lib/schemas/report-summary";
import type { HealthRiskOutput } from "@/lib/schemas/health-risk";
import { healthRiskOutputSchema } from "@/lib/schemas/health-risk";
import type { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { claudeCostUsd, claudeText, extractJson, type ClaudeEffort, type ClaudeImage } from "@/lib/ai/claude";

/** What a call may add to the plain text: pictures to look at, and a model other than the usual one. */
export interface AiExtras {
  images?: ClaudeImage[];
  model?: string;
}

async function anthropicJson(system: string, user: string, effort: ClaudeEffort, schema: z.ZodType, extras: AiExtras = {}) {
  // The reply is constrained to the same schema it is checked against below.
  const jsonSchema = zodOutputFormat(schema).schema as Record<string, unknown>;
  const reply = await claudeText({ system, user, effort, jsonSchema, images: extras.images, model: extras.model });
  if (!reply || !reply.ok) return null;
  const json = extractJson(reply.text);
  if (json === null) return null;
  return {
    json,
    model: reply.model,
    tokensUsed: reply.inputTokens + reply.outputTokens,
    costEstimate: claudeCostUsd(reply.model, reply.inputTokens, reply.outputTokens),
  };
}

async function llmJson(system: string, user: string, schema: z.ZodType, effort: ClaudeEffort = "medium", extras: AiExtras = {}) {
  const claude = await anthropicJson(system, user, effort, schema, extras);
  if (claude) return { provider: "anthropic" as const, ...claude };
  return null;
}

/**
 * One structured reply for any schema: the reply is constrained to the schema
 * and checked against it again here. Null when Claude is not connected, the
 * call failed or the reply does not fit, so the caller uses its built-in rules.
 */
export async function aiStructured<T>(
  system: string,
  user: string,
  schema: z.ZodType<T>,
  effort: ClaudeEffort = "medium",
  extras: AiExtras = {},
): Promise<{ provider: "anthropic"; value: T; model?: string; tokensUsed?: number; costEstimate?: number } | null> {
  const got = await llmJson(system, user, schema, effort, extras);
  if (!got) return null;
  const parsed = schema.safeParse(got.json);
  if (!parsed.success) return null;
  return { provider: got.provider, value: parsed.data, model: got.model, tokensUsed: got.tokensUsed, costEstimate: got.costEstimate };
}

export async function aiLeadScoreJson(
  system: string,
  user: string,
): Promise<{ provider: "anthropic"; value: LeadScoreOutput; tokensUsed?: number; costEstimate?: number } | null> {
  const got = await llmJson(system, user, leadScoreOutputSchema, "low");
  if (!got) return null;
  const parsed = leadScoreOutputSchema.safeParse(got.json);
  if (!parsed.success) return null;
  return { provider: got.provider, value: parsed.data, tokensUsed: got.tokensUsed, costEstimate: got.costEstimate };
}

export async function aiOutreachJson(system: string, user: string) {
  const got = await llmJson(system, user, outreachOutputSchema);
  if (!got) return null;
  const parsed = outreachOutputSchema.safeParse(got.json);
  if (!parsed.success) return null;
  return { provider: got.provider, value: parsed.data as OutreachOutput, tokensUsed: got.tokensUsed, costEstimate: got.costEstimate };
}

export async function aiProposalJson(system: string, user: string) {
  const got = await llmJson(system, user, proposalOutputSchema);
  if (!got) return null;
  const parsed = proposalOutputSchema.safeParse(got.json);
  if (!parsed.success) return null;
  return { provider: got.provider, value: parsed.data as ProposalOutput, tokensUsed: got.tokensUsed, costEstimate: got.costEstimate };
}

export async function aiContentBriefJson(system: string, user: string) {
  const got = await llmJson(system, user, contentBriefOutputSchema);
  if (!got) return null;
  const parsed = contentBriefOutputSchema.safeParse(got.json);
  if (!parsed.success) return null;
  return { provider: got.provider, value: parsed.data as ContentBriefOutput, tokensUsed: got.tokensUsed, costEstimate: got.costEstimate };
}

export async function aiReportSummaryJson(system: string, user: string) {
  const got = await llmJson(system, user, reportSummaryOutputSchema);
  if (!got) return null;
  const parsed = reportSummaryOutputSchema.safeParse(got.json);
  if (!parsed.success) return null;
  return { provider: got.provider, value: parsed.data as ReportSummaryOutput, tokensUsed: got.tokensUsed, costEstimate: got.costEstimate };
}

export async function aiHealthRiskJson(system: string, user: string) {
  const got = await llmJson(system, user, healthRiskOutputSchema, "low");
  if (!got) return null;
  const parsed = healthRiskOutputSchema.safeParse(got.json);
  if (!parsed.success) return null;
  return { provider: got.provider, value: parsed.data as HealthRiskOutput, tokensUsed: got.tokensUsed, costEstimate: got.costEstimate };
}
