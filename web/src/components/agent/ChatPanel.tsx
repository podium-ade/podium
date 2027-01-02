import { myChats } from "../../lib/chatQueries";
import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Monitor, ShieldCheck, Sparkles, Users } from "lucide-react";
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { markChatSeen } from "../../lib/chatSeen";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Code, ConnectError } from "@connectrpc/connect";
import { type Assistant, type Chat, type ChatMessage } from "../../gen/podium/agent/v1/agent_pb";
import { useAgents } from "../../hooks/useAgents";
import { useChatStream } from "../../hooks/useChatStream";
import { INHERIT, type AgentChoice } from "../../lib/agents";
import { dropTranscript, keepTranscript, transcriptOf } from "../../lib/chatTranscript";
import { agent, connectCode, errorMessage, isAgentUnreachable } from "../../lib/client";
import { useViewer } from "../../lib/identity";
import { assistantName, useBrand } from "../../lib/brand";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { mentionsPodium } from "../../lib/mentions";
import { inheritedAssistant } from "../../lib/personality";
import { canWrite, roleOf } from "../../lib/sharing";
import { cn } from "../../lib/utils";
import { Empty } from "../Empty";
import { desktopCandidate, useDesktopTask } from "../../lib/desktop";
import { DesktopPane } from "./DesktopPane";
import { Skeleton } from "../Skeleton";
import { useToast } from "../Toast";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ChatComposer, type QueuedItem } from "./ChatComposer";
import { LinearMcpHint } from "./LinearMcpHint";
import { ChatPullRequests } from "./ChatPullRequests";
import { LinearIssuePanel } from "./LinearIssuePanel";
import { QuietRuns, RoutineCard } from "./RoutineCard";
import { ChatPeople, ChatSurfaces } from "./chat/ChatPeople";
import { ChatReminders } from "./chat/ChatReminders";
import { ShareButton } from "./chat/ShareDialog";
import { WatchButton } from "./chat/ViewingEntry";
import { ConductorDown } from "./ConductorDown";
import { fromFirstTurn, toThread } from "../../lib/chatThread";
import { homePath } from "../../lib/chatList";
import { useShell } from "../shell";


/**
 * The first segment of /agent/chat is a chat id. `a` is the one reserved prefix, because
 * chat ids are `chat_` plus a ULID, so a personality can live at /agent/chat/a/:id/:chatId
 * without taking over an existing link.
 */
function parseChatPath(splat: string): { personalityId: string; chatId: string; redirect: boolean } {
  const parts = splat.split("/").filter(Boolean);
  if (parts[0] !== "a") return { personalityId: "", chatId: parts[0] ?? "", redirect: false };
  if (!parts[1]) return { personalityId: "", chatId: "", redirect: true };
  return { personalityId: parts[1], chatId: parts[2] ?? "", redirect: false };
}

// The thread, its markdown and its highlighter are most of this screen's weight and none of
// any other's, so they load with the first conversation opened.
// The transcript is its own chunk. ChatPanel starts fetching it as soon as it mounts, so a chat
// opened from the arrival does not sit on an empty pane while it downloads.
const loadChatThread = () => import("./chat/ChatThread");
const ChatThread = lazy(() => loadChatThread().then((m) => ({ default: m.ChatThread })));

/** Matches store.MaxChatTitleRunes — the input refuses more, the server does too. */
const MAX_CHAT_TITLE = 80;

/**
 * ChatPanel is the web chat: the third place a turn can start from, and the only one whose
 * transcript Podium itself holds.
 *
 * EVERYTHING IN A BUBBLE IS CONTENT. A human wrote the questions and a task wrote the
 * answers; this screen renders both through chat/MarkdownText.tsx, which emits no raw HTML
 * and makes any link scheme but a web one inert. Nothing here interprets what an agent said.
 */
