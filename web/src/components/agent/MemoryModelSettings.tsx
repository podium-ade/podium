import { useMemo, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AgentBackend, MemorySettings } from "../../gen/podium/agent/v1/agent_pb";
import { agent, errorMessage } from "../../lib/client";
import { absolute, relative } from "../../lib/format";
import { INHERIT, modelLabel, type AgentChoice } from "../../lib/agents";
import { Badge } from "../Badge";
import { AgentPicker } from "./AgentPicker";
import { BackendMark } from "./BackendMark";
import { MEMORY_SETTINGS_KEY, readMemorySettings } from "./memorySettings";
import { useToast } from "../Toast";
import { Button } from "../ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "../ui/sheet";
import { Tooltip } from "../ui/tooltip";

/**
 * MemoryModelSettings is which saved model key the memory service extracts facts with.
 *
 * Every retained turn is read by a model that decides what is worth remembering. That model,
 * and the key it spends, is one of the provider keys already saved under Models: nothing new
 * is pasted here. Members see what is in use; an admin or owner can change it.
 */
export function MemoryModelSettings({
  manage,
  down = false,
}: {
  manage: boolean;
  /** The memory service is not answering: the model is chosen, but nothing is extracted. */
  down?: boolean;
}) {
  const settings = useQuery({
    queryKey: MEMORY_SETTINGS_KEY,
    queryFn: readMemorySettings,
  });
  const agents = useQuery({
    queryKey: ["agent", "agents"],
    queryFn: () => agent.listAgents({}),
    staleTime: 60_000,
  });

  const s = settings.data;

  // Waits for the catalogue too, or the model shows as a raw id before it shows as its name.
  if (settings.isPending || agents.isPending) return null;
  if (settings.isError || !s) {
    return (
      <section className="rounded-xl border border-border bg-card px-4 py-3 text-xs text-muted">
        Could not read the memory model: {errorMessage(settings.error)}
      </section>
    );
  }

  const backends = agents.data?.agents ?? [];
  const label = s.providers.find((p) => p.provider === s.provider)?.label ?? s.provider;

  return (
    <section
      aria-labelledby="memory-model-title"
      data-testid="memory-model"
      className="space-y-3 rounded-xl border border-border bg-card px-4 py-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 id="memory-model-title" className="text-sm font-semibold text-fg">
            Memory model
          </h2>
          <p className="text-xs leading-relaxed text-muted">
            {!s.proxyEnabled ? (
              <>
                Memory isn&apos;t connected on this host, so no model can be chosen. Set{" "}
                <code className="font-mono">PODIUM_AGENT_MEMORY_LLM_TOKEN</code> to the same value for the
                conductor and the memory service.
              </>
            ) : s.provider === "" ? (
              <>Nothing new is being remembered until a model is chosen.</>
            ) : down ? (
              <span className="text-warn">
                The memory service isn&apos;t answering, so nothing new is being remembered.
              </span>
            ) : (
              <>
                Reads each finished conversation and decides what to keep, using your saved{" "}
                {label} key.
              </>
            )}
          </p>
        </div>
        {s.proxyEnabled ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {s.provider === "" ? <Badge tone="warn">Not chosen</Badge> : null}
            {manage ? (
              <MemoryModelPicker settings={s} backends={backends} listError={agents.error} />
            ) : s.provider !== "" ? (
              <span className="text-xs text-fg">
                {label} · {modelLabel(backends, s.model)}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {s.proxyEnabled && s.setBy ? (
        <p className="text-2xs text-faint">
          Chosen by {s.setBy}
          {s.setAt ? (
            <>
              {" "}
              <span title={absolute(s.setAt)}>{relative(s.setAt)}</span>
            </>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}

/** MemoryModelPicker is the chat's model control: a pill naming the model, opening a sheet. */
function MemoryModelPicker({
  settings,
  backends,
  listError,
}: {
  settings: MemorySettings;
  backends: AgentBackend[];
  listError: Error | null;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // Focusing the search box on a touch screen opens the keyboard over the list.
  const canHover = typeof window !== "undefined" && window.matchMedia?.("(hover: hover)").matches !== false;
  const mark = backends.find((b) => b.provider === settings.provider)?.id;

  return (
    // A save under way keeps the sheet, or its refusal would have nowhere to show.
    <Sheet open={open} onOpenChange={(next) => (next || !saving) && setOpen(next)}>
      <Tooltip label="Memory model">
        <Button
          ref={trigger}
          type="button"
          variant="outline"
          size="sm"
          data-testid="memory-model-change"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
          className="min-w-0 max-w-full shrink rounded-full"
        >
          {mark ? <BackendMark id={mark} /> : null}
          <span className="min-w-0 truncate">
            {settings.model ? modelLabel(backends, settings.model) : "Choose a model"}
          </span>
          <ChevronDown />
        </Button>
      </Tooltip>
      <SheetContent
        ref={sheet}
        data-testid="memory-model-sheet"
        onOpenAutoFocus={(e) => {
          if (canHover) return;
          e.preventDefault();
          sheet.current?.focus();
        }}
        // The button is not a SheetTrigger, so the sheet does not know to go back to it.
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          trigger.current?.focus();
        }}
      >
        <SheetHeader>
          <SheetTitle>Memory model</SheetTitle>
          <SheetDescription>
            It reads every finished conversation, so a smaller, cheaper model is usually the right
            call. Saving sends one short test message first.
          </SheetDescription>
        </SheetHeader>
        <MemoryModelChoice
          settings={settings}
          backends={backends}
          listError={listError}
          autoFocusSearch={canHover}
          onSaving={setSaving}
          onDone={() => setOpen(false)}
        />
      </SheetContent>
    </Sheet>
  );
}

/** MemoryModelChoice is the sheet's body, mounted per opening so each one starts from what is saved. */
function MemoryModelChoice({
  settings,
  backends,
  listError,
  autoFocusSearch,
  onSaving,
  onDone,
}: {
  settings: MemorySettings;
  backends: AgentBackend[];
  listError: Error | null;
  autoFocusSearch: boolean;
  onSaving: (saving: boolean) => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();

  // Every provider is listed, as in the chat. Ready here is whether a key is saved for
  // everyone: the backend's own flag may count a personal sign-in, which memory never spends.
  const catalogue = useMemo(
    () =>
      backends.map((b) => ({
        ...b,
        ready: settings.providers.find((p) => p.provider === b.provider)?.available ?? false,
      })),
    [backends, settings.providers],
  );

  // Nothing is preselected for a new choice. The provider's default is the chat's default,
  // its most capable model, and extraction runs after every conversation: an admin who just
  // pressed Save would pay that on every one.
  const [picked, setPicked] = useState<AgentChoice>();
  const choice = picked ?? { ...INHERIT, model: settings.model };
  const provider = catalogue.find((b) => b.id === picked?.agent)?.provider ?? "";
  const option = settings.providers.find((p) => p.provider === provider);
  const refusal =
    picked && !option?.available ? option?.reason || "Memory can't use this provider." : "";
  const unchanged = provider === settings.provider && choice.model === settings.model;

  const inFlight = useRef(false);
  const save = useMutation({
    mutationFn: () => agent.setMemorySettings({ provider, model: choice.model }),
    onSuccess: (res) => {
      qc.setQueryData(MEMORY_SETTINGS_KEY, res.settings);
      toast("Memory model saved", "ok");
      onDone();
    },
    onSettled: () => {
      inFlight.current = false;
      onSaving(false);
    },
  });

  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {listError ? (
          <p role="alert" className="px-4 pt-3 text-xs leading-relaxed text-err">
            Could not list the models: {errorMessage(listError)}
          </p>
        ) : null}
        <section aria-label="Model" className="px-1 pt-3 pb-2">
          <AgentPicker
            label="Memory"
            value={choice}
            onChange={(next) => {
              if (inFlight.current) return;
              setPicked(next);
              save.reset();
            }}
            agents={catalogue}
            embedded
            hideEffort
            hideUnready
            autoFocusSearch={autoFocusSearch}
            allowCustom={false}
          />
        </section>
      </div>
      {refusal ? (
        <p
          role="alert"
          data-testid="memory-model-refusal"
          className="border-t border-border px-4 py-3 text-xs leading-relaxed text-warn"
        >
          {refusal}{" "}
          <Link to="/agent/settings/models" className="text-accent hover:underline">
            Open Models
          </Link>
        </p>
      ) : save.isError ? (
        <p
          role="alert"
          data-testid="memory-model-error"
          className="border-t border-border px-4 py-3 text-xs leading-relaxed text-err"
        >
          {errorMessage(save.error)}
        </p>
      ) : null}
      <SheetFooter>
        <Button type="button" variant="ghost" size="sm" onClick={onDone} disabled={save.isPending}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="memory-model-save"
          disabled={save.isPending || !picked || unchanged || refusal !== ""}
          onClick={() => {
            // The button disables on the next render; a second click inside the same one would
            // send a second probe and save. A ref sees the first at once.
            if (inFlight.current) return;
            inFlight.current = true;
            onSaving(true);
            save.mutate();
          }}
        >
          {save.isPending ? "Trying the model…" : "Save"}
        </Button>
      </SheetFooter>
    </>
  );
}
