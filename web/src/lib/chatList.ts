import type { Chat, ChatCount } from "../gen/podium/agent/v1/agent_pb";
import { toDate } from "./format";
import { plainMentions } from "./mentions";
import { unread } from "./sharing";

/**
 * The first segment of /agent/chat is a chat id. `a` is the one reserved prefix, because
 * chat ids are `chat_` plus a ULID, so a personality can live at /agent/chat/a/:id/:chatId
 * without taking over an existing link.
 */
export function chatPath(personalityId: string, chatId = ""): string {
  if (personalityId === "") return chatId === "" ? "/agent/chat" : `/agent/chat/${chatId}`;
  return chatId === "" ? `/agent/chat/a/${personalityId}` : `/agent/chat/a/${personalityId}/${chatId}`;
}

/** when is the instant a chat was last touched, for ordering a list by recency. */
export function when(c: Pick<Chat, "lastMessageAt" | "createdAt">): number {
  return toDate(c.lastMessageAt ?? c.createdAt)?.getTime() ?? 0;
}

/** newestFirst is chats in the only order a chat list is ever read in. */
export function newestFirst<T extends Pick<Chat, "lastMessageAt" | "createdAt">>(chats: readonly T[]): T[] {
  return chats.slice().sort((a, b) => when(b) - when(a));
}

/** shortWhen is how long ago, in the fewest characters a row can spare: now, 5m, 3h, 2d, Nov 2. */
export function shortWhen(ms: number, now = Date.now()): string {
  const ago = now - ms;
  if (ago < 60_000) return "now";
  if (ago < 3_600_000) return `${Math.floor(ago / 60_000)}m`;
  if (ago < 86_400_000) return `${Math.floor(ago / 3_600_000)}h`;
  if (ago < 7 * 86_400_000) return `${Math.floor(ago / 86_400_000)}d`;
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() === new Date(now).getFullYear() ? {} : { year: "2-digit" }),
  });
}

export function originKey(origin: string | undefined): string {
  if (!origin || origin === "web") return "web";
  return origin;
}

export function originLabel(key: string): string {
  if (key === "web") return "Web";
  if (key === "routine") return "Routines";
  if (key === "shared") return "Shared with me";
  if (key === "workspace") return "Workspace";
  if (key === "slack") return "Slack";
  if (key === "github") return "GitHub";
  if (key === "linear") return "Linear";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

export const ORIGIN_ORDER = ["web", "routine", "shared", "slack", "github", "linear", "workspace"];

/** byOriginOrder sorts section keys the way every chat list names them; unknown ones last, by name. */
function byOriginOrder(a: string, b: string): number {
  const ia = ORIGIN_ORDER.indexOf(a);
  const ib = ORIGIN_ORDER.indexOf(b);
  if (ia === -1 && ib === -1) return a.localeCompare(b);
  if (ia === -1) return 1;
  if (ib === -1) return -1;
  return ia - ib;
}

/**
 * sectionKey is the list a chat sits under in the rail.
 *
 * A web chat somebody else owns and the viewer takes part in — a chat with somebody
 * else's personal assistant among them — is its own list, labelled with that assistant.
 *
 * Phase 5: a chat somebody shared with the viewer (by name, or that they opened from a
 * link) is "Shared with me" wherever it lives, and a members-shared chat they have not
 * opened is "Workspace". A Slack thread or PR they spoke in stays under its surface.
 * A routine's chat is its own list: it is never shared, so it is always the viewer's own.
 */
export function sectionKey(c: Pick<Chat, "routineId" | "accessReason" | "sharedWithMe" | "origin">): string {
  return c.routineId
    ? "routine"
    : c.accessReason === "workspace"
      ? "workspace"
      : c.accessReason === "shared" || (c.sharedWithMe && originKey(c.origin) === "web")
        ? "shared"
        : originKey(c.origin);
}

/** Web chats and Slack threads are separate lists. Anything else keeps its own heading. */
export function groupByOrigin(chats: Chat[]): { key: string; label: string; chats: Chat[] }[] {
  const by = new Map<string, Chat[]>();
  for (const c of chats) {
    const key = sectionKey(c);
    const list = by.get(key);
    if (list) list.push(c);
    else by.set(key, [c]);
  }
  return [...by.keys()].sort(byOriginOrder).map((key) => ({ key, label: originLabel(key), chats: by.get(key) ?? [] }));
}

/*
 * The All chats page (components/agent/AllChats.tsx) asks three separate questions of a chat,
 * where the rail's sections fold them into one list each: whose it is, where it started, and
 * which assistant answers in it.
 */

/** Whose is whose chat it is to the viewer: their own, one shared with them, or the workspace's. */
export type Whose = "yours" | "shared" | "workspace";

export const WHOSE: readonly Whose[] = ["yours", "shared", "workspace"];

/** whoseLabel is a choice in the filter's menu. */
export function whoseLabel(w: Whose): string {
  if (w === "shared") return "Shared with you";
  if (w === "workspace") return "Workspace";
  return "Yours";
}

/** whoseButtonLabel is what the filter's button says while that choice is on. */
export function whoseButtonLabel(w: Whose): string {
  return w === "yours" ? "Your chats" : whoseLabel(w);
}

/** sourceOf is where a chat started: its surface, or "routine" for a routine's own chat. */
export function sourceOf(c: Pick<Chat, "routineId" | "origin">): string {
  return c.routineId ? "routine" : originKey(c.origin);
}

/** HOUSE stands for the house assistant (personality id "") in the assistant filter and the URL. */
export const HOUSE = "house";

/** ChatFilters is what the page is narrowed to. An empty source or assistant is "all". */
export type ChatFilters = { q: string; whose: Whose; source: string; assistant: string };

export const NO_FILTERS: ChatFilters = { q: "", whose: "yours", source: "", assistant: "" };

/** filtersFrom reads the filters out of the page's search params; anything unknown is the default. */
export function filtersFrom(params: URLSearchParams): ChatFilters {
  const whose = params.get("whose") ?? "";
  return {
    q: params.get("q") ?? "",
    whose: (WHOSE as readonly string[]).includes(whose) ? (whose as Whose) : "yours",
    source: params.get("from") ?? "",
    assistant: params.get("assistant") ?? "",
  };
}

/** filterParams writes the filters back, leaving out every default so a plain view has a plain URL. */
export function filterParams(f: ChatFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.q !== "") p.set("q", f.q);
  if (f.whose !== "yours") p.set("whose", f.whose);
  if (f.source !== "") p.set("from", f.source);
  if (f.assistant !== "") p.set("assistant", f.assistant);
  return p;
}

