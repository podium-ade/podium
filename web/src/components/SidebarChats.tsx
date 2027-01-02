import { myChats } from "../lib/chatQueries";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Ellipsis, EyeOff, LogOut, Pencil, Plus, Trash2, Users } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";
import type { Chat } from "../gen/podium/agent/v1/agent_pb";
import {
  chatPath,
  fromApps,
  matchesSearch,
  newestFirst,
  openChatAt,
  rowLead,
  rowTitle,
  shortName,
  SIDEBAR_APPS,
  sidebarChats,
  sidebarMark,
  sourceName,
} from "../lib/chatList";
import { fetchTranscript } from "../lib/chatTranscript";
import { agent, errorMessage } from "../lib/client";
import { relative } from "../lib/format";
import { useViewer } from "../lib/identity";
import { plainMentions } from "../lib/mentions";
import { can } from "../lib/rbac";
import { canWrite, roleOf, sharedByLabel, unread } from "../lib/sharing";
import { cn } from "../lib/utils";
import { OriginMark } from "./agent/OriginMark";
import { ViewingEntry } from "./agent/chat/ViewingEntry";
import { useShell } from "./shell";
import { Skeleton } from "./Skeleton";
import { useToast } from "./Toast";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Tooltip } from "./ui/tooltip";

/** Matches store.MaxChatTitleRunes — the input refuses more, the server does too. */
const MAX_CHAT_TITLE = 80;

/** SEARCH_HITS is how many matching chats the sidebar's search lists before All chats takes over. */
const SEARCH_HITS = 6;

/** UNDER_ACTIONS is how much of a title's end the actions button covers when it shows, in pixels. */
const UNDER_ACTIONS = 24;

/** useCutOff is how an element's one line sits in the room it has: "cut" is longer than it, and its
 *  end is always faded; "near" fits, but ends where the actions button comes, and is faded only
 *  while that shows; "" is clear of both and keeps its last letters. */
function useCutOff() {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [cut, setCut] = useState<"" | "near" | "cut">("");
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const look = () => {
      if (el.scrollWidth > el.clientWidth) return setCut("cut");
      const line = document.createRange();
      line.selectNodeContents(el);
      const end = line.getBoundingClientRect?.().right ?? 0;
      setCut(end > el.getBoundingClientRect().right - UNDER_ACTIONS ? "near" : "");
    };
    const box = new ResizeObserver(look);
    box.observe(el);
    // A rename or a heavier weight changes the line, not the box.
    const line = new MutationObserver(look);
    line.observe(el, { characterData: true, childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    return () => {
      box.disconnect();
      line.disconnect();
    };
  }, [el]);
  return [setEl, cut] as const;
}

/** AIM_MS is how long the pointer rests on a row before its conversation is read ahead. */
const AIM_MS = 60;

/** SectionHead names a list of chats, with room for one action at its end. */
function SectionHead({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-2 pl-3 md:min-h-9">
      <h2 className="text-xs font-bold tracking-[0.08em] text-muted uppercase">{children}</h2>
      {action}
    </div>
  );
}

/**
 * SidebarChats is the viewer's conversations in the app sidebar, in two lists, each newest
 * first. **Chats** are the ones had here, in Podium's own box. **Apps and routines** are the ones
 * that arrive by themselves: Slack threads, pull requests, tickets and routines' runs. Together
 * they would be one list of whichever app is busiest. All chats, after both, has every one.
 *
 * It is every chat of theirs across every assistant, because the sidebar is the same on every
 * page. A row says what sets its chat apart and nothing else: where it lives when that is not
 * the web, whose assistant it is with, that it is shared, that it is working, that it has
 * something unread. Renaming, leaving, hiding and deleting are in the row's menu.
 */
