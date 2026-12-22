import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

export type RunResult = { code: number; stdout: string; stderr: string };
export type Runner = (args: string[]) => Promise<RunResult>;

export class TirionError extends Error {}
export class TirionTimeoutError extends Error {}
export class PlanLimitError extends Error {}

// USD per million tokens (Tirion's reference rates). Covered by the Claude plan, not billed.
const PRICE_PER_MTOK: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
};
const DEFAULT_PRICE = PRICE_PER_MTOK["claude-opus-5-5"];
export const PLAN_LIMIT = /usage limit|plan limit|limit reached/i;

// Absolute path to the tirion executable, from TIRION_BIN, so a PATH entry cannot substitute another program.
function tirionBin(): string {
  const bin = process.env.TIRION_BIN;
  if (!bin || !isAbsolute(bin)) throw new TirionError("set TIRION_BIN to the absolute path of the tirion executable");
  return bin;
}

const defaultRunner: Runner = (args) =>
  new Promise((resolve, reject) => {
    const p = spawn(tirionBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });

/** One answered Tirion call. cost_usd is Tirion's own estimate from its result JSON, else one from the tokens. */
export type AiCall = { stage: string; cost_usd: number; session_id: string };
let aiCallListener: ((call: AiCall) => void) | undefined;

/** The pipeline logs each call as an "ai_call" run event, so the morning report can count them per stage. */
export function onAiCall(listener: ((call: AiCall) => void) | undefined): void {
  aiCallListener = listener;
}

export async function askTirion(
  opts: { prompt: string; files: string[]; cwd: string; mode: string; timeoutS: number; stage?: string },
  run: Runner = defaultRunner,
): Promise<{ final_text: string; session_id: string; estimated_cost: number }> {
  // A prompt starting with "@" would be read as a file path; "@@" makes it literal.
  const prompt = opts.prompt.startsWith("@") ? `@${opts.prompt}` : opts.prompt;
  const args = [
    "-p", prompt,
    ...opts.files.flatMap((f) => ["-p", `@${f}`]),
    "--prompt-permission-mode", "fail-on-ask",
    "--format", "result-json",
    "--timeout", String(opts.timeoutS),
    "--cd", opts.cwd,
  ];
  if (opts.mode === "ask") args.push("--mode", "ask");

  let r = await run(args);
  if (r.code === 75) r = await run(args); // connection lost: retry once

  if (r.code !== 0 && PLAN_LIMIT.test(r.stdout + r.stderr)) {
    throw new PlanLimitError(`tirion: Claude plan usage limit: ${r.stderr.trim() || r.stdout.trim()}`);
  }
  if (r.code === 143) throw new TirionTimeoutError(`tirion timed out after ${opts.timeoutS}s`);
  if (r.code !== 0) throw new TirionError(`tirion exited ${r.code}: ${r.stderr.trim() || r.stdout.trim()}`);

  const out = JSON.parse(r.stdout);
  const usage = out.usage?.session ?? {};
  const price = PRICE_PER_MTOK[out.effective_model] ?? DEFAULT_PRICE;
  const estimated_cost = ((usage.input_tokens ?? 0) * price.input + (usage.output_tokens ?? 0) * price.output) / 1e6;
  const micros = out.cost?.estimated_usd_micros;
  const cost_usd = typeof micros === "number" ? micros / 1e6 : estimated_cost;
  aiCallListener?.({ stage: opts.stage ?? "unknown", cost_usd, session_id: out.session_id ?? "" });
  return { final_text: out.final_text ?? "", session_id: out.session_id ?? "", estimated_cost };
}
