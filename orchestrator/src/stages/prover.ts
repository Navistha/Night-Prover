import { move, type Property } from "../state/store.js";

// FAKE: will run workers.prover (Hypothesis + CrossHair) via runWorker. ATTACKING -> HELD.
export async function prover(p: Property): Promise<Property> {
  await new Promise((r) => setTimeout(r, 1000));
  return move(p, "HELD", "no counterexample in 100 inputs (fake)");
}
