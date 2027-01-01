import { useMemo, useState, type MouseEvent } from "react";
import { Building2, ChevronDown, MessagesSquare, Plus, Search, UserRound, Users, type LucideIcon } from "lucide-react";
import { Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import type { Chat } from "../../gen/podium/agent/v1/agent_pb";
import { assistantName, useBrand } from "../../lib/brand";
import {
  HOUSE,
  NO_FILTERS,
  WHOSE,
  applyFilters,
  busy,
  chatPath,
  filterParams,
  filtered,
  filtersFrom,
  sourceCounts,
  sourceName,
  sourceOf,
  unreadLabel,
  whoseButtonLabel,
  whoseCounts,
  whoseLabel,
  type ChatFilters,
  type Whose,
} from "../../lib/chatList";
import { CHAT_PAGE, CHAT_PAGES, everyChat } from "../../lib/chatQueries";
import { agent, errorMessage, isAgentUnreachable } from "../../lib/client";
import { absolute, relative } from "../../lib/format";
import { useViewer } from "../../lib/identity";
import { plainMentions } from "../../lib/mentions";
import { comparePersonalities } from "../../lib/personality";
import { can } from "../../lib/rbac";
import { sharedByLabel } from "../../lib/sharing";
import { cn } from "../../lib/utils";
import { Badge } from "../Badge";
import { Empty } from "../Empty";
import { PageFrame } from "../PageHeader";
import { TableSkeleton } from "../Skeleton";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { TicketTitle } from "./chat/Ticket";
import { ConductorDown } from "./ConductorDown";
import { OriginMark } from "./OriginMark";

/** ALL stands for "every assistant" in the assistant menu: a radio item cannot have the value "". */
const ALL = "__all__";

const WHOSE_ICON: Record<Whose, LucideIcon> = { yours: UserRound, shared: Users, workspace: Building2 };

/** What each whose choice says when it has nothing to list and nothing else is narrowing it. */
const NOTHING: Record<Whose, { title: string; hint: string }> = {
  yours: {
    title: "No chats yet.",
    hint: "Start one and it is listed here, with every Slack thread, pull request and issue you take part in.",
  },
  shared: {
    title: "Nothing is shared with you.",
    hint: "A chat somebody shares with you by name, or one you open from a link, is listed here.",
  },
  workspace: {
    title: "Nothing in the workspace to open.",
    hint: "A chat shared with every member is listed here until you open it.",
  },
};

const filterButton =
  "min-h-11 justify-between gap-2 px-3 text-sm font-semibold sm:min-h-9 [&_svg]:size-4 [&_svg]:text-muted";

/**
 * AllChats is every conversation the viewer can open, in one table: their own across every
 * assistant, what was shared with them, and what the workspace shares that they have not
 * opened. The sidebar lists the recent ones; this is where the rest are found.
 *
 * A chat answers three separate questions here, each a filter of its own: whose it is, where
 * it started, and which assistant answers in it. They live in the address, so a narrowed view
 * can be linked to and the back button undoes a choice.
 */
export function AllChats() {
  const viewer = useViewer();
  const brand = useBrand();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const saved = useMemo(() => filtersFrom(params), [params]);
  // The router commits an address as a transition, later than the key that caused it, so a box
  // drawn from the address drops letters and moves the caret. The box keeps its own text, and
  // takes the address's whenever that changed by anything but typing (the only replace here).
  const [q, setQ] = useState(saved.q);
  const arrivedBy = useNavigationType();
  const { key: entry } = useLocation();
  const [readEntry, setReadEntry] = useState(entry);
  if (entry !== readEntry) {
    setReadEntry(entry);
    if (arrivedBy !== "REPLACE") setQ(saved.q);
  }
  const filters = useMemo(() => ({ ...saved, q }), [saved, q]);
  const allowed = viewer === undefined || can(viewer, "chat", "view");

  const chats = useQuery({
    queryKey: ["agent", "chats", "all"],
    // To its end, not its first page: what is searched here is every chat, not the newest fifty.
    queryFn: () => everyChat(),
    enabled: allowed,
    // A turn started in another tab, or by somebody else, changes what is running and unread.
    refetchInterval: 10_000,
  });
  // Shared with every member and not opened yet: the workspace's, in no list of the viewer's.
  const workspace = useQuery({
    queryKey: ["agent", "chats", "all", "workspace"],
    queryFn: () => everyChat("workspace"),
    enabled: allowed,
    refetchInterval: 30_000,
  });
  const voices = useQuery({
    queryKey: ["agent", "personalities"],
    queryFn: () => agent.listPersonalities({}),
    enabled: allowed,
    staleTime: 30_000,
  });
  const playbooks = useQuery({
    queryKey: ["agent", "playbooks"],
    queryFn: () => agent.listPlaybooks({}),
    enabled: allowed,
    staleTime: 5 * 60_000,
  });

  const every = useMemo(() => {
    const list = chats.data?.chats ?? [];
    // A chat in both (just opened) is shown once, from the viewer's own list.
    const own = new Set(list.map((c) => c.id));
    return [...list, ...(workspace.data?.chats ?? []).filter((c) => !own.has(c.id))];
  }, [chats.data, workspace.data]);

  const houseName = assistantName(playbooks.data?.assistant?.displayName, brand);
  const personalities = useMemo(
    () => [...(voices.data?.personalities ?? [])].sort(comparePersonalities),
    [voices.data],
  );
  const assistants = useMemo(() => {
    const rows = [
      { id: HOUSE, label: houseName },
      ...personalities.map((p) => ({ id: p.id, label: p.displayName || p.name })),
    ];
    // An assistant named in a link, or deleted since, stays in the list so the choice can be seen.
    if (filters.assistant !== "" && !rows.some((r) => r.id === filters.assistant)) {
      const label = every.find((c) => c.personalityId === filters.assistant)?.personalityDisplay;
      rows.push({ id: filters.assistant, label: label || "Deleted assistant" });
    }
    return rows;
  }, [houseName, personalities, filters.assistant, every]);
  const assistantLabel = (c: Chat) =>
    c.personalityId === ""
      ? houseName
      : c.personalityDisplay || assistants.find((a) => a.id === c.personalityId)?.label || "Deleted assistant";

  const rows = useMemo(() => applyFilters(every, filters), [every, filters]);
  const whose = useMemo(() => whoseCounts(every, filters), [every, filters]);
  const sources = useMemo(() => sourceCounts(every, filters), [every, filters]);

  // Typing replaces the entry, so the back button leaves the page instead of unwinding a word
  // a letter at a time; a choice from a menu is its own entry.
  const type = (text: string) => {
    setQ(text);
    setParams(filterParams({ ...filters, q: text }), { replace: true });
  };
  // Choosing what is already chosen is not an entry, or the back button would seem to do nothing.
  const choose = (patch: Partial<ChatFilters>) => {
    const next = filterParams({ ...filters, ...patch });
    if (next.toString() !== filterParams(filters).toString()) setParams(next);
  };

  if (!allowed) {
    return (
      <PageFrame title="Chats">
        <Empty
          icon={MessagesSquare}
          title="Your roles do not include chat"
          hint="Ask an admin or the owner to add a role that does."
        />
      </PageFrame>
    );
  }

  const open = (c: Chat) => chatPath(c.personalityId, c.id);
  // The title is the link a keyboard and a screen reader use. A click anywhere else on the row
  // follows it too, unless it is on a link already or is asking for a new tab.
  const onRowClick = (e: MouseEvent<HTMLTableRowElement>, c: Chat) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if ((e.target as HTMLElement).closest("a, button")) return;
    // Selecting a row's text ends in a click too.
    if (window.getSelection()?.toString()) return;
    void navigate(open(c));
  };

  const WhoseIcon = WHOSE_ICON[filters.whose];
  const assistantPicked = assistants.find((a) => a.id === filters.assistant);
  const narrowed = filtered(filters);
  const nothing = NOTHING[filters.whose];
  // Whether only the whose filter stands between the viewer and an empty list.
  const onlyWhose = filters.q.trim() === "" && filters.source === "" && filters.assistant === "";

  return (
    <PageFrame
      title="Chats"
      lead="Every conversation you can open, wherever it started."
      actions={
        <Button asChild size="sm">
          <Link to="/" data-testid="chats-new">
            <Plus />
            New chat
          </Link>
        </Button>
      }
    >
      {isAgentUnreachable(chats.error) ? (
        <ConductorDown
          what="Your chats could not be read"
          onRetry={() => void chats.refetch()}
          retrying={chats.isFetching}
        />
      ) : chats.isError ? (
        <Empty
          icon={MessagesSquare}
          title="Could not read your chats"
          hint={errorMessage(chats.error)}
          action={
            <Button variant="outline" size="sm" onClick={() => void chats.refetch()}>
              Try again
            </Button>
          }
        />
      ) : chats.isPending ? (
        <TableSkeleton rows={8} cols={5} />
      ) : (
        <section aria-label="Chats" className="overflow-hidden rounded-lg border border-border bg-panel">
          <div className="flex flex-col gap-3 border-b border-border bg-raised px-4 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <label className="relative block min-w-0 flex-[1_1_15rem]">
                <Search
                  aria-hidden
                  className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
                />
                <Input
                  type="search"
                  data-testid="chats-search"
                  aria-label="Search chats"
                  placeholder="Search chats"
                  autoComplete="off"
                  value={filters.q}
                  onChange={(e) => type(e.target.value)}
                  className="pl-9 text-sm sm:min-h-9 sm:py-1"
                />
              </label>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="chats-whose"
                    aria-label={`Whose chats: ${whoseLabel(filters.whose)}`}
                    className={filterButton}
                  >
                    <WhoseIcon aria-hidden />
                    <span>{whoseButtonLabel(filters.whose)}</span>
                    <ChevronDown aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-60" aria-label="Whose chats">
                  <DropdownMenuRadioGroup
                    value={filters.whose}
                    // The sources a list offers are its own, so a source chosen in one does not
                    // carry over to empty the next.
                    onValueChange={(v) => {
                      if (v !== filters.whose) choose({ whose: v as Whose, source: "" });
                    }}
                  >
                    {WHOSE.map((w) => {
                      const Icon = WHOSE_ICON[w];
                      return (
                        <DropdownMenuRadioItem
                          key={w}
                          value={w}
                          data-testid={`chats-whose-${w}`}
                          className="min-h-9 text-sm"
                        >
                          <Icon aria-hidden />
                          <span className="min-w-0 flex-1 truncate">{whoseLabel(w)}</span>
                          <span className="text-xs font-normal text-muted tabular-nums">
                            {whose[w]}
                            <span className="sr-only"> {whose[w] === 1 ? "chat" : "chats"}</span>
                          </span>
                        </DropdownMenuRadioItem>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="chats-assistant"
                    aria-label={`Assistant: ${assistantPicked?.label ?? "all assistants"}`}
                    className={cn(filterButton, "max-w-full")}
                  >
                    <span className="min-w-0 truncate">{assistantPicked?.label ?? "All assistants"}</span>
                    <ChevronDown aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-60" aria-label="Assistant">
                  <DropdownMenuRadioGroup
                    value={filters.assistant || ALL}
                    onValueChange={(v) => choose({ assistant: v === ALL ? "" : v })}
                  >
                    <DropdownMenuRadioItem value={ALL} data-testid="chats-assistant-all" className="min-h-9 text-sm">
                      All assistants
                    </DropdownMenuRadioItem>
                    {assistants.map((a) => (
                      <DropdownMenuRadioItem
                        key={a.id}
                        value={a.id}
                        data-testid={`chats-assistant-${a.id}`}
                        className="min-h-9 text-sm"
                      >
                        <span className="min-w-0 truncate">{a.label}</span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            <div
              role="radiogroup"
              aria-label="Show chats from"
              data-testid="chats-sources"
              className="flex flex-wrap gap-0.5 self-start rounded-lg border border-border bg-bg p-0.5"
            >
              {[{ key: "", label: "All", count: sources.all }, ...sources.sources].map((s) => {
                const on = s.key === filters.source;
                return (
                  <button
                    key={s.key}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    aria-label={`${s.label}, ${s.count} ${s.count === 1 ? "chat" : "chats"}`}
                    data-testid={`chats-source-${s.key || "all"}`}
                    onClick={() => choose({ source: s.key })}
                    className={cn(
                      "flex min-h-11 items-center gap-2 rounded-md border px-3 text-sm font-semibold sm:min-h-9",
                      "transition-[background-color,border-color,color] duration-150 ease-out",
                      on
                        ? "border-line-strong bg-panel text-fg shadow-[0_1px_2px_#0003]"
                        : "border-transparent text-muted hover:bg-panel/60 hover:text-fg",
                    )}
                  >
                    {s.key === "" ? null : <OriginMark origin={s.key} />}
                    <span>{s.label}</span>
                    <span className={cn("tabular-nums", on ? "text-soft" : "text-faint")}>{s.count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {filters.whose === "workspace" && workspace.isPending ? (
            <TableSkeleton rows={4} cols={5} />
          ) : filters.whose === "workspace" && workspace.isError && !workspace.data ? (
            <Empty
              icon={MessagesSquare}
              title="Could not read the workspace's chats"
              hint={errorMessage(workspace.error)}
              action={
                <Button variant="outline" size="sm" onClick={() => void workspace.refetch()}>
                  Try again
                </Button>
              }
            />
          ) : rows.length === 0 ? (
            narrowed && !(onlyWhose && whose[filters.whose] === 0) ? (
              <Empty
                icon={Search}
                title="No chats match."
                hint="Nothing you can open fits the search and the filters as they are."
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="chats-clear"
                    onClick={() => setParams(filterParams(NO_FILTERS))}
                  >
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <Empty
                icon={MessagesSquare}
                title={nothing.title}
                hint={nothing.hint}
                action={
                  filters.whose === "yours" ? (
                    <Button asChild size="sm">
                      <Link to="/">
                        <Plus />
                        New chat
                      </Link>
                    </Button>
                  ) : (
                    <Button variant="outline" size="sm" onClick={() => setParams(filterParams(NO_FILTERS))}>
                      Show your chats
                    </Button>
                  )
                }
              />
            )
          ) : (
            <Table stack containerClassName="rounded-none border-0" className="min-w-[760px]">
              <caption className="sr-only">
                {whoseButtonLabel(filters.whose)}, newest first
              </caption>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead scope="col" className="px-4 py-3">
                    Chat
                  </TableHead>
                  <TableHead scope="col" className="w-[9rem] px-4 py-3">
                    From
                  </TableHead>
                  <TableHead scope="col" className="w-[10rem] px-4 py-3">
                    Assistant
                  </TableHead>
                  <TableHead scope="col" className="w-[8.5rem] px-4 py-3">
                    Last activity
                  </TableHead>
                  <TableHead scope="col" className="w-[9rem] px-4 py-3">
                    Status
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((c) => {
                  const unreadText = unreadLabel(c);
                  const running = busy(c);
                  const source = sourceOf(c);
                  const shared = sharedByLabel(c);
                  const preview = plainMentions(c.preview);
                  const fallback = c.title || "Untitled chat";
                  return (
                    <TableRow
                      key={c.id}
                      data-testid="chats-row"
                      onClick={(e) => onRowClick(e, c)}
                      className="cursor-pointer"
                    >
                      <TableCell data-stack="full" className="px-4 sm:max-w-0">
                        <Link
                          to={open(c)}
                          data-testid="chats-row-link"
                          className={cn(
                            "block truncate rounded-sm text-fg",
                            unreadText ? "font-bold" : "font-semibold",
                          )}
                        >
                          {c.linearIssue ? <TicketTitle ticket={c.linearIssue} fallback={fallback} /> : fallback}
                        </Link>
                        <span className="block truncate text-muted">
                          {[shared, preview].filter(Boolean).join(" · ") || "Nothing said yet"}
                        </span>
                      </TableCell>
                      <TableCell className="px-4">
                        <span className="inline-flex items-center gap-2 text-fg">
                          <OriginMark origin={source} />
                          {sourceName(source)}
                        </span>
                      </TableCell>
                      <TableCell data-label="Assistant" className="truncate px-4 text-soft sm:max-w-0">
                        {assistantLabel(c)}
                      </TableCell>
                      <TableCell
                        data-label="Last activity"
                        className="px-4 whitespace-nowrap text-soft tabular-nums"
                        title={absolute(c.lastMessageAt ?? c.createdAt)}
                      >
                        {relative(c.lastMessageAt ?? c.createdAt)}
                      </TableCell>
                      <TableCell className="px-4">
                        {running || unreadText ? (
                          <span className="flex flex-wrap items-center gap-1.5">
                            {running ? (
                              <Badge tone="run" className="px-2 py-0.5">
                                Running
                              </Badge>
                            ) : null}
                            {unreadText ? (
                              <span
                                data-testid="chats-row-unread"
                                className="inline-flex min-w-5 items-center justify-center rounded-sm bg-accent px-1.5 py-0.5 text-xs font-bold text-accent-ink tabular-nums"
                              >
                                {unreadText}
                                <span className="sr-only"> unread</span>
                              </span>
                            ) : null}
                          </span>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
          {chats.data?.partial || workspace.data?.partial ? (
            <p data-testid="chats-partial" className="border-t border-border px-4 py-3 text-sm text-muted">
              Only the newest {(CHAT_PAGE * CHAT_PAGES).toLocaleString()} chats are listed here. An older one still
              opens from its link.
            </p>
          ) : null}
        </section>
      )}
    </PageFrame>
  );
}
