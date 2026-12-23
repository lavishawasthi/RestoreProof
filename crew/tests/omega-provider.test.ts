import { createOmega } from "@future-agi/omega-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { createLiveOmegaDiagnosisRunner } from "../src/agents.js";

vi.mock(import("@future-agi/omega-sdk"), async (importOriginal) => {
  const sdk = await importOriginal();
  return { ...sdk, createOmega: vi.fn(sdk.createOmega) };
});

afterEach(() => vi.unstubAllEnvs());

it("registers Gemini and gives both live Omega agents the normalized model", () => {
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("GOOGLE_API_KEY", "");
  vi.stubEnv("GEMINI_API_KEY", "test-key-for-provider-construction");
  vi.stubEnv("RP_OMEGA_MODEL", "google/gemini-2.5-flash");

  createLiveOmegaDiagnosisRunner();

  const model = "google:gemini-2.5-flash";
  expect(createOmega).toHaveBeenCalledWith({
    providers: [expect.objectContaining({ id: model })],
    agents: [
      expect.objectContaining({ spec: expect.objectContaining({ id: "investigator", model }) }),
      expect.objectContaining({ spec: expect.objectContaining({ id: "repair-coordinator", model }) })
    ]
  });
});
