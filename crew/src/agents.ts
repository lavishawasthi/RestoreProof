import { createProviderFromModel } from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";
import type { CheckMatchResult, CheckMismatchResult, ErrorResult } from "./contract.js";
import { redactText } from "./contract.js";

export const KNOWN_DEFECT_TABLE = "public.orders_recent" as const;
export const PRESERVED_EXCLUSION_TABLE = "public.scratch" as const;

export const BASE_POLICY_EXACT_REGEX =
  /^export const excludedData = \[[ \t]*"public\.orders_recent"[ \t]*,[ \t]*"public\.scratch"[ \t]*\];[ \t\r\n]*$/;

export const REPAIRED_POLICY_EXACT_REGEX =
  /^export const excludedData = \[[ \t]*"public\.scratch"[ \t]*\];[ \t\r\n]*$/;

export type InvestigatorAction = "REPAIR" | "ESCALATE";

export interface InvestigatorInput {
  readonly job: string;
  readonly mismatch: CheckMismatchResult;
  readonly referenceSummary: {
    readonly expectedRows: number;
    readonly referenceHash: string;
  };
  readonly basePolicyText: string;
}

export interface InvestigatorDiagnosis {
  readonly diagnosis: string;
  readonly affectedTable: string;
  readonly evidenceIds: readonly number[];
  readonly action: InvestigatorAction;
  readonly traceId?: string;
  readonly provider: string;
  readonly isTestFixture?: boolean;
}

export type GuardDecision =
  | { readonly decision: "ROUTE_REPORT"; readonly reason: string }
  | { readonly decision: "NEEDS_REVIEW"; readonly reason: string }
  | { readonly decision: "ESCALATE"; readonly reason: string }
  | {
      readonly decision: "PERMIT_REPAIR";
      readonly reason: string;
      readonly affectedTable: typeof KNOWN_DEFECT_TABLE;
      readonly repairPrompt: string;
      readonly evidenceIds: readonly number[];
    };

export interface DiagnosisRunner {
  investigate(input: InvestigatorInput): Promise<InvestigatorDiagnosis>;
  coordinate(
    input: InvestigatorInput,
    diagnosis: InvestigatorDiagnosis
  ): Promise<{ readonly scopedRequest: string; readonly traceId?: string; readonly provider: string }>;
}

export class ModelUnavailableError extends Error {
  readonly code = "MODEL_UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "ModelUnavailableError";
  }
}

export function detectConfiguredModelProvider(): {
  readonly provider: "openai" | "anthropic" | "google";
  readonly envKey: string;
  readonly model: string;
} | null {
  if (process.env.OPENAI_API_KEY?.trim()) {
    return {
      provider: "openai",
      envKey: "OPENAI_API_KEY",
      model: process.env.RP_OMEGA_MODEL?.trim() || "openai/gpt-4o-mini"
    };
  }
  if (process.env.ANTHROPIC_API_KEY?.trim()) {
    return {
      provider: "anthropic",
      envKey: "ANTHROPIC_API_KEY",
      model: process.env.RP_OMEGA_MODEL?.trim() || "anthropic/claude-3-5-sonnet-latest"
    };
  }
  const googleKey = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
  if (googleKey) {
    return {
      provider: "google",
      envKey: process.env.GEMINI_API_KEY?.trim() ? "GEMINI_API_KEY" : "GOOGLE_API_KEY",
      model: process.env.RP_OMEGA_MODEL?.trim() || "google/gemini-2.5-flash"
    };
  }
  return null;
}

/**
 * Validates raw JSON output from the Investigator Omega agent.
 */