/** filtered is whether anything but the default is on. */
export function filtered(f: ChatFilters): boolean {
  return f.q.trim() !== "" || f.whose !== "yours" || f.source !== "" || f.assistant !== "";
}

type Searchable = Pick<Chat, "title" | "preview"> & Partial<Pick<Chat, "linearIssue">>;

/**
 * matchesSearch looks in a chat's title and its last message, as the list shows them: a ticket's
 * row is titled with its identifier and the issue's own title.
 */
export function matchesSearch(c: Searchable, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (needle === "") return true;
  const ticket = c.linearIssue ? `${c.linearIssue.identifier} · ${c.linearIssue.title}` : "";
  return [c.title, ticket, plainMentions(c.preview)].some((text) => text.toLowerCase().includes(needle));
}

/**
 * whoseCounts is how many chats each choice of the whose filter would list with the other
 * filters as they are, so the menu says what a choice holds before it is made. The conductor
 * counts by whose and source (BrowseChats), with the search and the assistant already applied.
 */
export function whoseCounts(counts: readonly ChatCount[], f: Pick<ChatFilters, "source">): Record<Whose, number> {
  const out: Record<Whose, number> = { yours: 0, shared: 0, workspace: 0 };
  for (const n of counts) {
    if (f.source === "" || n.source === f.source) out[n.whose as Whose] += n.matching;
  }
  return out;
}

/** SourceCount is one pill of the source filter. */
export type SourceCount = { key: string; label: string; count: number };

/**
 * sourceCounts is the source filter: every source the viewer has a chat in under the whose
 * filter, whatever the search and the assistant say, so typing does not reshuffle the control
 * under the cursor; each with how many chats it would list. `all` is the first pill's count.
 */
export function sourceCounts(
  counts: readonly ChatCount[],
  f: Pick<ChatFilters, "whose" | "source">,
): { all: number; sources: SourceCount[] } {
  const by = new Map<string, number>();
  let all = 0;
  for (const n of counts) {
    if (n.whose !== f.whose) continue;
    by.set(n.source, n.matching);
    all += n.matching;
  }
  // A source named in a link stays on the strip with nothing in it, so it can be seen and undone.
  if (f.source !== "" && !by.has(f.source)) by.set(f.source, 0);
  const sources = [...by.keys()]
    .sort(byOriginOrder)
    .map((key) => ({ key, label: originLabel(key), count: by.get(key) ?? 0 }));
  return { all, sources };
}

/** busy is whether something is still happening in a chat: a turn answering, or a task it started. */
export function busy(c: Pick<Chat, "turnRunning" | "taskRunning">): boolean {
  return c.turnRunning || c.taskRunning;
}

