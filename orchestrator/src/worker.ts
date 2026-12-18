// Runs a Python worker: python -m workers.<name> --job job.json --out result.json (cwd = repo root).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type Spawn = (cmd: string, args: string[], cwd: string, timeoutMs: number) => Promise<number>;

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const defaultSpawn: Spawn = (cmd, args, cwd, timeoutMs) =>
  new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, stdio: "inherit" });
    let timedOut = false;
    const t = setTimeout(() => ((timedOut = true), p.kill()), timeoutMs);
    p.on("error", reject);
    p.on("close", (code) => {
      clearTimeout(t);
      if (timedOut) reject(new Error(`${cmd} ${args.join(" ")} timed out after ${timeoutMs / 1000}s`));
      else resolve(code ?? 1);
    });
  });

// dir holds job.json and result.json. If the same job already has a result there, it is reused (no double work).
export async function runWorker<T = unknown>(name: string, job: unknown, dir: string, timeoutS = 600, run: Spawn = defaultSpawn): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const jobPath = join(dir, "job.json");
  const outPath = join(dir, "result.json");
  const jobText = JSON.stringify(job, null, 2);
  if (existsSync(outPath) && existsSync(jobPath) && readFileSync(jobPath, "utf8") === jobText) {
    return JSON.parse(readFileSync(outPath, "utf8"));
  }
  rmSync(outPath, { force: true });
  writeFileSync(jobPath, jobText);
  const python = process.env.PYTHON ?? "python";
  const code = await run(python, ["-m", `workers.${name}`, "--job", jobPath, "--out", outPath], ROOT, timeoutS * 1000);
  if (code !== 0) throw new Error(`worker ${name} exited ${code}`);
  return JSON.parse(readFileSync(outPath, "utf8"));
}