export function ChatPanel() {
  const navigate = useNavigate();
  // The tab's route is `chat/*`. The first segment is the chat id, except `a`, which names
  // a personal assistant: /agent/chat/a/:id and /agent/chat/a/:id/:chatId.
  const splat = useParams()["*"] ?? "";
  useEffect(() => {
    void loadChatThread();
  }, []);
  const route = useMemo(() => parseChatPath(splat), [splat]);
  const active = route.chatId;
  const personalityId = route.personalityId;
  const qc = useQueryClient();
  const toast = useToast();
  const { viewing: shown, setViewing } = useShell();
  // A conversation starts on Home, with this address's assistant picked there.
  const home = homePath(personalityId);

  // Every chat of the viewer's: the list the app sidebar draws (components/SidebarChats), read
  // here for what its row already says about the open one, before the stream does.
  const chats = useQuery({
    ...myChats,
    enabled: active !== "",
    // A turn started in another tab, or by somebody else's browser on the same login,
    // changes turn_running and the preview. Nothing else here would notice.
    refetchInterval: 10_000,
  });
  // Chats shared with every member and not opened yet (phase 5).
  const workspace = useQuery({
    queryKey: ["agent", "chats", "workspace"],
    queryFn: () => agent.listChats({ section: "workspace" }),
    enabled: active !== "",
    refetchInterval: 30_000,
  });
  const voices = useQuery({
    queryKey: ["agent", "personalities"],
    queryFn: () => agent.listPersonalities({}),
    enabled: active !== "",
    staleTime: 30_000,
  });
  const playbooks = useQuery({
    queryKey: ["agent", "playbooks"],
    queryFn: () => agent.listPlaybooks({}),
    enabled: active !== "",
    staleTime: 5 * 60_000,
  });

  // The open chat's latest message has been seen, so the inbox does not announce it.
  useEffect(() => {
    const chat = chats.data?.chats.find((c) => c.id === active);
    if (!chat?.lastMessageAt) return;
    markChatSeen(chat.id, Number(chat.lastMessageAt.seconds) * 1000 + Math.floor(chat.lastMessageAt.nanos / 1e6));
  }, [active, chats.data]);

  const rename = useMutation({
    mutationFn: (v: { id: string; title: string }) =>
      agent.renameChat({ chatId: v.id, title: v.title }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["agent", "chats"] });
    },
    onError: (err) => toast(errorMessage(err)),
  });

  // Watching keeps a chat the viewer may read in their list for good; unwatching takes it out.
  // It grants nothing, so the server checks they may read it.
  const watch = useMutation({
    mutationFn: (v: { chat: Chat; on: boolean }) => agent.setChatWatched({ chatId: v.chat.id, watched: v.on }),
    onSuccess: async (_res, v) => {
      toast(v.on ? `${v.chat.title || "This chat"} stays in your chats.` : `${v.chat.title || "This chat"} is no longer watched.`, "ok");
      setOpened((prev) => (prev && prev.id === v.chat.id ? { ...prev, watched: v.on } : prev));
      await qc.invalidateQueries({ queryKey: ["agent", "chats"] });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  // The open chat as its stream described it. The sidebar is told, so it can say where the
  // viewer is when the chat is not in their list. It is only ever the open chat's: another
  // id is ignored.
  const [opened, setOpened] = useState<Chat | undefined>(undefined);
  useEffect(() => {
    setViewing(opened?.id === active ? opened : undefined);
    return () => setViewing(undefined);
  }, [opened, active, setViewing]);
  const viewer = useViewer();
  // The dev token's list is every chat already: it has nothing to watch.
  const mayWatch = viewer !== undefined && viewer.kind !== IdentityKind.LOCAL_TOKEN;

  const renameChat = (id: string, title: string) =>
    rename.mutateAsync({ id, title }).then(() => undefined);

  // n starts a new conversation when the composer is not focused.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "n" || e.metaKey || e.ctrlKey || e.altKey) return;
      const el = document.activeElement;
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return;
      if (el instanceof HTMLElement && el.isContentEditable) return;
      // In an open menu or dialog the letter is that one's, not the page's.
      if (el?.closest('[role="menu"], [role="dialog"]')) return;
      e.preventDefault();
      navigate(home);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [home, navigate]);

  // A chat address with no chat in it is where a conversation used to start. Home is that
  // place now, and old links and bookmarks land on it with their assistant picked.
  if (route.redirect) return <Navigate to="/" replace />;
  if (active === "") return <Navigate to={home} replace />;

  if (connectCode(chats.error) === Code.FailedPrecondition) {
    return (
      <div className="p-6">
        <Empty
          title="The chat is not available on this conductor"
          hint="podium-agent serves it with no extra configuration. See docs/agent.md#chat."
        />
      </div>
    );
  }
  if (connectCode(chats.error) === Code.Unauthenticated) {
    return (
      <div className="p-6">
        <Empty
          title="The conductor does not know who you are"
          hint="A chat belongs to a login, and podium-server asserts it. Reload, and check that this control plane's identity middleware is configured."
        />
      </div>
    );
  }
  if (chats.isError && !isAgentUnreachable(chats.error)) {
    return (
      <div className="p-6">
        <Empty title="Could not read your chats" hint={errorMessage(chats.error)} />
      </div>
    );
  }

  const list = chats.data?.chats ?? [];
  // What is in the viewer's lists, and what the workspace shares that they have not opened.
  // A chat in both (just opened) is taken once, from their own list.
  const own = new Set(list.map((c) => c.id));
  const known = [...list, ...(workspace.data?.chats ?? []).filter((c) => !own.has(c.id))];
  const listed = known.find((c) => c.id === active);
  // The open chat, for the header's Watch: its list row when it has one, else what its
  // stream said. A members-shared chat not opened yet is in no list of theirs.
  // The shell's copy of it comes first: the sidebar's row can unwatch a chat, and says so there.
  const streamed = shown?.id === active ? shown : opened?.id === active ? opened : undefined;
  const viewing = listed ?? streamed;
  const inList = listed !== undefined && listed.accessReason !== "workspace";
  const onWatch = (on: boolean) => {
    if (viewing) watch.mutate({ chat: viewing, on });
  };
  const selectedVoice = (voices.data?.personalities ?? []).find((p) => p.id === personalityId);
  // Bubbles keep Podium's display name. The chip shows this voice's model when it has one.
  const answeredBy = inheritedAssistant(playbooks.data?.assistant, selectedVoice);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* The pane has no page gutter of its own, so the banner is chrome across the top of
          it, flush with the composer, rather than a card floating in from a padding nobody
          else on this screen uses. */}
      {isAgentUnreachable(chats.error) ? (
        <div className="shrink-0 border-b border-border bg-panel px-5 py-3">
          <ConductorDown
            className="max-w-none"
            what="Your chats could not be read"
            onRetry={() => void chats.refetch()}
            retrying={chats.isFetching}
          />
        </div>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
        {/* Keyed on the chat: a switch remounts the conversation, so its model choice and
            scroll position start fresh without an effect resetting them. */}
        <Conversation
          key={active}
          chatId={active}
          title={listed?.title ?? ""}
          remembered={storedChoice(listed)}
          listedOrigin={listed?.origin}
          listedChannel={listed?.channel}
          listedLogin={listed?.login}
          listedRole={listed?.myRole}
          listedSharedWithMe={listed?.sharedWithMe}
          listedMultiplayer={listed?.multiplayer}
          listedRoutineId={listed?.routineId}
          listedEmpty={listed?.preview === ""}
          onRename={(title) => renameChat(active, title)}
          onLeave={() => navigate(home)}
          onChat={setOpened}
          watch={
            mayWatch && viewing && (!inList || viewing.watched)
              ? { watched: viewing.watched, busy: watch.isPending, onWatch }
              : undefined
          }
          assistant={answeredBy}
        />
      </div>
    </div>
  );
}

function ConversationTitle({
  title,
  channel,
  onRename,
  fallback = "Chat",
  canRename = true,
  actions,
}: {
  title: string;
  channel?: string;
  onRename: (title: string) => Promise<void>;
  /** canRename is false for a viewer: the title is shown, not editable. */
  canRename?: boolean;
  /** actions sit at the right end of the bar: the Share button. */
  actions?: ReactNode;
  /** fallback is the title slot when the chat has no name yet. */
  fallback?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [saving, setSaving] = useState(false);
  const ignoreBlur = useRef(false);

  const start = () => {
    if (!title || !canRename) return;
    ignoreBlur.current = false;
    setDraft(title);
    setEditing(true);
  };

  const cancel = () => {
    ignoreBlur.current = true;
    setDraft(title);
    setEditing(false);
  };

  const submit = async () => {
    const next = draft.trim();
    if (next === "" || next === title) {
      cancel();
      return;
    }
    setSaving(true);
    try {
      await onRename(next);
      ignoreBlur.current = true;
      setEditing(false);
    } catch {
      // The mutation already toasted.
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border bg-panel px-4 sm:px-5">
      {channel ? (
        <span
          data-testid="chat-channel"
          className="shrink-0 rounded-md bg-raised px-1.5 py-0.5 font-mono text-xs text-muted"
        >
          #{channel}
        </span>
      ) : null}
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="min-w-0 flex-1"
        >
          <Input
            data-testid="chat-title-input"
            aria-label="Chat title"
            value={draft}
            maxLength={MAX_CHAT_TITLE}
            disabled={saving}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (!ignoreBlur.current) void submit();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                cancel();
              }
            }}
            className="h-8 px-2"
          />
        </form>
      ) : (
        <button
          type="button"
          data-testid="chat-title"
          onClick={start}
          title="Rename"
          disabled={!title}
          className="min-w-0 truncate rounded-md text-left text-base font-medium tracking-tight text-fg outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-ring/50 disabled:text-muted"
        >
          {title || fallback}
        </button>
      )}
      {actions ? <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}

