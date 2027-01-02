import { Suspense, useEffect, useState } from "react";
import { Brain, RotateCw, Search, Trash2 } from "lucide-react";
import { Link } from "react-router";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Code } from "@connectrpc/connect";
import type { Memory } from "../../gen/podium/agent/v1/agent_pb";
import { agent, connectCode, errorMessage, isAgentUnreachable, isMemoryUnreachable } from "../../lib/client";
import { absolute, relative } from "../../lib/format";
import { Badge, Chip, type Tone } from "../Badge";
import { Empty } from "../Empty";
import { Pager } from "../Pager";
import { DEFAULT_PAGE_SIZE, usePager } from "../../lib/usePager";

import { TableSkeleton } from "../Skeleton";
import { useToast } from "../Toast";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Tooltip } from "../ui/tooltip";
import { ConductorDown } from "./ConductorDown";
import { MemoryEngineCard } from "./MemoryEngineCard";
import { MemoryModelSettings } from "./MemoryModelSettings";
import { MEMORY_SETTINGS_KEY, readMemorySettings } from "./memorySettings";
import { useBrand } from "../../lib/brand";
import { useViewer } from "../../lib/identity";
import { can } from "../../lib/rbac";

/** How long the search box waits before asking. */
const DEBOUNCE_MS = 300;

/** PAGE is how many memories the first read, and a search, hold. */
const PAGE = DEFAULT_PAGE_SIZE;

/**
 * A world fact reads as settled, an experience as something that happened, an observation as
 * something the memory engine worked out for itself rather than being told.
 */
const FACT_TONE: Record<string, Tone> = {
  world: "idle",
  experience: "run",
  observation: "ok",
};

type MemoryPage = { items: Memory[]; nextCursor: string; total: number };

/** What the first read decided. The panel does not render until this exists. */
type MemoryScreen =
  | { kind: "unconfigured" }
  | { kind: "failed"; error: unknown }
  | { kind: "ready"; page: MemoryPage };

/** One list call, classified. FailedPrecondition is a screen, not a thrown error. */
async function readMemoryScreen(): Promise<MemoryScreen> {
  try {
    const res = await agent.listMemories({ cursor: "", limit: PAGE });
    return { kind: "ready", page: { items: res.items, nextCursor: res.nextCursor, total: res.total } };
  } catch (error) {
    if (connectCode(error) === Code.FailedPrecondition) return { kind: "unconfigured" };
    return { kind: "failed", error };
  }
}

/**
 * MemoryPanel is the shared memory, and the only place a human sees it.
 *
 * Everything on this screen is content written by an agent turn out of material a human, a
 * repository or a ticket supplied. Nothing here interprets it, and nothing here trusts it:
 * the provenance chips and the forget button are the point of the screen.
 */
export function MemoryPanel() {
  const manage = can(useViewer(), "memory", "edit");
  // Null is an install with no memory service. An error is no conductor, and the list below says
  // so. It polls because the engine starts, stops and fails on its own time.
  const settings = useQuery({
    queryKey: MEMORY_SETTINGS_KEY,
    queryFn: readMemorySettings,
    refetchInterval: (q) => (q.state.data?.managed ? 2000 : false),
  });
  // Nothing until the first read: a table's outline here is a guess at a screen that may have no
  // table, and being wrong is a flash.
  if (settings.isPending) return null;
  const s = settings.data;
  if (s === null) return <MemoryUnconfigured manage={manage} />;
  // The boundary is here so that the list's first read never blanks what is already on screen,
  // the page's title included.
  if (!s?.managed) {
    return (
      <Suspense fallback={null}>
        <MemoryList manage={manage} />
      </Suspense>
    );
  }
  return (
    <div className="space-y-5">
      <MemoryEngineCard settings={s} manage={manage} />
      {/* Outside the list, so a choice half made survives the engine starting under it. */}
      <MemoryModelSettings manage={manage} />
      {s.enabled && s.engineState === "running" ? (
        <Suspense fallback={null}>
          <MemoryList manage={manage} withModel={false} />
        </Suspense>
      ) : null}
    </div>
  );
}

