import { move, type Property } from "../state/store.js";

// FAKE: will run workers.vacuity (mutmut). HELD | INCONCLUSIVE -> VACUITY_CHECKED, or REJECTED "vacuous".
export async function vacuity(p: Property): Promise<Property> {
  await new Promise((r) => setTimeout(r, 1000));
  return move(p, "VACUITY_CHECKED", "mutants killed 3/4 (fake)");
}