function Conversation({
  chatId,
  title,
  remembered,
  listedOrigin,
  listedChannel,
  listedLogin,
  listedEmpty,
  listedRole,
  listedSharedWithMe,
  listedMultiplayer,
  listedRoutineId,
  onRename,
  onLeave,
  onChat,
  watch,
  assistant,
}: {
  chatId: string;
  title: string;
  /** remembered is what this chat was last answered on, from the list row. */
  remembered?: AgentChoice;
  /**
   * listedOrigin is where the conversation lives, as the LIST row already said. The stream
   * says so too, but only once it is open — and deriving "is this read-only" from the stream
   * alone rendered a composer for a mirrored thread and then took it away again.
   */
  listedOrigin?: string;
  /** listedChannel is the Slack channel name the list row already has, if any. */
  listedChannel?: string;
  /** listedLogin is the owner the list row already has. Empty for a mirrored thread. */
  listedLogin?: string;
  /**
   * listedEmpty is true when the list row has no preview yet — a new chat. A chat the list does
   * not have yet (still loading, or opened from a link) is not empty. The connecting
   * skeleton is a fake user bubble and would flash before the greeting.
   */
  listedEmpty?: boolean;
  /**
   * listedRole and listedSharedWithMe are what the list row says this viewer may do, for the
   * same reason as listedOrigin: the stream's own chat frame lands after the first render, and
   * a viewer was shown the composer until it did.
   */
  listedRole?: string;
  listedSharedWithMe?: boolean;
  /** listedMultiplayer is whether the list row says other people are in it: faces to come. */
  listedMultiplayer?: boolean;
  /** listedRoutineId is the routine the list row says this chat belongs to, if any. */
  listedRoutineId?: string;
  onRename: (title: string) => Promise<void>;
  onLeave: () => void;
  /** onChat is told what the stream says about the chat, for the rail's Viewing entry. */
  onChat?: (chat: Chat) => void;
  /** watch is the header's Watch or Unwatch, when the chat is unlisted or watched. */
  watch?: { watched: boolean; busy: boolean; onWatch: (on: boolean) => void };
  assistant?: Assistant;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const viewer = useViewer();
  const location = useLocation();
  const navigate = useNavigate();
  // k= is a share link's token (phase 5). It is only needed for the first open — that writes
  // the viewer a row of their own — and harmless after.
  const [search] = useSearchParams();
  // What this browser last had of the conversation is drawn at once; the stream replaces it.
  const [kept] = useState(() => transcriptOf(qc, chatId));
  const stream = useChatStream(chatId, search.get("k") ?? "", kept);
  useEffect(() => {
    if (stream.gone) dropTranscript(qc, chatId);
    else if (stream.replayed && stream.pullRequestsKnown) {
      keepTranscript(qc, chatId, {
        messages: stream.messages,
        pullRequests: stream.pullRequests,
        chat: stream.chat,
      });
    }
  }, [qc, chatId, stream.gone, stream.replayed, stream.messages, stream.pullRequestsKnown, stream.pullRequests, stream.chat]);
  // A desktop turn's desktop, beside the conversation while its task runs — including the wait
  // for the next message, which is when a person works on it. Hidden is per conversation.
  const desktopTaskId = desktopCandidate(stream.messages, stream.taskId);
  const desktop = useDesktopTask(desktopTaskId);
  const [desktopHidden, setDesktopHidden] = useState(false);
  const desktopShown = desktop.desktop && !desktopHidden && desktopTaskId !== undefined;
  // The task whose pane is mounted: the one shown, and, while it animates out after the
  // desktop goes — hidden, or its session ended — the one that was. The pane says when it has
  // finished closing.
  const [paneTask, setPaneTask] = useState<string | undefined>(undefined);
  if (desktopShown && desktopTaskId !== paneTask) {
    setPaneTask(desktopTaskId);
  }
  const split = useRef<HTMLDivElement>(null);
  const [desktopWidth, setDesktopWidth] = useState<number | undefined>(undefined);
  const desktopStyle =
    desktopWidth === undefined ? undefined : ({ "--desktop-width": `${desktopWidth}px` } as CSSProperties);
  const brand = useBrand();
  const botName = assistantName(assistant?.displayName, brand);
  // A MIRRORED conversation is answered where it lives, so this end of it is read-only:
  // no composer, and the note in its place says where to reply. The server agrees — a send
  // to a chat with no owning login is refused — so this is the affordance, not the rule.
  //
  // The list row is consulted FIRST because it has already arrived: opening a mirrored thread
  // used to flash the composer, because the only source of the origin was a stream frame that
  // lands after the first render. The stream still wins once it speaks, for a deep link that
  // has no list row yet.
  const origin = stream.chat?.origin || listedOrigin || "";
  const channel = stream.chat?.channel || listedChannel || "";
  const mirrored = origin !== "" && origin !== "web";
  const owner = stream.chat?.login || listedLogin || "";
  // Somebody else's chat is writable by the people taking part in it (phase 4): the server
  // marks those shared_with_me. Anybody else reading it — the dev token — gets the note.
  const sharedWithMe = stream.chat ? stream.chat.sharedWithMe : listedSharedWithMe === true;
  // Phase 5: the server says what this viewer may do. A viewer reads; an editor and the owner
  // write. The dev token is "owner" of everything but writes nobody's chat but its own, so the
  // note for somebody else's chat still stands for it.
  const role = roleOf(stream.chat ?? { myRole: listedRole ?? "" });
  // A routine's chat is never shared, and carries the routine's card instead.
  const routineId = stream.chat?.routineId || listedRoutineId || "";
  // Until either says, the bottom of the screen is held rather than guessed: offering the
  // composer and then taking it away is the flash this avoids.
  const roleKnown = stream.chat !== undefined || role !== "" || stream.gone === true;
  const viewOnly = role === "viewer";
  const foreign =
    owner !== "" &&
    (viewer?.login ?? "") !== "" &&
    owner !== viewer?.login &&
    !sharedWithMe &&
    role !== "editor" &&
    role !== "viewer";
  // Until the chat loads, the rail's row says whether it is shared, so the composer opens
  // with the hint it keeps rather than the private chat's.
  const multiplayer = (stream.chat?.multiplayer ?? listedMultiplayer) === true;
  const personalityName = stream.chat?.personalityDisplay ?? "";
  const me = viewer?.login ?? "";
  // The chat's shared queue, as everybody in it sees it: what was put to Podium while it was
  // answering, oldest first, each to be a turn of its own.
  const queued = useMemo<QueuedItem[]>(
    () =>
      stream.queue.map((t) => {
        const mine = me !== "" && t.login === me;
        return {
          id: t.id.toString(),
          text: t.text,
          author: t.author || t.login,
          mine,
          editable: mine && t.seq === 0n && t.id !== 0n,
        };
      }),
    [stream.queue, me],
  );
  useEffect(() => {
    if (!stream.chat) return;
    void qc.invalidateQueries({ queryKey: ["agent", "chats"] });
  }, [qc, stream.chat]);
  useEffect(() => {
    if (stream.chat) onChat?.(stream.chat);
  }, [onChat, stream.chat]);

  // Reading the chat moves the viewer's read mark to the newest message (phase 5), so its
  // unread count clears here and on every other screen that lists it. Only forward, and only
  // once per new message.
  const newestSeq = stream.messages.length > 0 ? stream.messages[stream.messages.length - 1].seq : 0n;
  const markedSeq = useRef(0n);
  useEffect(() => {
    if (newestSeq === 0n || newestSeq <= markedSeq.current || role === "") return;
    markedSeq.current = newestSeq;
    void agent
      .markChatRead({ chatId, seq: newestSeq })
      .then(() => qc.invalidateQueries({ queryKey: ["agent", "chats"] }))
      .catch(() => {
        // A read mark that did not land is retried by the next message.
        markedSeq.current = 0n;
      });
  }, [chatId, newestSeq, role, qc]);

  // What answers this conversation. Picked once and then remembered: the chat row stores the
  // override, so a reload, another tab and coming back tomorrow all open on the model this
  // chat was last asked for.
  //
  // Derived rather than copied into state on arrival, for the same reason the title is: the
  // row lands asynchronously, and an effect that seeded state from it would either race the
  // first render or overwrite a choice made while it was in flight. So what the PERSON picked
  // in this session wins, and the stored choice is what it falls back to.
  const [picked, setPicked] = useState<AgentChoice | undefined>(undefined);
  const choice = picked ?? storedChoice(stream.chat) ?? remembered ?? INHERIT;
  const setChoice = setPicked;
  const { agents } = useAgents();

  // pendingUser is the question that has been sent but not yet on the stream. Showing it
  // immediately is what stops the greeting (or the previous answer) flashing through the
  // gap between the RPC returning and the stream catching up. A question sent from the
  // arrival arrives as navigation state: the chat was created and the message stored
  // before this conversation mounted.
  const arrived = location.state as { pendingText?: string; unsentText?: string } | null;
  const seeded = arrived?.pendingText;
  // A first message the server refused comes back to the box, once: it is taken out of the
  // history entry, so a reload does not bring it back after it was sent or deleted.
  const [unsent] = useState(() => (arrived?.unsentText ? { text: arrived.unsentText, n: 1 } : undefined));
  const here = location.pathname + location.search;
  useEffect(() => {
    if (arrived?.unsentText) void navigate(here, { replace: true, state: null });
  }, [arrived?.unsentText, navigate, here]);
  // `after` is the newest seq in hand when it was sent: the question is on the stream once a
  // question with a higher seq is. A count of questions would not do — a page of older
  // history landing meanwhile adds questions that are not this one.
  const [pendingUser, setPendingUser] = useState<{ text: string; after: bigint } | null>(
    seeded ? { text: seeded, after: 0n } : null,
  );

  const send = useMutation({
    mutationFn: (v: { text: string; choice: AgentChoice; queues?: boolean }) =>
      agent.sendChatMessage({
        chatId,
        text: v.text,
        // Empty fields mean "the assistant's own", which is exactly what the server does
        // with them.
        agent: v.choice.agent,
        model: v.choice.model,
        effort: v.choice.effort,
      }),
    onMutate: (v) => {
      // A message that will wait in the queue is drawn there, not in the transcript: it goes
      // into the record when its turn starts.
      if (v.queues) return;
      setPendingUser({
        text: v.text,
        after: stream.messages[stream.messages.length - 1]?.seq ?? 0n,
      });
    },
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ["agent", "chats"] });
      // A message nobody put to Podium is not waiting for an answer, and one the server
      // queued behind somebody else's turn is drawn in the queue instead.
      if (!res.addressed || res.queuedPosition > 0) setPendingUser(null);
    },
    onError: (err) => {
      setPendingUser(null);
      if (err instanceof ConnectError && err.code === Code.FailedPrecondition) {
        if (err.rawMessage === "That assistant was deleted.") {
          toast("That assistant was deleted.");
          return;
        }
      }
      toast(errorMessage(err));
    },
  });

  const stop = useMutation({
    mutationFn: () => agent.cancelChatTurn({ chatId }),
    onSuccess: (res) => {
      if (!res.stopped) toast("Nothing was running.");
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const takeBack = useMutation({
    mutationFn: (id: string) => agent.cancelQueuedTurn({ chatId, id: BigInt(id) }),
    onError: (err) => toast(errorMessage(err)),
  });

  const last = stream.messages[stream.messages.length - 1];
  const pendingArrived =
    pendingUser !== null && stream.messages.some((m) => m.role === "user" && m.seq > pendingUser.after);
  const pendingVisible = pendingUser !== null && !pendingArrived;
  // The pending question is let go once the stream carries it and a turn has taken it up:
  // running, waiting on a reply, or already answered. Held past that, it kept the chat busy
  // (holdBusy, below) whenever the last row was not an answer, so anybody speaking after the
  // answer brought the waiting row back with nothing running.
  if (
    pendingUser !== null &&
    pendingArrived &&
    (stream.running || stream.awaiting || last?.role === "assistant")
  ) {
    setPendingUser(null);
  }
  // Hold the waiting state until the stream says the turn started (or already finished).
  // send.isPending alone drops when the RPC returns, one frame before the status frame.
  const holdBusy =
    pendingUser !== null &&
    !stream.running &&
    !stream.awaiting &&
    last?.role !== "assistant";
  const busy = (stream.running && !stream.awaiting) || send.isPending || holdBusy;
  // Whether a message for Podium sent now waits in the queue: something is being answered,
  // or somebody is already waiting. Never an answer to a task's question.
  const queueing = !stream.awaiting && (busy || queued.length > 0);
  // submit is the composer's send. The server decides where a message goes — it queues what
  // is put to Podium while it is answering, and records talk between people at once — and
  // this only decides whether to draw the message in the transcript while the send is out.
  const submit = (text: string, choice: AgentChoice) => {
    const toPodium = !multiplayer || mentionsPodium(text, personalityName, brand);
    send.mutate({ text, choice, queues: queueing && toPodium });
  };
  // Still loading until the stream says the replay is done: the chat's own frames arrive
  // before its messages, so going by the stream's phase showed the new-chat welcome for a
  // moment on every chat that has history.
  // The transcript is drawn once its replay is in, whole. Drawn row by row as the replay
  // streamed, it grew under the reader at the bottom and pushed what was there up the screen
  // — the chat moved after it had landed. The replay stays done across a reconnect, so a
  // dropped stream does not take the transcript away.
  const shown = stream.replayed ? stream.messages : NO_MESSAGES;
  const connecting = !stream.replayed && !stream.gone && !pendingVisible && !listedEmpty;
  const showWelcome = !connecting && shown.length === 0 && !pendingVisible;
  const thread = useMemo(
    () =>
      toThread({
        messages: fromFirstTurn(shown, stream.hasOlder),
        busy,
        taskRunning: stream.chat?.taskRunning ?? false,
        pendingUser: pendingVisible ? pendingUser.text : undefined,
      }),
    [shown, stream.hasOlder, busy, stream.chat?.taskRunning, pendingVisible, pendingUser],
  );

  if (stream.gone) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center p-6">
        <Empty
          className="max-w-lg"
          icon={Sparkles}
          title="This chat is gone"
          hint="It was deleted, or it was never yours. Pick another, or start a new one."
          action={
            <Button size="sm" onClick={onLeave}>
              Back to Home
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div ref={split} className="flex min-h-0 min-w-0 flex-1 flex-col lg:flex-row" style={desktopStyle}>
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", paneTask !== undefined && "lg:min-w-[480px]")}>
        <ConversationTitle
          title={title || stream.chat?.title || ""}
          channel={channel}
          onRename={onRename}
          canRename={role === "" || canWrite(role)}
          actions={
            <>
              {desktop.desktop && desktopHidden ? (
                <Button size="xs" variant="outline" onClick={() => setDesktopHidden(false)} aria-label="Show the desktop">
                  <Monitor aria-hidden />
                  Desktop
                </Button>
              ) : null}
              {!stream.gone ? <ChatReminders chatId={chatId} /> : null}
              {watch && !stream.gone ? (
                <WatchButton watched={watch.watched} busy={watch.busy} onWatch={watch.onWatch} />
              ) : null}
              {role !== "" && !routineId ? (
                <ShareButton
                  chatId={chatId}
                  title={title || stream.chat?.title || ""}
                  multiplayer={stream.chat?.multiplayer ?? false}
                />
              ) : null}
            </>
          }
        />
        {/* One header row: who is in it and where it lives, then what it produced. */}
        <ChatPullRequests
          chatId={chatId}
          pullRequests={stream.pullRequests}
          loading={!stream.pullRequestsKnown || stream.chat === undefined}
          expect={{ surface: mirrored, people: mirrored || listedMultiplayer === true }}
          leading={
            (stream.chat?.surfaces.length ?? 0) > 0 ? <ChatSurfaces surfaces={stream.chat?.surfaces ?? []} /> : undefined
          }
          trailing={
            (stream.chat?.people.length ?? 0) > 0 ? <ChatPeople people={stream.chat?.people ?? []} /> : undefined
          }
        />
        {routineId ? <RoutineCard chatId={chatId} /> : null}
        {/* A Linear issue's conversation is headed by the issue as Linear has it now. */}
        {origin === "linear" ? (
          <LinearIssuePanel chatId={chatId} pullRequests={stream.pullRequests} refreshKey={stream.messages.length} />
        ) : null}
        {/* While the transcript's code loads, the pane says it is loading. Empty, under the chat's
            title and above the composer, it read as a new chat. */}
        <Suspense fallback={<ThreadLoading />}>
          <ChatThread
            messages={thread}
            busy={busy}
            botName={botName}
            progress={stream.progress}
            taskId={stream.taskId}
            onSend={(text) => submit(text, choice)}
            history={{
              more: stream.hasOlder,
              loading: stream.loadingOlder,
              error: stream.olderError,
              load: stream.loadOlder,
            }}
            loading={connecting}
            skeleton={<TranscriptSkeleton />}
            top={
              <>
                {stream.error ? (
                  <Alert variant="warn" title="The chat stream dropped and is reconnecting">
                    {stream.error}. Nothing was lost. The reconnect replays from the last message
                    this browser saw.
                  </Alert>
                ) : null}
              </>
            }
            welcome={
              showWelcome && routineId ? (
                <RoutineWelcome system={owner === "" && stream.chat !== undefined} routineId={routineId} />
              ) : showWelcome ? (
                <ArrivalWell
                  botName={botName}
                  onSuggest={(text) => submit(text, choice)}
                  suggesting={busy}
                />
              ) : null
            }
          />
        </Suspense>

        {!roleKnown ? (
          <ComposerPlaceholder />
        ) : routineId && !owner && stream.chat !== undefined ? (
          <div
            data-testid="chat-system-routine"
            className="flex items-center gap-2 border-t border-border bg-panel px-5 py-3 text-xs leading-relaxed text-muted"
          >
            <ShieldCheck className="size-4 shrink-0" aria-hidden />
            System routine: nobody writes here. Admins steer it by editing the instruction or its standing notes on the
            card above.
          </div>
        ) : viewOnly ? (
          <div
            data-testid="chat-view-only"
            className="flex items-center gap-2 border-t border-border bg-panel px-5 py-3 text-xs leading-relaxed text-muted"
          >
            <Users className="size-4 shrink-0" aria-hidden />
            You have view access. Ask {owner || "the owner"} to make you an editor to post here.
          </div>
        ) : foreign ? (
          <div
            data-testid="chat-foreign-note"
            className="border-t border-border bg-panel px-5 py-3 text-xs leading-relaxed text-muted"
          >
            This chat belongs to {owner}.
          </div>
        ) : (
          <>
            <ChatComposer
              // Never held: what is typed while a send is in flight is queued like anything else
              // sent while Podium is busy, and a box that disabled itself as each send went out
              // would take the caret away mid-sentence.
              disabled={false}
              // Arriving from Home mid-thought: the caret was in Home's box and stays in this one.
              focusOnMount={seeded !== undefined}
              running={stream.running && !stream.awaiting}
              onStop={() => stop.mutate()}
              queued={queued}
              queueing={queueing}
              onInterrupt={() => stop.mutate()}
              onRemoveQueued={(id) => takeBack.mutate(id)}
              multiplayer={multiplayer}
              mirrored={mirrored ? origin : ""}
              personality={personalityName}
              agents={agents}
              assistant={assistant}
              choice={choice}
              onChoiceChange={setChoice}
              onSend={submit}
              botName={botName}
              draft={unsent}
            />
            {origin === "linear" ? (
              // The assistant reaches Linear only through the person's own MCP server. Under the
              // composer, with its note, so the transcript runs right down to the box.
              <LinearMcpHint className="mx-auto -mt-1.5 w-full max-w-3xl px-6 pb-3" />
            ) : null}
          </>
        )}
      </div>
      {paneTask !== undefined ? (
        <DesktopPane
          key={paneTask}
          taskId={paneTask}
          shown={desktopShown && desktopTaskId === paneTask}
          onClosed={() => setPaneTask(undefined)}
          width={desktopWidth}
          onWidth={setDesktopWidth}
          onReset={() => setDesktopWidth(undefined)}
          container={split}
          onHide={() => setDesktopHidden(true)}
        />
      ) : null}
    </div>
  );
}

// What a new chat offers to ask: one each for a task that went wrong, the routines the
// assistant can set up, and the playbooks it can run.
const SUGGESTIONS = [
  "Why did my last task fail?",
  "Set up a routine to triage new Linear issues",
  "Which playbooks can you run?",
];

/** RoutineWelcome is a routine's chat before any run has answered: where its answers will
 * land, and what writing here does. */
function RoutineWelcome({ system, routineId }: { system: boolean; routineId: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center-safe gap-1.5 px-6 py-6 text-center">
      <p className="text-lg font-medium tracking-tight text-fg">Nothing from this routine yet</p>
      <p className="mx-auto max-w-md text-sm leading-relaxed text-muted">
        {system
          ? "Every run shows up here. One that finds nothing is kept quietly and does not mark the chat unread. To change what it keeps an eye on, edit it from the card above."
          : "Every run shows up here. One that finds nothing is kept quietly and does not mark the chat unread. Write here to ask about its runs or to change what it keeps an eye on."}
      </p>
      <QuietRuns routineId={routineId} />
    </div>
  );
}

function ArrivalWell({
  botName,
  onSuggest,
  suggesting,
}: {
  botName: string;
  onSuggest: (text: string) => void;
  suggesting: boolean;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
      <div className="space-y-1.5">
        <p className="text-xl font-medium tracking-tight text-fg">Ask {botName} something</p>
        <p className="mx-auto max-w-md text-sm leading-relaxed text-muted">
          {botName} answers here. When something needs a machine it starts a task on your nodes and
          reports back. You will see each one it runs.
        </p>
      </div>
      <div className="flex max-w-lg flex-wrap justify-center gap-2">
        {SUGGESTIONS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            disabled={suggesting}
            onClick={() => onSuggest(prompt)}
            className="rounded-full border border-border bg-panel px-3 py-1.5 text-xs text-fg shadow-xs outline-none transition-colors hover:border-line-strong hover:bg-raised focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}

/** NO_MESSAGES is the transcript before its replay is in: one array, so the thread is not
 *  rebuilt on every frame of the replay. */
const NO_MESSAGES: ChatMessage[] = [];

/** HOLD_MS is how long a loading conversation stays blank before its skeleton shows. Most are in
 *  sooner, and a skeleton that comes and goes in a blink is a flash. */
const HOLD_MS = 300;

/** ThreadLoading is TranscriptSkeleton where ChatThread would draw it, for its Suspense fallback. */
function ThreadLoading() {
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      {/* At the top, where the transcript will land: see ChatThread. */}
      <div className="mx-auto flex h-full w-full max-w-3xl flex-col gap-6 px-4 pt-8 sm:px-5">
        <TranscriptSkeleton />
      </div>
    </div>
  );
}

/**
 * TranscriptSkeleton is the conversation before its history lands: a few exchanges in the
 * shape a real one has, each settling in after the one above it, and a highlight passing down
 * through them so it reads as one thing loading rather than a grid of blinking bars. Under
 * prefers-reduced-motion both are reduced to a still frame by the global rule in index.css.
 */
function TranscriptSkeleton() {
  // Widths vary so it does not look like a template; the user bubbles sit right like real ones.
  const turns = [
    { ask: "w-56", lines: ["w-full", "w-11/12", "w-2/3"] },
    { ask: "w-40", lines: ["w-full", "w-4/5"] },
    { ask: "w-64", lines: ["w-full", "w-full", "w-3/5"] },
  ];
  let row = 0;
  // Each bar's shimmer starts a beat after the one above it: a wave, top to bottom.
  const wave = () => ({ animationDelay: `${row++ * 90}ms` });
  return (
    <div aria-busy="true" aria-label="Loading the conversation" className="space-y-7">
      {turns.map((t, i) => (
        <div
          key={i}
          // Fading in only: it sits where the messages will land, and nothing here moves.
          className="animate-in fade-in-0 space-y-5 fill-mode-both duration-500"
          style={{ animationDelay: `${HOLD_MS + i * 120}ms` }}
        >
          <div className="flex justify-end">
            <Skeleton className={cn("h-10 rounded-2xl rounded-br-md", t.ask)} style={wave()} />
          </div>
          <div className="flex gap-3">
            <Skeleton className="size-7 shrink-0 rounded-lg" style={wave()} />
            <div className="min-w-0 flex-1 space-y-2.5 pt-1">
              <Skeleton className="h-3 w-20" style={wave()} />
              {t.lines.map((w, j) => (
                <Skeleton key={j} className={cn("h-3.5", w)} style={wave()} />
              ))}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * ComposerPlaceholder holds the bottom of the screen while nothing yet says whether this viewer
 * may write here. It is inert and quiet, so whichever replaces it (the composer or the
 * view-only note) does not look like a control being taken away.
 */
function ComposerPlaceholder() {
  // The composer's own height: its box (the message row and the toolbar under it) and the
  // note line beneath it, in the note's type. Shorter, the transcript above stood taller
  // while the chat connected and dropped by the difference when the composer came in.
  return (
    <div aria-hidden>
      <div className="mx-auto w-full max-w-3xl px-4 pb-3 sm:px-5">
        {/* The composer's name: the box Home sends from lands here when the chat has not yet
            said whether this viewer may write (see ChatComposer). */}
        <Skeleton className="h-[98px] rounded-3xl opacity-60" style={{ viewTransitionName: "chat-composer" }} />
        <p className="mt-1.5 px-2 text-2xs">&nbsp;</p>
      </div>
    </div>
  );
}

/**
 * storedChoice is what a chat row says it is answered on, or undefined when it says nothing.
 *
 * All three fields empty is "the assistant's own", which is what INHERIT already means — so
 * it reads as *nothing stored* rather than as a choice, and the picker falls through to its
 * own default. That keeps one meaning for one state instead of two paths to the same place.
 */
function storedChoice(chat?: Chat): AgentChoice | undefined {
  if (!chat) return undefined;
  // Normalised rather than trusted: the fields are strings on the wire, and a caller holding
  // a partial row must not turn into a choice of three undefineds sent as a model.
  const agent = chat.agent ?? "";
  const model = chat.model ?? "";
  const effort = chat.effort ?? "";
  if (agent === "" && model === "" && effort === "") return undefined;
  return { agent, model, effort };
}