/** unreadLabel is a chat's unread count as a chip says it: nothing for none, 99+ past that. */
export function unreadLabel(c: Pick<Chat, "unreadCount">): string {
  const n = unread(c);
  if (n <= 0) return "";
  return n > 99 ? "99+" : String(n);
}

/** sourceName is one chat's source in a table cell: "Web", "Slack", and "Routine" for a routine's. */
export function sourceName(key: string): string {
  return key === "routine" ? "Routine" : originLabel(key);
}

/** openChatAt is the chat on screen at a path, if any: /agent/chat/:id or /agent/chat/a/:who/:id. */
export function openChatAt(pathname: string): string {
  if (pathname !== "/agent/chat" && !pathname.startsWith("/agent/chat/")) return "";
  const parts = pathname.replace(/^\/agent\/chat\/?/, "").split("/").filter(Boolean);
  return parts[0] === "a" ? (parts[2] ?? "") : (parts[0] ?? "");
}

/** SIDEBAR_CHATS is how many web chats the sidebar lists before it leaves the rest to All chats. */
export const SIDEBAR_CHATS = 6;

/** SIDEBAR_APPS is how many conversations from other apps and routines it lists under them. */
export const SIDEBAR_APPS = 6;

/**
 * fromApps is whether a conversation began somewhere other than Podium's own chat box: a Slack
 * thread, a pull request, a ticket, or a routine's run. The sidebar lists those apart from the
 * chats somebody sat down to have, because they arrive by themselves and in numbers.
 */
export function fromApps(c: Pick<Chat, "routineId" | "origin">): boolean {
  return sourceOf(c) !== "web";
}

/**
 * rowLead is what a sidebar row says before its title: the channel, the repository and number,
 * or the ticket. Empty for a chat whose title says it all.
 */
export function rowLead(
  c: Pick<Chat, "origin" | "channel" | "title"> & Partial<Pick<Chat, "linearIssue" | "surfaces">>,
): string {
  if (c.linearIssue) return c.linearIssue.identifier;
  if (c.origin === "slack") return c.channel ? `#${c.channel.replace(/^#/, "")}` : "";
  if (c.origin === "github") {
    const number = /^#\d+/.exec(c.title)?.[0] ?? "";
    const label = c.surfaces?.find((s) => s.kind === "github")?.label ?? "";
    const repo = /([^/#]+)#\d+$/.exec(label)?.[1] ?? "";
    return [repo, number].filter(Boolean).join(" ");
  }
  return "";
}

/** rowTitle is the rest of the row: the title without what rowLead already said. */
export function rowTitle(
  c: Pick<Chat, "origin" | "title"> & Partial<Pick<Chat, "linearIssue">>,
): string {
  if (c.linearIssue) return c.linearIssue.title || c.title;
  if (c.origin === "github") return c.title.replace(/^#\d+(?::\s*)?/, "");
  return c.title || "Untitled chat";
}

/**
 * sidebarChats is the head of a list of the viewer's chats, newest first, for the app sidebar:
 * the first `limit`, and always the open one, so following a link to an old chat still shows
 * where you are. A chat the workspace shares that the viewer never opened is not theirs yet and is left
 * to All chats.
 */
export function sidebarChats<T extends Pick<Chat, "id" | "accessReason" | "lastMessageAt" | "createdAt">>(
  chats: readonly T[],
  active: string,
  limit = SIDEBAR_CHATS,
): { shown: T[]; more: number } {
  const mine = newestFirst(chats.filter((c) => c.accessReason !== "workspace"));
  const shown = mine.slice(0, limit);
  const open = mine.find((c) => c.id === active);
  if (open && !shown.includes(open)) shown.push(open);
  return { shown, more: mine.length - shown.length };
}

/**
 * sidebarMark is the one source mark a sidebar row carries: where the conversation lives when
 * that is not the web, or that it is a routine's. A web chat carries none; it is the default.
 */
export function sidebarMark(c: Pick<Chat, "routineId" | "origin">): string {
  const source = sourceOf(c);
  return source === "web" ? "" : source;
}

/** homePath is Home with an assistant picked: where a conversation with it starts. */
export function homePath(personalityId = ""): string {
  return personalityId === "" ? "/" : `/?assistant=${encodeURIComponent(personalityId)}`;
}

/**
 * shortName is an assistant's name without what follows it: "Ledger" of "Ledger — Finance
 * reviewer". A sidebar row has room for who, not for the job title; its hint gives the whole name.
 */
export function shortName(display: string): string {
  const head = display.split(/\s[—–-]\s|[:(,]/)[0]?.trim() ?? "";
  return head || display;
}
