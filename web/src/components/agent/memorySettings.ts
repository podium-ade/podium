import { agent } from "../../lib/client";

export const MEMORY_SETTINGS_KEY = ["agent", "memory-settings"] as const;

export async function readMemorySettings() {
  return (await agent.getMemorySettings({})).settings;
}
