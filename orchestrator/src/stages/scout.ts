import type { SpecInput, Target } from "../state/store.js";

// FAKE: will read the target checkout (target.include / exclude). Returns 2 functions.
export async function scout(_target: Target): Promise<SpecInput[]> {
  return ["clamp", "mean"].map((name) => ({
    target: `pkg/mathx.py::${name}`,
    source: `def ${name}(*args):\n    ...\n`,
    docstring: `Fake ${name}.`,
    imports: [],
    nearby: [],
  }));
}
