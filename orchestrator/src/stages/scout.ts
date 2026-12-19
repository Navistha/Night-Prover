import { toSpecInputs } from "../../../integrations/sonar/scout.js";
import type { SpecInput, Target } from "../state/store.js";

// The target's allowed functions, most in need of testing first. Needs SONAR_TOKEN, and the repo root as cwd.
export async function scout(target: Pick<Target, "yaml">): Promise<SpecInput[]> {
  return toSpecInputs(target.yaml);
}
