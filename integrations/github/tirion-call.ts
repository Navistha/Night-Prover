// The one place that starts Tirion, so it can be swapped for the shared askTirion helper.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

export interface TirionRequest {
  worktree: string;
  propertyFile: string;
  instruction: string;
  timeoutSeconds: number;
}

export interface TirionResult {
  exitCode: number;
  failure?: string; // set when the run did not complete
  text?: string; // Tirion's final reply
  sessionId?: string;
  costUsd?: number;
}

export type TirionCall = (request: TirionRequest) => Promise<TirionResult>;

interface Cost {
  estimated_usd_micros?: number | null;
}

interface ResultJson {
  session_id?: string | null;
  exit_classification?: string;
  final_text?: string | null;
  outcome?: { status?: string; reason?: string | null };
  error?: unknown;
  cost?: Cost | null;
}

function tirion(args: string[], cwd: string, timeoutSeconds: number) {
  const env = { ...process.env };
  delete env.SONAR_TOKEN;
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
    const options = { cwd, env, timeout: timeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024, windowsHide: true };
    const child = execFile("tirion", args, options, (error, stdout, stderr) => {
      const exitCode = !error ? 0 : typeof error.code === "number" ? error.code : 1;
      // A numeric code means Tirion ran and reported for itself; anything else never got that far.
      const problem = error && typeof error.code !== "number" ? `${error.code ?? error.signal ?? "could not run"}\n` : "";
      resolve({ exitCode, stdout, stderr: `${stderr}${problem}` });
    });
    child.stdin?.end();
  });
}

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function dollars(cost: Cost | null | undefined): number | undefined {
  const micros = cost?.estimated_usd_micros;
  return typeof micros === "number" ? micros / 1_000_000 : undefined;
}

async function savedCost(sessionId: string, cwd: string): Promise<number | undefined> {
  const { stdout } = await tirion(["sessions", "show", sessionId, "--json"], cwd, 60);
  return dollars(parseJson<{ data?: { metadata?: { cost?: Cost } } }>(stdout)?.data?.metadata?.cost);
}

/** Runs Tirion once, headless. Never throws for a failed run: read `failure`. */
export async function runTirion(request: TirionRequest): Promise<TirionResult> {
  // One prompt, not `-p @file -p instruction`: each -p is a separate turn, so Tirion would act on the
  // property before seeing the instruction, and looking outside the worktree ends a fail-on-ask run.
  const prompt =
    `${request.instruction}\n\n` +
    "Everything you need is in this folder and in the property below. Do not read, search or run anything outside " +
    "this folder. pytest and hypothesis are not installed here: do not install them or run the test, it is run afterwards.\n\n" +
    `Property:\n${readFileSync(request.propertyFile, "utf8")}`;
  const { exitCode, stdout, stderr } = await tirion(
    [
      "--cd", request.worktree,
      "-p", prompt,
      "--mode", "ask", // read-only: nobody can answer an edit permission prompt here, so the caller writes the file
      "--prompt-permission-mode", "fail-on-ask",
      "--format", "result-json",
      "--timeout", String(request.timeoutSeconds),
    ],
    request.worktree,
    request.timeoutSeconds + 60, // Tirion's own timeout should fire first
  );

  const lastError = stderr.trim().split(/\r?\n/).pop() ?? "";
  const result = parseJson<ResultJson>(stdout);
  if (!result) {
    return { exitCode, failure: `exit ${exitCode}, no readable JSON result${lastError ? `: ${lastError}` : ""}` };
  }

  const sessionId = result.session_id ?? undefined;
  const costUsd = dollars(result.cost) ?? (sessionId ? await savedCost(sessionId, request.worktree) : undefined);
  let failure: string | undefined;
  if (exitCode !== 0 || result.exit_classification !== "success") {
    const detail = typeof result.error === "string" ? result.error : result.error ? JSON.stringify(result.error) : lastError;
    failure = [`exit ${exitCode}`, result.exit_classification, result.outcome?.reason, detail].filter(Boolean).join(", ");
  }
  return { exitCode, failure, text: result.final_text ?? undefined, sessionId, costUsd };
}