export function parseInvestigatorDiagnosis(
  rawText: string,
  meta: { readonly provider: string; readonly traceId?: string; readonly isTestFixture?: boolean }
): InvestigatorDiagnosis {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `Investigator returned invalid JSON: ${redactText(err instanceof Error ? err.message : String(err))}`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Investigator diagnosis must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.diagnosis !== "string" || obj.diagnosis.trim().length === 0) {
    throw new Error("Investigator diagnosis requires non-empty string 'diagnosis'");
  }
  if (typeof obj.affectedTable !== "string" || obj.affectedTable.trim().length === 0) {
    throw new Error("Investigator diagnosis requires non-empty string 'affectedTable'");
  }
  if (
    !Array.isArray(obj.evidenceIds) ||
    !obj.evidenceIds.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id >= 0)
  ) {
    throw new Error("Investigator diagnosis requires integer array 'evidenceIds'");
  }
  if (obj.action !== "REPAIR" && obj.action !== "ESCALATE") {
    throw new Error("Investigator diagnosis 'action' must be 'REPAIR' or 'ESCALATE'");
  }
  return {
    diagnosis: redactText(obj.diagnosis.trim()),
    affectedTable: obj.affectedTable.trim(),
    evidenceIds: [...obj.evidenceIds].sort((a, b) => a - b),
    action: obj.action,
    provider: meta.provider,
    ...(meta.traceId !== undefined ? { traceId: meta.traceId } : {}),
    ...(meta.isTestFixture !== undefined ? { isTestFixture: meta.isTestFixture } : {})
  };
}

/**
 * Deterministic guard executed after baseline check / Investigator diagnosis.
 * A model can NEVER declare success or broaden the repair boundary.
 */
