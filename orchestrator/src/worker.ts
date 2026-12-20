// Runs a Python worker: python -m workers.<name> --job job.json --out result.json (cwd = repo root).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Without `env` the command inherits this process's environment.
export type Spawn = (cmd: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<number>;

// Workers execute AI-written property code, so they get only these variables and never a token or key.
const WORKER_ENV = [
  "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG",
  "PYTHONPATH", "PYTHONHASHSEED", "VIRTUAL_ENV", "NP_PYTHON",
  "APPDATA", // Windows: Python finds `pip install --user` packages under %APPDATA%\Python
];
const workerEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(WORKER_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export class WorkerTimeoutError extends Error {}

// Absolute path of `path` (relative to the repo root); refused when it is outside the repo.
export function insideRepo(path: string): string {
  const full = resolve(ROOT, path);
  if (!full.startsWith(ROOT)) throw new Error(`'${path}' must be inside ${ROOT}`);
  return full;
}

// Writes <workDir>/<folder>/<id>.json and returns that path, relative to the repo root.
export function saveJson(workDir: string, folder: string, id: string, data: unknown): string {
  const path = `${workDir}/${folder}/${id.replace(/[^\w.#-]/g, "_")}.json`;
  mkdirSync(insideRepo(`${workDir}/${folder}`), { recursive: true });
  writeFileSync(insideRepo(path), `${JSON.stringify(data, null, 2)}\n`);
  return path;
}

// Runs a command from the repo root with a timeout and resolves with its exit code.
export const runCommand: Spawn = (cmd, args, cwd, timeoutMs, env) =>
  new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env, stdio: "inherit" });
    let timedOut = false;
    const t = setTimeout(() => ((timedOut = true), p.kill()), timeoutMs);
    p.on("error", reject);
    p.on("close", (code) => {
      clearTimeout(t);
      if (timedOut) reject(new WorkerTimeoutError(`${cmd} ${args.join(" ")} timed out after ${timeoutMs / 1000}s`));
      else resolve(code ?? 1);
    });
  });

// dir holds job.json and result.json. If the same job already has a result there, it is reused (no double work).
export async function runWorker<T = unknown>(name: string, job: unknown, dir: string, timeoutS = 600, run: Spawn = runCommand, binsFirst = false): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const jobPath = join(dir, "job.json");
  const outPath = join(dir, "result.json");
  const jobText = JSON.stringify(job, null, 2);
  if (existsSync(outPath) && existsSync(jobPath) && readFileSync(jobPath, "utf8") === jobText) {
    return JSON.parse(readFileSync(outPath, "utf8"));
  }
  rmSync(outPath, { force: true });
  writeFileSync(jobPath, jobText);
  const python = process.env.NP_PYTHON || "python";
  // Only the prover knows --bins-first: it aims the search at input categories no earlier round hit.
  const args = ["-m", `workers.${name}`, "--job", jobPath, "--out", outPath, ...(binsFirst ? ["--bins-first"] : [])];
  const code = await run(python, args, ROOT, timeoutS * 1000, workerEnv());
  if (code !== 0) throw new Error(`worker ${name} exited ${code}`);
  return JSON.parse(readFileSync(outPath, "utf8"));
}
