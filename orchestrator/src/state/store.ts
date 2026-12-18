// Run state in omega-memory: every property change is appended as one record; on load the
// version with the longest history wins (history only grows), so a restart sees the latest state.
import { FileMemoryStore, createMemoryRecord } from "@future-agi/omega-memory";
import type { Property, SpecInput } from "../../../agents/spec_writer/run.js";

export type { Property, SpecInput };
export type Target = { name: string; repo: string; include: string[]; exclude: string[]; runDir: string };

// Returns a copy in the new state with one history entry appended (contracts/states.md).
export function move(p: Property, state: string, note: string): Property {
  return { ...p, state, history: [...p.history, { state, at: new Date().toISOString(), note }] };
}

export async function openState(file: string, runId: string) {
  // redactPii off so property code is stored verbatim; detected secrets are still refused.
  const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
  const props = new Map<string, Property>();
  let functions: SpecInput[] | undefined;
  // "running" or "finished", from the newest run record; "running" at start means the last run never finished.
  let lastRun: { status: string; at: string } | undefined;
  for (const r of await store.list("org")) {
    if (r.orgId !== runId) continue;
    const v = JSON.parse(r.content);
    if (r.tags.includes("functions")) functions = v;
    else if (r.tags.includes("run")) { if (!lastRun || v.at > lastRun.at) lastRun = v; }
    else if ((props.get(v.id)?.history.length ?? -1) < v.history.length) props.set(v.id, v);
  }
  const put = (content: unknown, tag: string) =>
    store.put(createMemoryRecord({ scope: "org", orgId: runId, content: JSON.stringify(content), tags: [tag], importance: 0.5 }));

  return {
    props,
    functions,
    lastRun,
    async saveFunctions(fns: SpecInput[]) {
      await put(fns, "functions");
      return fns;
    },
    async saveRun(status: "running" | "finished") {
      await put({ status, at: new Date().toISOString() }, "run");
    },
    async save(p: Property) {
      props.set(p.id, p);
      await put(p, "property");
    },
    pick: (...states: string[]) => [...props.values()].filter((p) => states.includes(p.state)),
  };
}