export function evaluateRepairGuard(params: {
  readonly baseline: CheckMatchResult | CheckMismatchResult | ErrorResult;
  readonly basePolicyText: string;
  readonly diagnosis?: InvestigatorDiagnosis;
  readonly sonarFindings?: readonly string[];
}): GuardDecision {
  if (params.baseline.status === "MATCH") {
    return {
      decision: "ROUTE_REPORT",
      reason: "Clean baseline MATCH; skipping diagnosis and repair"
    };
  }
  if (params.baseline.status === "ERROR") {
    return {
      decision: "NEEDS_REVIEW",
      reason: `Engine ERROR (${params.baseline.code}) cannot be repaired automatically`
    };
  }
  if (params.baseline.restoreOk !== true) {
    return {
      decision: "NEEDS_REVIEW",
      reason: "Restore did not succeed; refusing repair"
    };
  }
  if (
    params.baseline.missing.length === 0 ||
    params.baseline.extra.length > 0 ||
    params.baseline.changed.length > 0
  ) {
    return {
      decision: "ESCALATE",
      reason: "Unexplained row delta (requires pure missing rows with empty extra and changed)"
    };
  }
  if (!BASE_POLICY_EXACT_REGEX.test(params.basePolicyText)) {
    return {
      decision: "ESCALATE",
      reason: "Base policy does not match the single permitted excludedData boundary"
    };
  }
  if (!params.diagnosis) {
    return {
      decision: "ESCALATE",
      reason: "Missing Investigator diagnosis"
    };
  }
  if (params.diagnosis.action !== "REPAIR") {
    return {
      decision: "ESCALATE",
      reason: `Investigator proposed ${params.diagnosis.action}: ${params.diagnosis.diagnosis}`
    };
  }
  if (params.diagnosis.affectedTable !== KNOWN_DEFECT_TABLE) {
    return {
      decision: "ESCALATE",
      reason: `Affected table '${params.diagnosis.affectedTable}' is outside permitted boundary (${KNOWN_DEFECT_TABLE})`
    };
  }

  const evidenceIds = params.baseline.missing;
  const findingsSection =
    params.sonarFindings && params.sonarFindings.length > 0
      ? `\nAddress these SonarQube findings without changing the permitted policy scope:\n- ${params.sonarFindings.join("\n- ")}`
      : "";

  const repairPrompt = [
    "Fix ONLY the file `policy.ts` in the current directory.",
    "Observed defect: PostgreSQL backup/restore succeeded (restoreOk=true),",
    `but ${evidenceIds.length} paid order IDs were missing from public.shop_orders: [${evidenceIds.join(", ")}].`,
    `Root cause: "${KNOWN_DEFECT_TABLE}" is listed in excludedData.`,
    `Required change: Remove "${KNOWN_DEFECT_TABLE}" from excludedData while preserving "${PRESERVED_EXCLUSION_TABLE}".`,
    'Exact expected file content: export const excludedData = ["public.scratch"];',
    "Do not create new files, delete files, create symlinks, add comments, or modify any other code.",
    findingsSection
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return {
    decision: "PERMIT_REPAIR",
    reason: `Deterministic guard approved scoped removal of ${KNOWN_DEFECT_TABLE} while preserving ${PRESERVED_EXCLUSION_TABLE}`,
    affectedTable: KNOWN_DEFECT_TABLE,
    repairPrompt,
    evidenceIds
  };
}

/**
 * Builds the two restricted Omega agents (no DB creds, no shell tools).
 */
export function createRestoreProofOmegaAgents(modelName: string) {
  const investigator = agent({
    id: "investigator",
    name: "RestoreProof Investigator",
    description: "Read-only investigator diagnosing missing restored orders from sanitized evidence.",
    model: modelName,
    tools: [],
    instructions: [
      "You are the RestoreProof Investigator.",
      "You receive a validated backup/restore mismatch JSON, reference summary, and export policy text.",
      "You have NO database credentials and NO shell access.",
      "Return ONLY a strict JSON object with keys:",
      '  "diagnosis": concise explanation string,',
      '  "affectedTable": table name string (e.g. "public.orders_recent"),',
      '  "evidenceIds": sorted integer array of missing order IDs,',
      '  "action": "REPAIR" (only if the defect is clearly public.orders_recent being excluded while public.scratch is preserved) or "ESCALATE".'
    ].join("\n")
  });

  const repairCoordinator = agent({
    id: "repair-coordinator",
    name: "RestoreProof Repair Coordinator",
    description: "Coordinates a tightly scoped export-policy repair request from an approved diagnosis.",
    model: modelName,
    tools: [],
    instructions: [
      "You are the RestoreProof Repair Coordinator.",
      "You consume the Investigator diagnosis and produce a concise, scoped repair instruction for Tirion.",
      "Only permit removing public.orders_recent while preserving public.scratch in policy.ts.",
      "Never claim success or request database access, shell commands, or changes to any other file."
    ].join("\n")
  });

  return { investigator, repairCoordinator };
}

/**
 * Creates a live Omega-backed DiagnosisRunner using configured provider credentials.
 * Refuses to run (throws ModelUnavailableError) when no LLM API key is present.
 */
export function createLiveOmegaDiagnosisRunner(): DiagnosisRunner {
  const detected = detectConfiguredModelProvider();
  if (!detected) {
    throw new ModelUnavailableError(
      "No LLM API key configured (OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY / GOOGLE_API_KEY). Live Omega diagnosis is BLOCKED."
    );
  }

  const model = detected.model.replace(/^([^:/]+)\//, "$1:");
  const provider = createProviderFromModel(model);
  const { investigator, repairCoordinator } = createRestoreProofOmegaAgents(model);
  const app = createOmega({
    providers: [provider],
    agents: [investigator, repairCoordinator]
  });

  return {
    async investigate(input: InvestigatorInput): Promise<InvestigatorDiagnosis> {
      const prompt = JSON.stringify({
        job: input.job,
        referenceSummary: input.referenceSummary,
        mismatch: {
          status: input.mismatch.status,
          restoreOk: input.mismatch.restoreOk,
          expected: input.mismatch.expected,
          actual: input.mismatch.actual,
          missing: input.mismatch.missing,
          extra: input.mismatch.extra,
          changed: input.mismatch.changed,
          referenceHash: input.mismatch.referenceHash,
          policyHash: input.mismatch.policyHash,
          dumpHash: input.mismatch.dumpHash
        },
        basePolicy: input.basePolicyText
      });

      const run = await app.run("investigator", prompt);
      const rawContent =
        typeof run.content === "string" ? run.content : JSON.stringify(run.content);
      return parseInvestigatorDiagnosis(rawContent, {
        provider: detected.provider,
        ...(run.traceId ? { traceId: run.traceId } : {})
      });
    },

    async coordinate(input: InvestigatorInput, diagnosis: InvestigatorDiagnosis) {
      const prompt = JSON.stringify({
        job: input.job,
        diagnosis,
        basePolicy: input.basePolicyText,
        allowedEdit: 'Remove "public.orders_recent" and preserve "public.scratch" in policy.ts only.'
      });
      const run = await app.run("repair-coordinator", prompt);
      const rawContent =
        typeof run.content === "string" ? run.content : JSON.stringify(run.content);
      return {
        scopedRequest: redactText(rawContent),
        ...(run.traceId ? { traceId: run.traceId } : {}),
        provider: detected.provider
      };
    }
  };
}