export function SidebarChats({
  query = "",
  onNavigate,
}: {
  /** query is the sidebar's search, trimmed. With one, the list is the chats that match it. */
  query?: string;
  onNavigate: () => void;
}) {
  const viewer = useViewer();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { viewing, setViewing } = useShell();
  const qc = useQueryClient();
  const toast = useToast();
  const allowed = viewer?.agentEnabled === true && can(viewer, "chat", "view");
  const active = openChatAt(pathname);

  // One read for the whole app: the inbox's list of every chat (hooks/useNotifications), asked
  // for often enough here that a turn started in another tab shows as running.
  const chats = useQuery({
    ...myChats,
    enabled: allowed,
    refetchInterval: 10_000,
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["agent", "chats"] });
  const allRef = useRef<HTMLAnchorElement>(null);
  const gone = (chat: Chat) => {
    if (active === chat.id) {
      void navigate("/");
      return;
    }
    // The row goes, and the keyboard was on it: it moves to All chats, after the lists, not to the
    // top of the page.
    const at = document.activeElement;
    if (!at || at === document.body || at.closest("[data-chat]")?.getAttribute("data-chat") === chat.id) {
      allRef.current?.focus();
    }
  };
  const rename = useMutation({
    mutationFn: (v: { id: string; title: string }) => agent.renameChat({ chatId: v.id, title: v.title }),
    onSuccess: refresh,
    onError: (err) => toast(errorMessage(err)),
  });
  // The chat outlives the open flag, so the dialog keeps its title while it fades out.
  const [pendingDelete, setPendingDelete] = useState<Chat | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const deleteFrom = useRef<HTMLElement | null>(null);
  const remove = useMutation({
    mutationFn: (chat: Chat) => agent.deleteChat({ chatId: chat.id }),
    onSuccess: async (_res, chat) => {
      setDeleteOpen(false);
      toast(`${chat.title} deleted.`, "ok");
      await refresh();
      gone(chat);
    },
    onError: (err) => toast(errorMessage(err)),
  });
  // Leaving takes the viewer out of somebody else's chat. Speaking in it again, from any
  // surface, brings them back, so there is nothing to confirm.
  const leave = useMutation({
    mutationFn: (chat: Chat) => agent.leaveChat({ chatId: chat.id }),
    onSuccess: async (_res, chat) => {
      toast(`You left ${chat.title}.`, "ok");
      await refresh();
      await qc.invalidateQueries({ queryKey: ["agent", "sessions"] });
      gone(chat);
    },
    onError: (err) => toast(errorMessage(err)),
  });
  // Hiding takes a Linear ticket's conversation out of the list until something new is said
  // in it. It stays in the Issues view, so there is nothing to confirm.
  const hide = useMutation({
    mutationFn: (chat: Chat) => agent.setChatRailHidden({ chatId: chat.id, hidden: true }),
    onSuccess: async (_res, chat) => {
      toast(`${chat.linearIssue?.identifier || chat.title} is hidden until something new is said in it.`, "ok");
      await refresh();
      gone(chat);
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const unwatch = useMutation({
    mutationFn: (chat: Chat) => agent.setChatWatched({ chatId: chat.id, watched: false }),
    onSuccess: async (_res, chat) => {
      toast(`${chat.title || "This chat"} is no longer watched.`, "ok");
      // The open conversation's header offers Watch again: it reads this copy of the chat.
      setViewing((v) => (v && v.id === chat.id ? { ...v, watched: false } : v));
      await refresh();
    },
    onError: (err) => toast(errorMessage(err)),
  });

  // The chats that were there when the list first arrived. One that turns up afterwards (just
  // started on Home, or shared a moment ago) comes in with a short entrance, so the eye finds it.
  const [known, setKnown] = useState<ReadonlySet<string> | null>(null);
  if (known === null && chats.data) setKnown(new Set(chats.data.chats.map((c) => c.id)));

  // The entrance is played once: a row moved by a newer one, renamed, or hidden with the phone's
  // drawer would otherwise start it again.
  const settled = (id: string) => setKnown((v) => (v === null || v.has(id) ? v : new Set(v).add(id)));

  if (!allowed) return null;

  const list = chats.data?.chats ?? [];
  const searching = query !== "";
  const hits = searching ? newestFirst(list.filter((c) => matchesSearch(c, query))) : [];
  // A search looks for one conversation, wherever it is: its matches are one list.
  const shown = searching
    ? hits.slice(0, SEARCH_HITS)
    : sidebarChats(list.filter((c) => !fromApps(c)), active).shown;
  const apps = searching ? [] : sidebarChats(list.filter(fromApps), active, SIDEBAR_APPS).shown;
  const more = Math.max(0, hits.length - SEARCH_HITS);
  const all = searching ? `/agent/chats?q=${encodeURIComponent(query)}` : "/agent/chats";
  // The open chat has no row when it is not one of the viewer's: the conversation says what
  // it is, and the list says so at its head.
  const listed = list.some((c) => c.id === active && c.accessReason !== "workspace");
  const viewingEntry = !searching && active !== "" && !listed && viewing?.id === active ? viewing : undefined;
  const deleteStopsTask = pendingDelete?.turnRunning === true || pendingDelete?.taskRunning === true;
  const viewerLogin = viewer?.login ?? "";

  const chatRow = (c: Chat) => (
    <ChatRow
      key={c.id}
      chat={c}
      active={c.id === active}
      arrived={known !== null && !known.has(c.id)}
      viewerLogin={viewerLogin}
      deleting={remove.isPending && remove.variables?.id === c.id}
      onNavigate={onNavigate}
      onRename={(title) => rename.mutateAsync({ id: c.id, title }).then(() => undefined)}
      onArrived={() => settled(c.id)}
      onAim={() => void fetchTranscript(qc, c.id)}
      onDelete={(from) => {
        deleteFrom.current = from;
        setPendingDelete(c);
        setDeleteOpen(true);
      }}
      onLeave={() => leave.mutate(c)}
      onHide={() => hide.mutate(c)}
      onUnwatch={() => unwatch.mutate(c)}
    />
  );

  return (
    <>
    <section aria-label="Chats" className="mt-3 flex flex-col gap-0.5">
      <SectionHead
        action={
        <Tooltip label="New chat">
          <Link
            to="/"
            data-nav-item=""
            data-testid="chat-new"
            aria-label="New chat"
            onClick={onNavigate}
            className="grid size-11 place-items-center rounded-md text-muted hover:bg-raised hover:text-fg md:size-9"
          >
            <Plus aria-hidden className="size-4" />
          </Link>
        </Tooltip>
        }
      >
        Chats
      </SectionHead>

      <ul data-testid="chat-list" className="flex flex-col gap-0.5">
        {chats.isPending
          ? Array.from({ length: 5 }, (_, i) => (
              <li key={i} className="flex h-9 items-center px-3" aria-hidden>
                <Skeleton className="h-3.5" style={{ width: `${55 + ((i * 17) % 35)}%` }} />
              </li>
            ))
          : null}
        {viewingEntry ? <ViewingEntry chat={viewingEntry} viewerLogin={viewerLogin} /> : null}
        {chats.isError ? (
          <li className="px-3 py-2 text-sm leading-relaxed text-muted">Your chats could not be read.</li>
        ) : null}
        {chats.isSuccess && shown.length === 0 ? (
          <li className="px-3 py-2 text-sm leading-relaxed text-muted">
            {searching ? "None of your chats match." : "No chats yet. Start one from Home and it appears here."}
          </li>
        ) : null}
        {shown.map(chatRow)}
      </ul>
    </section>

    {apps.length > 0 ? (
      <section aria-label="Apps and routines" className="mt-3 flex flex-col gap-0.5">
        <SectionHead>Apps and routines</SectionHead>
        <ul data-testid="chat-list-apps" className="flex flex-col gap-0.5">
          {apps.map(chatRow)}
        </ul>
      </section>
    ) : null}

    {/* After both lists, since it has every chat of either. */}
    <div className="mt-2">
      <Link
        ref={allRef}
        to={all}
        data-nav-item=""
        data-testid="chat-all"
        aria-current={!searching && pathname === "/agent/chats" ? "page" : undefined}
        onClick={onNavigate}
        className={cn(
          "group/all flex min-h-11 items-center gap-2 rounded-md border border-transparent px-3 text-sm font-semibold text-soft md:min-h-9",
          "hover:border-border hover:bg-raised hover:text-fg",
          !searching && pathname === "/agent/chats" && "border-line-strong bg-raised text-fg hover:border-line-strong",
        )}
      >
        <span className="min-w-0 truncate">{searching ? "Search all chats" : "All chats"}</span>
        <ChevronRight
          aria-hidden
          className="size-3.5 shrink-0 text-muted transition-transform duration-150 group-hover/all:translate-x-0.5 motion-reduce:transition-none"
        />
        {more > 0 ? (
          <span className="ml-auto text-xs font-normal text-muted tabular-nums">
            <span className="sr-only">, </span>
            {more} more
          </span>
        ) : null}
      </Link>
    </div>

      <Dialog
        open={deleteOpen}
        onOpenChange={(open) => {
          if (!open) setDeleteOpen(false);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(e) => {
            // The menu item that opened it is gone: back to the row's actions button.
            e.preventDefault();
            deleteFrom.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="[overflow-wrap:anywhere]">
              {deleteStopsTask
                ? `Stop the task and delete ${pendingDelete.title}?`
                : `Delete ${pendingDelete?.title}?`}
            </DialogTitle>
            <DialogDescription>
              The conversation goes with it. There is no undo, and nothing else holds a copy.
            </DialogDescription>
          </DialogHeader>
          {deleteStopsTask ? (
            <Alert variant="warn" role="note">
              A task is running in this chat. Confirming asks the node to stop it (SIGTERM, then
              up to 30 seconds) and then deletes the conversation.
            </Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setDeleteOpen(false)}>
              Keep
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="chat-delete-confirm"
              aria-label={
                deleteStopsTask
                  ? `Stop the task and delete ${pendingDelete.title}`
                  : pendingDelete
                    ? `Confirm deleting ${pendingDelete.title}`
                    : undefined
              }
              disabled={remove.isPending}
              onClick={() => {
                if (pendingDelete) remove.mutate(pendingDelete);
              }}
            >
              {remove.isPending
                ? deleteStopsTask
                  ? "Stopping…"
                  : "Deleting…"
                : deleteStopsTask
                  ? "Stop and delete"
                  : "Delete chat"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ChatRow({
  chat,
  active,
  arrived,
  viewerLogin,
  deleting,
  onNavigate,
  onArrived,
  onAim,
  onRename,
  onDelete,
  onLeave,
  onHide,
  onUnwatch,
}: {
  chat: Chat;
  active: boolean;
  /** arrived is true for a chat that joined the list after it was first read. */
  arrived: boolean;
  viewerLogin: string;
  deleting: boolean;
  onNavigate: () => void;
  /** onArrived says the entrance has played. */
  onArrived: () => void;
  /** onAim says the viewer is about to open it, so its messages can be read ahead. */
  onAim: () => void;
  onRename: (title: string) => Promise<void>;
  /** onDelete asks to delete it; `from` is what the keyboard goes back to if the answer is no. */
  onDelete: (from: HTMLElement | null) => void;
  onLeave: () => void;
  onHide: () => void;
  onUnwatch: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(chat.title);
  const [saving, setSaving] = useState(false);
  const ignoreBlur = useRef(false);
  const inFlight = useRef(false);
  const actionsRef = useRef<HTMLButtonElement>(null);
  // Renaming swaps the row for an input. `renaming` keeps the closing menu from taking the focus
  // from it; `refocus` gives it back to the row when the keyboard ends the rename.
  const renaming = useRef(false);
  const [titleRef, cut] = useCutOff();
  // Resting on a row for a moment is aiming at it; passing over it on the way to another is not.
  const aiming = useRef(0);
  const aim = () => {
    window.clearTimeout(aiming.current);
    aiming.current = window.setTimeout(onAim, AIM_MS);
  };
  const unaim = () => window.clearTimeout(aiming.current);
  useEffect(() => unaim, []);
  const refocus = useRef(false);
  useEffect(() => {
    if (editing || !refocus.current) return;
    refocus.current = false;
    actionsRef.current?.focus();
  }, [editing]);
  // The server says the viewer's role and the menu follows it: the owner renames and deletes,
  // an editor renames and leaves, a viewer leaves. An older server says no role, and then
  // somebody else's web chat is read-only. A mirrored thread has no login, so its rename and
  // delete stay.
  const role = roleOf(chat);
  const foreign = role === "" && chat.login !== "" && viewerLogin !== "" && chat.login !== viewerLogin;
  // A Linear ticket's conversation is here because the viewer touched the issue: it is named
  // after the issue, and nobody leaves or deletes it — they hide it until it moves.
  const ticket = chat.linearIssue;
  const mayRename = !ticket && (role === "" ? !foreign : canWrite(role));
  const mayDelete = !ticket && (role === "" ? !foreign : role === "owner");
  const mayLeave = !ticket && (role === "editor" || role === "viewer");
  const mayHide = Boolean(ticket);
  // A chat the viewer watches is in the list by their choice, and leaves it the same way.
  const mayUnwatch = chat.watched;
  const menu = mayRename || mayDelete || mayLeave || mayHide || mayUnwatch;
  const unreadCount = active ? 0 : unread(chat);

  const start = () => {
    if (!mayRename) return;
    ignoreBlur.current = false;
    setDraft(chat.title);
    setEditing(true);
  };
  const cancel = () => {
    ignoreBlur.current = true;
    setDraft(chat.title);
    setEditing(false);
  };
  const submit = async () => {
    if (inFlight.current) return;
    const next = draft.trim();
    if (next === "" || next === chat.title) {
      cancel();
      return;
    }
    inFlight.current = true;
    setSaving(true);
    try {
      await onRename(next);
      ignoreBlur.current = true;
      setEditing(false);
    } catch {
      // The mutation already toasted.
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <li>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            refocus.current = true;
            void submit();
          }}
        >
          <Input
            data-testid="chat-title-input"
            aria-label="Chat title"
            value={draft}
            maxLength={MAX_CHAT_TITLE}
            // Not disabled: that would drop the keyboard, and a refused title is still there to fix.
            readOnly={saving}
            aria-busy={saving}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              refocus.current = false;
              if (!ignoreBlur.current) void submit();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                refocus.current = true;
                cancel();
              }
            }}
            className="h-9 px-2.5 text-sm"
          />
        </form>
      </li>
    );
  }

  // Busy while the assistant is answering OR a task it delegated is still going: the turn
  // ends the moment it has delegated, the work does not.
  const running = chat.turnRunning || chat.taskRunning;
  const mark = sidebarMark(chat);
  const shared = sharedByLabel(chat) || (chat.sharedWithMe ? `shared by ${chat.login}` : "");
  const lead = rowLead(chat);
  const words = rowTitle(chat);
  const title = chat.title || "Untitled chat";
  const where = chat.channel ? `#${chat.channel}` : "";
  const hint = (
    <span className="block max-w-64 space-y-0.5 py-0.5">
      <span className="block font-medium text-fg">
        {[
          mark ? sourceName(mark) : "",
          where,
          ticket?.stateName ?? "",
          ticket?.waitingOnMe ? "waiting on you" : "",
          chat.personalityDisplay ? `with ${chat.personalityDisplay}` : "",
          chat.startedBy ? `started by ${chat.startedBy}` : "",
          shared,
        ]
          .filter(Boolean)
          .join(" · ") || "Chat"}
      </span>
      <span className="line-clamp-2 block text-muted">{plainMentions(chat.preview) || "Nothing said yet"}</span>
      <span className="block text-faint">
        {running ? "Running · " : ""}
        {relative(chat.lastMessageAt ?? chat.createdAt)}
      </span>
    </span>
  );

  return (
    <li
      data-chat={chat.id}
      data-arrived={arrived ? "" : undefined}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget) onArrived();
      }}
      className={cn(
        "group relative flex items-center rounded-md border transition-colors duration-150",
        arrived && "chat-row-in",
        active ? "border-line-strong bg-raised" : "border-transparent hover:border-border hover:bg-raised",
      )}
    >
      <Tooltip label={hint} side="right">
        <Link
          to={chatPath(chat.personalityId, chat.id)}
          data-nav-item=""
          data-testid="chat-row"
          aria-current={active ? "page" : undefined}
          onPointerEnter={aim}
          onPointerLeave={unaim}
          onPointerDown={onAim}
          onFocus={aim}
          onBlur={unaim}
          onClick={onNavigate}
          onDoubleClick={(e) => {
            e.preventDefault();
            start();
          }}
          className={cn(
            "flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md pr-2 pl-3 text-left text-sm md:min-h-9",
            // A phone has no hover, so the actions button is always there and the row keeps clear of it.
            menu && "max-md:pr-12",
          )}
        >
          <span
            ref={titleRef}
            data-cut={cut || undefined}
            className={cn(
              // A long one runs on a little way under the marks and fades out there.
              "row-title min-w-0 flex-1 overflow-hidden whitespace-nowrap transition-colors duration-150",
              active ? "font-bold text-fg" : unreadCount > 0 ? "font-semibold text-fg" : "text-soft group-hover:text-fg",
            )}
          >
            {lead ? <span className="font-semibold text-muted tabular-nums">{lead}</span> : null}
            {lead && words ? " · " : null}
            {words}
          </span>
          {/* What sets this chat apart, at the end of the row. The actions button takes the
              same place on hover, and these step out of its way. */}
          <span
            className={cn(
              "relative flex shrink-0 items-center gap-1.5 transition-opacity duration-150",
              menu &&
                "md:group-focus-within:opacity-0 md:group-hover:opacity-0 md:group-has-[[data-state=open]]:opacity-0",
            )}
          >
            {chat.personalityDisplay ? (
              <span
                data-testid="chat-row-assistant"
                title={chat.personalityDisplay}
                className="max-w-20 truncate text-xs text-muted"
              >
                {shortName(chat.personalityDisplay)}
              </span>
            ) : null}
            {shared ? (
              <span data-testid="chat-row-shared" role="img" aria-label={shared} className="grid place-items-center text-muted">
                <Users aria-hidden className="size-3.5" />
              </span>
            ) : null}
            {mark ? (
              <span data-testid="chat-row-mark" role="img" aria-label={`From ${sourceName(mark)}`}>
                <OriginMark origin={mark} quiet />
              </span>
            ) : null}
            {ticket?.waitingOnMe ? (
              <span
                data-testid="chat-row-waiting"
                role="img"
                aria-label="Waiting on you"
                className="size-1.5 rounded-full bg-warn"
              />
            ) : null}
            {running ? (
              <span role="img" aria-label="Running" className="relative inline-flex size-1.5">
                <span aria-hidden className="absolute inline-flex size-full animate-ping rounded-full bg-run opacity-60" />
                <span aria-hidden className="relative inline-flex size-1.5 rounded-full bg-run" />
              </span>
            ) : null}
            {unreadCount > 0 ? (
              <span
                data-testid="chat-row-unread"
                role="img"
                aria-label={`${unreadCount > 99 ? "99+" : unreadCount} unread`}
                className="size-[7px] rounded-[1px] bg-fg"
              />
            ) : null}
          </span>
        </Link>
      </Tooltip>
      {!menu ? null : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              ref={actionsRef}
              type="button"
              data-testid="chat-actions"
              aria-label={`Actions for ${title}`}
              className="absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-panel hover:text-fg focus-visible:opacity-100 data-[state=open]:bg-panel data-[state=open]:opacity-100 max-md:size-11 max-md:opacity-100"
            >
              <Ellipsis className="size-4" />
            </button>
          </DropdownMenuTrigger>
          {/* Rename swaps the row for an input; handing focus back to the trigger would blur
              it the moment it appears. */}
          <DropdownMenuContent
            align="start"
            className="min-w-36"
            onCloseAutoFocus={(e) => {
              if (renaming.current) e.preventDefault();
              renaming.current = false;
            }}
          >
            {mayRename ? (
              <DropdownMenuItem
                data-testid="chat-rename"
                aria-label={`Rename ${title}`}
                onSelect={() => {
                  renaming.current = true;
                  start();
                }}
              >
                <Pencil />
                Rename
              </DropdownMenuItem>
            ) : null}
            {mayUnwatch ? (
              <DropdownMenuItem data-testid="chat-unwatch" aria-label={`Unwatch ${title}`} onSelect={onUnwatch}>
                <EyeOff />
                Unwatch
              </DropdownMenuItem>
            ) : null}
            {mayHide ? (
              <DropdownMenuItem data-testid="chat-hide" aria-label={`Hide ${title}`} onSelect={onHide}>
                <EyeOff />
                Hide
              </DropdownMenuItem>
            ) : null}
            {mayLeave ? (
              <DropdownMenuItem data-testid="chat-leave" aria-label={`Leave ${title}`} onSelect={onLeave}>
                <LogOut />
                Leave
              </DropdownMenuItem>
            ) : null}
            {mayDelete ? (
              <DropdownMenuItem
                variant="danger"
                data-testid="chat-delete"
                aria-label={`Delete ${title}`}
                disabled={deleting}
                onSelect={() => onDelete(actionsRef.current)}
              >
                <Trash2 />
                Delete
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}
