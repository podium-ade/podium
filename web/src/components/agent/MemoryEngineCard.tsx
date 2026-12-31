import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { MemorySettings } from "../../gen/podium/agent/v1/agent_pb";
import { agent, errorMessage } from "../../lib/client";
import { Badge, type Tone } from "../Badge";
import { useToast } from "../Toast";
import { Switch } from "../ui/switch";
import { MEMORY_SETTINGS_KEY } from "./memorySettings";

/** What the engine is doing next to what it was asked to do. */
function status(s: MemorySettings): { label: string; tone: Tone; text: string } {
  if (s.engineState === "silent") {
    return {
      label: "Not reporting",
      tone: "warn",
      text: "The memory container isn't reporting to Podium. It may be stopped, or still starting.",
    };
  }
  if (!s.enabled) {
    return s.engineState === "off"
      ? { label: "Off", tone: "idle", text: "Nothing is remembered between conversations. What was already remembered is kept." }
      : { label: "Stopping", tone: "warn", text: "Finishing what it is doing, then stopping." };
  }
  switch (s.engineState) {
    case "running":
      return { label: "Running", tone: "ok", text: "Your assistants share what they learn between conversations." };
    case "failed":
      return { label: "Failed", tone: "err", text: "It couldn't run, and is trying again." };
    default:
      // The error of the last attempt stays until one works.
      if (s.engineError) return { label: "Retrying", tone: "warn", text: "It couldn't run, and is trying again." };
      return { label: "Starting", tone: "run", text: "This usually takes under a minute. Conversations work without memory until then." };
  }
}

/** MemoryEngineCard switches the memory engine on and off, and says how that is going. */
export function MemoryEngineCard({ settings, manage }: { settings: MemorySettings; manage: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const set = useMutation({
    mutationFn: (enabled: boolean) => agent.setMemoryEnabled({ enabled }),
    onSuccess: (res) => qc.setQueryData(MEMORY_SETTINGS_KEY, res.settings),
    onError: (err) => toast(errorMessage(err)),
  });
  const { label, tone, text } = status(settings);
  return (
    <section
      aria-labelledby="memory-engine-title"
      data-testid="memory-engine"
      className="space-y-2 rounded-xl border border-border bg-card px-4 py-3.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <h2 id="memory-engine-title" className="text-sm font-semibold text-fg">
              Shared memory
            </h2>
            <span data-testid="memory-engine-state" aria-live="polite">
              <Badge tone={tone}>{label}</Badge>
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted">{text}</p>
        </div>
        <Switch
          aria-labelledby="memory-engine-title"
          data-testid="memory-engine-switch"
          checked={settings.enabled}
          // Not disabled while saving: that would take the keyboard's focus away.
          disabled={!manage}
          onCheckedChange={(on) => {
            if (!set.isPending) set.mutate(on);
          }}
        />
      </div>
      {settings.engineError ? (
        <p className="font-mono text-2xs break-words text-err" data-testid="memory-engine-error">
          {settings.engineError}
        </p>
      ) : null}
    </section>
  );
}
