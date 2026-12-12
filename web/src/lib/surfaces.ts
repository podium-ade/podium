import { brandName } from "./brand";

/** SURFACE_NAMES is how each surface a message can come through is said in a sentence. The
 * web app itself is not here: it is called by the deployment's name (surfaceName). */
export const SURFACE_NAMES: Record<string, string> = {
  slack: "Slack",
  github: "GitHub",
  linear: "Linear",
};

/** surfaceName is a surface's name for a sentence: "said in Slack". The web app is the
 * deployment's name, brand. */
export function surfaceName(via?: string, brand: string = brandName()): string {
  if (!via || via === "web") return brand;
  return SURFACE_NAMES[via] || via;
}
