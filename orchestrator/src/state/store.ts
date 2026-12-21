// Run state in omega-memory: every property change is appended as one record; on load the
// version with the longest history wins (history only grows), so a restart sees the latest state.
import { FileMemoryStore, createMemoryRecord } from "@future-agi/omega-memory";
import type { Property as ContractProperty, SpecInput } from "../../../agents/spec_writer/run.js";

export type { SpecInput };
export type Counterexample = { input: Record<string, unknown>; error: string; repr: string };
// The contract property plus what the last prover round, triage and the shipper found. The contract allows no extra fields,
// so use contractProperty() before handing one to a worker or to ship.ts.
export type Property = ContractProperty & {
  examples_run?: number;
  bins_hit?: Record<string, number>;
  counterexample?: Counterexample | null;
  verdict_path?: string; // triage's REAL_BUG verdict, relative to the repo root
  issue_url?: string; // set once the bug is filed
};
export type Target = {
  name: string;
  yaml: string; // relative to the repo root, e.g. targets/x.yaml
  repo: string;
  include: string[];
  exclude: string[];
  runDir: string;
  proverTimeoutS: number;
  proverMaxExamples: number;
};

export function contractProperty(p: Property): ContractProperty {
  const { examples_run, bins_hit, counterexample, verdict_path, issue_url, ...rest } = p;
  return rest;
}

// Returns a copy in the new state with one history entry appended (contracts/states.md).
export function move(p: Property, state: string, note: string): Property {
  return { ...p, state, history: [...p.history, { state, at: new Date().toISOString(), note }] };
}

// Windows refuses a write while another program (antivirus, the search indexer) has the file open. That passes, so try
// again, up to 8 times. Other errors are thrown on.
export async function retryLocked<T>(
  step: () => Promise<T>,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code ?? "";
      if (attempt > 8 || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw e;
      await sleep(250 * attempt);
    }
  }
}

export async function openState(file: string, runId: string) {
  // redactPii off so property code is stored verbatim; detected secrets are still refused.
  const store = new FileMemoryStore(file, { writeGate: { redactPii: false } });
  const props = new Map<string, Property>();
  let functions: SpecInput[] | undefined;
  // "running" or "finished", from the newest run record; "running" at start means the last run never finished.
  // It keeps its deadline (budget.ts), which the run that resumes it reuses.
  let lastRun: { status: string; at: string; deadline?: string } | undefined;
  for (const r of await store.list("org")) {
    if (r.orgId !== runId) continue;
    const v = JSON.parse(r.content);
    if (r.tags.includes("functions")) functions = v;
    else if (r.tags.includes("run")) { if (!lastRun || v.at > lastRun.at) lastRun = v; }
    else if ((props.get(v.id)?.history.length ?? -1) < v.history.length) props.set(v.id, v);
  }
  const put = (content: unknown, tag: string) => {
    // Made once, so a retry writes the same record.
    const record = createMemoryRecord({ scope: "org", orgId: runId, content: JSON.stringify(content), tags: [tag], importance: 0.5 });
    return retryLocked(() => store.put(record));
  };

  return {
    props,
    functions,
    lastRun,
    async saveFunctions(fns: SpecInput[]) {
      await put(fns, "functions");
      return fns;
    },
    async saveRun(status: "running" | "finished", deadline: number) {
      await put({ status, at: new Date().toISOString(), deadline: new Date(deadline).toISOString() }, "run");
    },
    async save(p: Property) {
      props.set(p.id, p);
      await put(p, "property");
    },
    pick: (...states: string[]) => [...props.values()].filter((p) => states.includes(p.state)),
  };
}
