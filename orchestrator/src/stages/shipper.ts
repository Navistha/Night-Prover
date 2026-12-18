import { move, type Property } from "../state/store.js";

// FAKE: will write the pytest test, open a Tirion PR and wait for the Sonar gate.
// VACUITY_CHECKED -> SHIPPED, or REJECTED "sonar gate failed".
export async function shipper(p: Property): Promise<Property> {
  await new Promise((r) => setTimeout(r, 1000));
  return move(p, "SHIPPED", "PR (fake), quality gate passed (fake)");
}
