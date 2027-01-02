import { Code } from "@connectrpc/connect";
import { agent, connectCode } from "../../lib/client";

export const MEMORY_SETTINGS_KEY = ["agent", "memory-settings"] as const;

/**
 * readMemorySettings is null on an install with no memory service. That is an answer, not a
 * failure, so it is kept like one: a failed query starts over as pending on every visit.
 */
export async function readMemorySettings() {
  try {
    return (await agent.getMemorySettings({})).settings;
  } catch (err) {
    if (connectCode(err) === Code.FailedPrecondition) return null;
    throw err;
  }
}