/**
 * An install with no memory service is not a broken page. Connecting one is a deployment change,
 * not something done from this screen, so it says where that happens rather than listing
 * environment variables, and only sends somebody to an administrator if they are not one.
 */
function MemoryUnconfigured({ manage }: { manage: boolean }) {
  const brand = useBrand();
  return (
    <Empty
      icon={Brain}
      title="Memory isn't set up yet"
      hint={
        manage
          ? `This installation has no memory service. Add one where ${brand} is deployed, then switch memory on from this page.`
          : "Your assistants won't remember anything between conversations until it is. Ask your administrator to turn it on."
      }
    />
  );
}

function MemoryList({ manage, withModel = true }: { manage: boolean; withModel?: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  // Page 1 at the default size is the suspense read; any other page is its own query. A search
  // is a list of its own, so leaving it starts again from the first page.
  const pager = usePager(query);
  const page = pager.page;
  const suspended = page === 1 && pager.size === PAGE;

  // Suspends until the first read classifies the screen. Rendering before that is how the
  // empty bank paints, then gets replaced by "memory is not configured".
  const screen = useSuspenseQuery({
    queryKey: ["agent", "memories", "screen"],
    queryFn: readMemoryScreen,
    // "Nothing remembered yet" is what somebody who just switched memory on is watching, and the
    // first conversation ends that. A list with something in it stays still while it is read.
    refetchInterval: ({ state: { data } }) =>
      data?.kind === "ready" && data.page.items.length === 0 ? 5000 : false,
  });

  useEffect(() => {
    const next = typed.trim();
    if (next === query) return;
    const id = setTimeout(() => {
      setQuery(next);
    }, DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [typed, query]);

  const searching = query !== "";
  const ready = screen.data.kind === "ready";

  const list = useQuery({
    queryKey: ["agent", "memories", "page", pager.offset, pager.size],
    queryFn: async (): Promise<MemoryPage> => {
      const res = await agent.listMemories({ offset: pager.offset, limit: pager.size });
      return { items: res.items, nextCursor: res.nextCursor, total: res.total };
    },
    // The first page is the suspense read. This query exists for every page after it, and it
    // must not suspend: a new key would throw the whole screen away. The page being left
    // stays on screen until the next one arrives.
    enabled: ready && !searching && !suspended,
    placeholderData: keepPreviousData,
  });

  const search = useQuery({
    queryKey: ["agent", "memories", "search", query],
    queryFn: () => agent.searchMemories({ query, limit: PAGE }),
    enabled: searching,
  });
  const searchPending = searching && search.isPending;
  const morePending = !searching && !suspended && list.isPending && !list.data;

  const forget = useMutation({
    mutationFn: (id: string) => agent.deleteMemory({ id }),
    onSuccess: async () => {
      toast("Forgotten", "ok");
      // Forgetting the only memory on the last page lands on the page before it, not on an
      // empty one.
      if (!searching && page > 1 && (list.data?.items.length ?? 0) <= 1) pager.previous();
      await qc.invalidateQueries({ queryKey: ["agent", "memories"] });
    },
    onError: (err) => toast(errorMessage(err)),
  });

  if (screen.data.kind === "unconfigured") return <MemoryUnconfigured manage={manage} />;

  // The memory shrank under a later page: someone forgot memories elsewhere, or the engine
  // merged some. The page now starts past the end and reads back nothing while the total says
  // there is more, so it steps back a page until one holds something. Set during render, not
  // in an effect, and it only ever moves back, so it settles; a placeholder is the page being
  // left and is not evidence.
  if (
    !searching &&
    page > 1 &&
    list.data &&
    !list.isPlaceholderData &&
    list.data.items.length === 0 &&
    list.data.total > 0
  ) {
    pager.previous();
  }

  const shown =
    !suspended && list.data ? list.data : screen.data.kind === "ready" ? screen.data.page : undefined;
  const items = searching ? search.data?.items : morePending ? undefined : shown?.items;
  const total = shown?.total ?? 0;
  // A later page fails on its own query; the first page's failure is the screen's.
  const failure = searching
    ? search.error
    : !suspended && list.isError
      ? list.error
      : screen.data.kind === "failed"
        ? screen.data.error
        : undefined;
  const failed = (searching ? search.isError : failure != null) && !isAgentUnreachable(failure);
  // Hindsight not answering is its own state: nothing can be read, and nothing new is being
  // remembered either, which the model card says too.
  const memoryDown = failed && isMemoryUnreachable(failure);
  const retry = () =>
    void (searching ? search.refetch() : !suspended ? list.refetch() : screen.refetch());
  const retrying = searching ? search.isFetching : !suspended ? list.isFetching : screen.isFetching;

  return (
    <div className="space-y-5">
      {withModel ? <MemoryModelSettings manage={manage} down={memoryDown} /> : null}

      {isAgentUnreachable(searching ? search.error : failure) ? (
        <ConductorDown
          what={searching ? "The search could not run" : "The memory could not be read"}
          onRetry={retry}
          retrying={retrying}
        />
      ) : null}

      <div className="space-y-2">
        <div className="relative max-w-sm">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint"
          />
          <Input
            type="search"
            data-testid="memory-search"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="Search what the agents remember"
            aria-label="Search memories"
            className="pl-9"
          />
        </div>
        <p className="text-2xs text-faint" aria-live="polite">
          {searching ? (
            searchPending ? (
              <>Searching for “{query}”…</>
            ) : (
              <>
                <span className="tabular">{items?.length ?? 0}</span>{" "}
                {items?.length === 1 ? "match" : "matches"} for “{query}”
                {items && items.length > 0 ? ", closest first" : ""}
              </>
            )
          ) : failure != null ? null : morePending ? (
            // A count beside a failure read as "the memory is empty", not "it can't be read".
            <>Reading the memory…</>
          ) : (
            <>
              <span className="tabular">{total}</span> {total === 1 ? "memory" : "memories"}, newest
              first
            </>
          )}
        </p>
      </div>

      {searchPending || morePending ? <TableSkeleton cols={5} /> : null}

      {memoryDown ? (
        <Empty
          icon={Brain}
          title="The memory service isn't answering"
          hint="Nothing can be shown, and nothing new is being remembered until it's back. The memory service (Hindsight) may be stopped or still starting; the conductor's log has the details."
          action={
            <Button variant="outline" size="sm" onClick={retry} disabled={retrying}>
              <RotateCw className={retrying ? "animate-spin" : undefined} />
              {retrying ? "Trying…" : "Try again"}
            </Button>
          }
        />
      ) : failed ? (
        <Empty
          icon={Brain}
          title={searching ? "Could not search the memory" : "Could not read the memory"}
          hint={errorMessage(failure)}
        />
      ) : null}

      {items?.length === 0 ? (
        searching ? (
          <Empty
            icon={Search}
            title="Nothing remembered matches that."
            hint="The store is not empty. Nothing in it is close enough to those words. Try a name, a host or a port instead of a sentence."
          />
        ) : (
          <Empty
            icon={Brain}
            title="Nothing remembered yet."
            hint="Agents retain durable facts about your organisation here after each turn."
          />
        )
      ) : null}

      {items && items.length > 0 ? (
        <Table
          stack
          className="min-w-[48rem]"
          footer={
            searching ? undefined : (
              <Pager
                pager={pager}
                count={items.length}
                noun={{ one: "memory", other: "memories" }}
                total={total}
                loading={!suspended && (list.isPlaceholderData || list.isFetching)}
              />
            )
          }
        >
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Memory</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Source</TableHead>
              <TableHead>Learned</TableHead>
              {manage ? (
                <TableHead pinned>
                  <span className="sr-only">Actions</span>
                </TableHead>
              ) : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((m) => (
              <MemoryRow
                key={m.id}
                memory={m}
                onForget={manage ? () => forget.mutate(m.id) : undefined}
                forgetting={forget.isPending && forget.variables === m.id}
              />
            ))}
          </TableBody>
        </Table>
      ) : null}
    </div>
  );
}

/** Dot separates the quiet metadata so two loose words do not read as one phrase. */
function Dot() {
  return <span aria-hidden>·</span>;
}

function MemoryRow({
  memory,
  onForget,
  forgetting,
}: {
  memory: Memory;
  onForget?: () => void;
  forgetting: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const meta = memory.metadata;
  const source = memory.tags.find((t) => t.startsWith("source:"))?.slice("source:".length);
  const playbook = memory.tags.find((t) => t.startsWith("playbook:"))?.slice("playbook:".length);
  // Whatever is left is a plain subject tag the retain step chose, and it is as much of the
  // provenance as the prefixed ones.
  const plain = memory.tags.filter((t) => !t.startsWith("source:") && !t.startsWith("playbook:"));
  // Memories saved by older versions name the product here, whatever this deployment is called.
  const context = memory.context.replace(/^podium agent, /, "");
  const quiet = memory.entities.length > 0 || context !== "" || meta.task_id;
  // The memory engine worked this out from other memories, and only forgets those.
  const derived = memory.factType === "observation";

  return (
    <TableRow data-testid="memory-row">
      <TableCell className="min-w-80">
        <p className="leading-relaxed break-words whitespace-pre-wrap text-fg">{memory.text}</p>
        {quiet ? (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
            {memory.entities.length > 0 ? <span>about {memory.entities.join(", ")}</span> : null}
            {memory.entities.length > 0 && context ? <Dot /> : null}
            {context ? <span>in {context}</span> : null}
            {meta.task_id ? (
              <>
                {memory.entities.length > 0 || context ? <Dot /> : null}
                <span>retained by</span>
                <Link
                  to={`/tasks/${meta.task_id}`}
                  title={meta.task_id}
                  className="font-mono break-all text-accent hover:underline"
                >
                  {meta.task_id}
                </Link>
              </>
            ) : null}
          </div>
        ) : null}
        {derived ? (
          <p className="mt-0.5 text-xs text-muted">Worked out from other memories. Forget those and this goes too.</p>
        ) : null}
      </TableCell>
      <TableCell data-stack="full" className="whitespace-nowrap">
        <Badge tone={FACT_TONE[memory.factType] ?? "idle"}>{memory.factType || "fact"}</Badge>
      </TableCell>
      <TableCell data-label="Source">
        {source || playbook || plain.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {source ? (
              meta.source_url ? (
                <a
                  href={meta.source_url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="text-xs text-accent hover:underline"
                >
                  {source}
                </a>
              ) : (
                <Chip>{source}</Chip>
              )
            ) : null}
            {playbook ? <Chip>/{playbook}</Chip> : null}
            {plain.map((t) => (
              <Chip key={t}>{t}</Chip>
            ))}
          </div>
        ) : (
          <span className="text-xs text-muted">-</span>
        )}
      </TableCell>
      <TableCell
        data-label="Learned"
        className="text-xs whitespace-nowrap text-muted"
        title={memory.createdAt ? absolute(memory.createdAt) : undefined}
      >
        {memory.createdAt ? relative(memory.createdAt) : "Unknown"}
      </TableCell>
      {onForget && derived ? (
        <TableCell pinned data-stack="side" className="w-0 pr-2" />
      ) : onForget ? (
        <TableCell pinned data-stack="side" className="w-0 pr-2 text-right">
          <Tooltip label="Forget this memory">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="memory-delete"
              aria-label="Forget this memory"
              onClick={() => setConfirming(true)}
              className="hover:bg-err-bg hover:text-err"
            >
              <Trash2 />
            </Button>
          </Tooltip>
          <Dialog open={confirming} onOpenChange={setConfirming}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Forget this memory?</DialogTitle>
                <DialogDescription>
                  Forget this? Every future agent turn stops seeing it.
                </DialogDescription>
              </DialogHeader>
              <p className="rounded-lg border border-border bg-raised px-3 py-2 text-xs leading-relaxed break-words text-fg">
                {memory.text}
              </p>
              <DialogFooter>
                <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(false)}>
                  Keep
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  data-testid="memory-delete-confirm"
                  disabled={forgetting}
                  onClick={onForget}
                >
                  {forgetting ? "Forgetting…" : "Forget"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </TableCell>
      ) : null}
    </TableRow>
  );
}
