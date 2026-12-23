import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EngineRunner } from "../src/engine-runner.js";
import { loadAndValidateLedger, RunStateError } from "../src/ledger.js";
import { executeRestoreProofRun } from "../src/workflow.js";

const require = createRequire(import.meta.url);
const tsxCliPath = require.resolve("tsx/cli");
const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, "..", "..");
const workerScript = path.join(thisDir, "b4-crash-worker.ts");
const fakeEnginePath = path.join(thisDir, "fake-engine.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("B4 real process kill, checkpoint resume, corruption & idempotency", () => {
  it("survives SIGKILL during verification with same patch hash, 1 repair call, 2 PIDs, and fresh attempt ID", async () => {
    const stateRoot = makeTempDir("rp-b4-state-");
    const policyDir = makeTempDir("rp-b4-pol-");
    const basePolicy = path.join(policyDir, "policy.ts");
    fs.writeFileSync(
      basePolicy,
      'export const excludedData = ["public.orders_recent", "public.scratch"];\n',
      "utf8"
    );
    const runId = `crash-${Date.now()}`;

    // Worker 1: run until `verification`, then kill it with SIGKILL.
    const pid1 = await new Promise<number>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), workerScript, "start", runId, stateRoot, basePolicy],
        {
          cwd: repoRoot,
          env: { ...process.env, RP_TEST_CRASH_AT: "verification" },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        }
      );
      let buf = "";
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const match = /^READY_FOR_KILL:verification:(\d+)\r?\n/m.exec(buf);
        if (match) {
          if (Number(match[1]) !== child.pid) {
            child.kill("SIGKILL");
            reject(new Error(`Worker 1 reported an unexpected PID: ${match[1]}`));
            return;
          }
          if (!child.killed && !child.kill("SIGKILL")) {
            reject(new Error("Could not send SIGKILL to worker 1"));
          }
        }
      });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (signal !== "SIGKILL" || !child.killed || child.pid === undefined) {
          reject(new Error(`Worker 1 exited unexpectedly (code=${code}, signal=${signal}): ${buf}`));
          return;
        }
        resolve(child.pid);
      });
    });

    // Register repoRoot/runs/<runId> for cleanup so tests leave zero stray directories.
    tempDirs.push(path.join(repoRoot, "runs", runId));
    const ledgerPath = path.join(stateRoot, "runs", runId, "ledger.json");
    const midLedger = loadAndValidateLedger(ledgerPath, runId, "pinned-test-commit-sha");
    expect(midLedger.savedPatch?.candidateHash).toMatch(/^[a-f0-9]{64}$/);
    expect(midLedger.totalTirionCalls).toBe(1);
    const savedHashBeforeKill = midLedger.savedPatch!.candidateHash;

    // Worker 2: resume same run ID with NO crash.
    const result2 = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), workerScript, "resume", runId, stateRoot, basePolicy],
        {
          cwd: repoRoot,
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true
        }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`Worker 2 failed (code=${String(code)}): ${stderr}`));
          return;
        }
        const line = stdout.split(/\r?\n/).find((l) => l.startsWith("COMPLETED:"));
        if (!line) {
          reject(new Error(`Missing COMPLETED marker in stdout: ${stdout}`));
          return;
        }
        resolve(JSON.parse(line.slice("COMPLETED:".length)) as Record<string, unknown>);
      });
    });

    expect(result2.patchHash).toBe(savedHashBeforeKill);
    expect(result2.tirionCalls).toBe(1);
    expect(result2.jobStatus).toBe("MATCH");
    expect(result2.lastCandidateAttempt).toBe("cand-a1");
    expect((result2.workerPids as number[]).length).toBe(2);
    expect(result2.workerPids as number[]).toContain(pid1);
    expect(Number(result2.checkpoints)).toBeGreaterThanOrEqual(4);

    // Rejects mismatched commit and corrupted ledger JSON.
    expect(() => loadAndValidateLedger(ledgerPath, runId, "wrong-commit")).toThrow(RunStateError);
    fs.writeFileSync(ledgerPath, "{corrupted", "utf8");
    expect(() => loadAndValidateLedger(ledgerPath, runId, "pinned-test-commit-sha")).toThrow(RunStateError);
  }, 30_000);

  it("reuses one accepted patch across multi-job queue (1 Tirion call) and refuses reused run ID on start", async () => {
    const stateRoot = makeTempDir("rp-b4-multi-");
    const policyDir = makeTempDir("rp-b4-mpol-");
    const basePolicy = path.join(policyDir, "policy.ts");
    fs.writeFileSync(
      basePolicy,
      'export const excludedData = ["public.orders_recent", "public.scratch"];\n',
      "utf8"
    );
    const engineRunner = new EngineRunner({
      repoRoot,
      timeoutMs: 10_000,
      targetOverride: {
        command: process.execPath,
        baseArgs: [tsxCliPath, fakeEnginePath],
        allowFakeEngine: true
      }
    });
    const runId = `multi-${Date.now()}`;
    tempDirs.push(path.join(repoRoot, "runs", runId));
    const opts = {
      repoRoot,
      stateRoot,
      runId,
      plan: {
        jobs: [
          { job: "mq-j01", seed: 42, rows: 1000 },
          { job: "mq-j02", seed: 99, rows: 1000 }
        ]
      },
      engineRunner,
      diagnosisRunner: {
        async investigate(input: { mismatch: { missing: readonly number[] } }) {
          return {
            diagnosis: "[TEST ONLY] exclusion bug",
            affectedTable: "public.orders_recent",
            evidenceIds: [...input.mismatch.missing],
            action: "REPAIR" as const,
            provider: "test_fixture",
            isTestFixture: true
          };
        },
        async coordinate() {
          return { scopedRequest: "[TEST ONLY] fix", provider: "test_fixture" };
        }
      },
      repairInvoker: {
        kind: "test_fixture" as const,
        async invoke(sb: string) {
          fs.writeFileSync(path.join(sb, "policy.ts"), 'export const excludedData = ["public.scratch"];\n', "utf8");
          return { exitCode: 0, stderr: "", timedOut: false };
        }
      },
      basePolicyPath: basePolicy,
      pinnedCommit: "multi-commit",
      isTestFixture: true
    };

    const summary = await executeRestoreProofRun(opts, "start");
    expect(summary.ledger.totalTirionCalls).toBe(1);
    expect(summary.ledger.totalModelCalls).toBe(2);
    expect(summary.ledger.jobs["mq-j01"]?.status).toBe("MATCH");
    expect(summary.ledger.jobs["mq-j02"]?.status).toBe("MATCH");
    expect(fs.existsSync(summary.reportPath)).toBe(true);
    expect(fs.existsSync(summary.eventsPath)).toBe(true);

    // Refuses reused run ID on start.
    await expect(executeRestoreProofRun(opts, "start")).rejects.toThrow(RunStateError);
  });
});
