import type { Property, SpecInput } from "../state/store.js";

// FAKE: will call agents/spec_writer writeSpecs. Returns 2 PROPOSED properties per function.
export async function specWriter(fn: SpecInput): Promise<Property[]> {
  const [file, func] = fn.target.split("::");
  const module = file.replace(/\.py$/, "").replaceAll("/", ".");
  const at = new Date().toISOString();
  return ["fake-a", "fake-b"].map((slug) => ({
    id: `${module}.${func}#${slug}`,
    target: fn.target,
    claim: `Fake claim ${slug} about ${func}.`,
    strategy: "from hypothesis import strategies as st\nstrategies = {\"x\": st.integers()}\n",
    check: `def check(x):\n    assert True\n`,
    bins: [{ name: "negative", predicate: "x < 0" }],
    state: "PROPOSED",
    round: 1,
    rewrites: 0,
    history: [{ state: "PROPOSED", at, note: "written by spec_writer (fake)" }],
  }));
}
