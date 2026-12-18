import { move, type Property } from "../state/store.js";

export const MAX_REWRITES = 2;

// A BROKEN property is triaged once; REAL_BUG keeps it BROKEN with this note prefix.
export const triaged = (p: Property) => p.history.at(-1)?.note.startsWith("REAL_BUG") ?? false;

// FAKE: will call agents/triage. BROKEN -> REAL_BUG (stays BROKEN), PROPOSED (rewrite) or REJECTED.
export async function triage(p: Property): Promise<Property> {
  if (p.rewrites >= MAX_REWRITES) return move(p, "REJECTED", "rewrite limit");
  return move(p, "BROKEN", "REAL_BUG: fake verdict, no issue filed");
}
