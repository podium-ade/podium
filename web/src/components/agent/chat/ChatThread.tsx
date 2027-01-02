import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ArrowDown,
  Bot,
  Brain,
  Check,
  ChevronRight,
  Copy,
  LoaderCircle,
  Lock,
  Terminal,
  X,
} from "lucide-react";
import { Link } from "react-router";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  AssistantRuntimeProvider,
  MessagePartPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  groupPartByType,
  useAuiState,
  useExternalStoreRuntime,
  type ThreadMessageLike,
  type ToolCallMessagePartProps,
} from "@assistant-ui/react";
import { toolSummary } from "../../../lib/activity";
import { PENDING_USER, TASK_TOOL, type MessageCustom, type TaskArgs } from "../../../lib/chatThread";
import { useBrand } from "../../../lib/brand";
import { absolute, relative } from "../../../lib/format";
import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../../ui/collapsible";
import { Tooltip } from "../../ui/tooltip";
import { ToolCallRow } from "../../activity/ToolCallRow";
import { ChatAttachments } from "../ChatAttachments";
import { MarkdownText } from "./MarkdownText";
import { surfaceName } from "../../../lib/surfaces";
import { Avatar, OriginMark } from "./Origin";
import { DeliveryNotice } from "./Delivery";

interface ChatContextValue {
  botName: string;
  /** busy is true while a turn is in flight and not waiting on a human. */
  busy: boolean;
  /** progress is the conductor's ephemeral line before the turn says anything. */
  progress?: string;
  /** taskId is the task the running turn is using, when the stream said so. */
  taskId?: string;
  /** lastReply is the id of the newest assistant message: its copy button always shows. */
  lastReply?: string;
  /** live is true once the conversation it opened on is drawn: what comes after that is new. */
  live?: boolean;
}

const ChatContext = createContext<ChatContextValue>({ botName: "Podium", busy: false });

/**
 * ChatThread draws a converted transcript (lib/chatThread) with assistant-ui. Podium owns
 * the conversation — the stream, the send, the composer — so the runtime here is an
 * external store over messages that are already in hand, and the library does the part it
 * is good at: grouping parts, nesting a subagent's conversation, and keeping the view on
 * the latest turn.
 */
export function ChatThread({
  messages,
  onSend,
  top,
  welcome,
  loading = false,
  skeleton,
  history,
  ...ctx
}: ChatContextValue & {
  messages: ThreadMessageLike[];
  onSend: (text: string) => void;
  /** top is drawn above the transcript: the connecting skeleton, a dropped-stream alert. */
  top?: ReactNode;
  /** welcome is drawn in place of an empty transcript. */
  welcome?: ReactNode;
  /** loading is true while the transcript is on its way; skeleton is drawn for it meanwhile. */
  loading?: boolean;
  skeleton?: ReactNode;
  /** history is the conversation before the first message in hand, loaded as the reader
   *  scrolls up. Without it the transcript is all there is. */
  history?: History;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const sending = messages.some((m) => m.id === PENDING_USER);
  const { away, jump } = useScrollAnchor(viewport, content, sending);
  useLoadOnTop(viewport, history, messages.length);
  // A chat opens on its last message, in place: the view is at the bottom before it is
  // first painted, rather than painted at the top and then scrolled down.
  const hasMessages = messages.length > 0;
  // One that was in hand when the chat opened has nothing to settle in from.
  const [inHand] = useState(hasMessages);
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (!hasMessages) return;
    const t = window.setTimeout(() => setLive(true), 0);
    return () => window.clearTimeout(t);
  }, [hasMessages]);
  const lastReply = messages.reduce<string | undefined>((id, m) => (m.role === "assistant" ? m.id : id), undefined);
  // A conversation reads from the top: a short one starts under the title and grows down
  // towards the composer, and scrolls once it is taller than the view. The skeleton drawn
  // while one connects sits at the top too, where the messages will land, so nothing jumps.
  useLayoutEffect(() => {
    const vp = viewport.current;
    if (hasMessages && vp) vp.scrollTop = vp.scrollHeight;
  }, [hasMessages]);

  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages,
    isRunning: ctx.busy,
    convertMessage: (m) => m,
    onNew: async (m) => {
      const text = m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      if (text.trim() !== "") onSend(text);
    },
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatContext.Provider value={{ ...ctx, lastReply, live }}>
        <ThreadPrimitive.Root className="relative min-h-0 flex-1">
          <ThreadPrimitive.Viewport
            ref={viewport}
            scrollToBottomOnRunStart={false}
            data-testid="chat-scroller"
            // useScrollAnchor holds the view in place itself; the browser's own anchoring
            // would correct the same change a second time.
            className="absolute inset-0 flex flex-col overflow-y-auto [overflow-anchor:none]"
          >
            <div
              ref={content}
              className={cn(
                // pb: once the transcript scrolls, the last message (and its copy button) stops short
                // of the composer instead of sitting on it. A short one is top-aligned and never
                // reaches it, so there the padding is only empty space below.
                "mx-auto flex w-full max-w-3xl flex-1 flex-col gap-6 px-4 pt-8 pb-5 sm:px-5",
                // The transcript arrives whole, where the skeleton was, and settles in once. From
                // part-way visible, not from nothing: the skeleton is gone the moment it lands, and
                // a fade from nothing showed an empty frame in between.
                hasMessages && !inHand && "animate-in fade-in-40 duration-200",
              )}
            >
              {top}
              {history && hasMessages ? <HistoryEdge history={history} /> : null}
              {/* The skeleton is drawn in the thread's own empty slot, and so goes in the same
                  render the messages come in: held outside it, it went a render before the
                  thread drew them, and a blank frame showed in between. */}
              <ThreadPrimitive.Empty>
                {loading || hasMessages ? (
                  // Clipped to the view, it scrolls nowhere: on a phone it is taller than the
                  // transcript it stands in for.
                  <div className="relative min-h-0 flex-1 overflow-hidden">
                    <div className="absolute inset-x-0 top-0">{skeleton}</div>
                  </div>
                ) : (
                  welcome
                )}
              </ThreadPrimitive.Empty>
              <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage, SystemMessage }} />
            </div>
            {/* h-0: the footer takes no room in the transcript and the button hangs above it.
                With height, the transcript grew by a button's height whenever the button showed
                and shrank again when it hid at the bottom, which jumped the conversation.
                Whether it shows is useScrollAnchor's answer, not assistant-ui's: the library
                calls a view at the bottom only within a pixel of it, which a fractional zoom
                misses at the very bottom, and it looks again only on a scroll or a change it
                can see — so once wrong, a turn that went quiet kept the button up for good. */}
            <ThreadPrimitive.ViewportFooter className="pointer-events-none sticky bottom-3 flex h-0 items-end justify-center">
              {away ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={jump}
                  className="pointer-events-auto animate-in fade-in-0 slide-in-from-bottom-2 rounded-full shadow-md"
                >
                  <ArrowDown />
                  Jump to latest
                </Button>
              ) : null}
            </ThreadPrimitive.ViewportFooter>
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </ChatContext.Provider>
    </AssistantRuntimeProvider>
  );
}

/** History is the part of a conversation not yet loaded, before its first message in hand. */
export interface History {
  /** more is true while there is history before the first message. */
  more: boolean;
  loading: boolean;
  error?: string;
  load: () => void;
}

/** LOAD_AHEAD_PX is how far from the top a page of history starts loading, so that a reader
 *  scrolling up at reading speed meets messages rather than a spinner. */
const LOAD_AHEAD_PX = 1200;

/**
 * useLoadOnTop asks for the page before the first message once the view is within
 * LOAD_AHEAD_PX of the top — on scroll, and again whenever a page lands, so a short page
 * that leaves the view still near the top loads the next one without the reader moving.
 */
function useLoadOnTop(viewport: RefObject<HTMLDivElement | null>, history: History | undefined, count: number) {
  const more = history?.more ?? false;
  const loading = history?.loading ?? false;
  const failed = history?.error !== undefined;
  const load = useRef(history?.load);
  useEffect(() => {
    load.current = history?.load;
  });
  useEffect(() => {
    const vp = viewport.current;
    if (!vp || !more || loading || failed || count === 0) return;
    const check = () => {
      if (vp.scrollTop < LOAD_AHEAD_PX) load.current?.();
    };
    check();
    vp.addEventListener("scroll", check, { passive: true });
    return () => vp.removeEventListener("scroll", check);
  }, [viewport, more, loading, failed, count]);
}

/**
 * useScrollAnchor keeps what the reader is looking at where it is when the transcript
 * changes above it — a page of history landing, a message re-drawn as its earlier rows
 * arrive. It remembers the first message in view and where it sits in the content; when
 * the content changes (before the browser paints) it scrolls by however far that message
 * moved. Should that message have been replaced, the distance from the bottom is kept
 * instead, which is right for anything added above. At the bottom it does nothing:
 * following the newest message is the viewport's own job.
 *
 * The reader's own question is the one thing that moves them: wherever they were reading,
 * they glide to the bottom to see it, re-aimed as the answer grows under them, until they
 * get there or take the scroll back themselves. Anybody else's message, or a turn starting,
 * leaves them where they are — the viewport's own scroll on a turn starting yanked a reader
 * out of the history in one frame whenever somebody else spoke, so it is turned off.
 *
 * away is whether the reader is somewhere other than the bottom, for Jump to latest; jump
 * glides them there. It is decided where pinned is, on every scroll and every change of the
 * content's or the view's size, so it cannot go stale while nothing scrolls.
 */
function useScrollAnchor(
  viewport: RefObject<HTMLDivElement | null>,
  content: RefObject<HTMLDivElement | null>,
  sending: boolean,
) {
  // chase is true while gliding to the reader's own question.
  const chase = useRef(false);
  const [away, setAway] = useState(false);

  useLayoutEffect(() => {
    const vp = viewport.current;
    const body = content.current;
    if (!vp || !body) return;
    // The anchor's offset is measured from the top of the content, not the view, so that
    // the reader's own scrolling — which moves both alike — is never taken for a change.
    let anchor: { el: Element | null; offset: number; height: number } | null = null;
    const offsetOf = (el: Element) => el.getBoundingClientRect().top - body.getBoundingClientRect().top;
    // Within a few pixels is the bottom: at a fractional zoom the furthest the view scrolls
    // can stop short of scrollHeight - clientHeight by a pixel or more of rounding.
    const atBottom = () => vp.scrollHeight - vp.scrollTop - vp.clientHeight < BOTTOM_SLACK_PX;

    // pinned is true while the reader is at the bottom, and height is the content's height
    // when that was last seen. A change of content (another chat drawn in, a page landing,
    // an answer growing) keeps a pinned reader at the bottom before it is painted. It is the
    // content's layout height, not the viewport's scroll height: a transform — the Jump to
    // latest button sliding in as the reader leaves the bottom — stretches the scroll height
    // for as long as it plays, and read as a change of content it snapped them back.
    let pinned = true;
    let height = body.offsetHeight;
    const pin = () => {
      vp.scrollTop = vp.scrollHeight;
    };

    const pick = () => {
      height = body.offsetHeight;
      const bottom = atBottom();
      pinned = !chase.current && bottom;
      // Mid-glide the reader is on their way down, and the button that sent them is gone.
      setAway(!chase.current && !bottom);
      if (chase.current || pinned) {
        anchor = null;
        return;
      }
      const viewTop = vp.getBoundingClientRect().top;
      const items = body.querySelectorAll("[data-chat-row]");
      // The rows are in order down the page: the first one whose bottom is below the top
      // of the view is the one being read.
      let lo = 0;
      let hi = items.length - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (items[mid].getBoundingClientRect().bottom > viewTop) {
          found = mid;
          hi = mid - 1;
        } else lo = mid + 1;
      }
      const el = found >= 0 ? items[found] : null;
      anchor = { el, offset: el ? offsetOf(el) : 0, height: vp.scrollHeight };
    };

    const hold = () => {
      if (!anchor) return;
      const shift =
        anchor.el && anchor.el.isConnected
          ? offsetOf(anchor.el) - anchor.offset
          : // The row was replaced: whatever changed was above it, so keep the distance
            // from the bottom.
            vp.scrollHeight - anchor.height;
      if (Math.abs(shift) >= 1) vp.scrollTop += shift;
    };

    // A browser dispatches the scroll event a change of content causes before it tells the
    // ResizeObserver, so a scroll can be the first to see the new layout: whichever comes
    // first holds the view, and only then is the anchor taken again — taken first, it would
    // already be where the change put it.
    const onScroll = () => {
      if (chase.current && atBottom()) chase.current = false;
      // A scroll that came with a change of content is the browser clamping or shifting the
      // view for it, not the reader leaving the bottom: a pinned reader stays pinned. Taken
      // as the reader's, a long chat swapped for a short one let a frame paint off the bottom.
      // The reader's own hand on it (input within the last half second) is never overruled:
      // an answer growing under someone starting to scroll up must not pull them back down.
      const theirs = performance.now() - lastInput < 500;
      if (pinned && !chase.current && !theirs && body.offsetHeight !== height) pin();
      else hold();
      pick();
    };
    const onResize = () => {
      // Mid-glide the bottom moved: aim at where it is now.
      if (chase.current) vp.scrollTo({ top: vp.scrollHeight, behavior: "smooth" });
      else if (pinned) pin();
      else hold();
      pick();
    };
    // The reader taking the scroll back ends the glide, and marks the scroll as theirs.
    let lastInput = -Infinity;
    const takeBack = () => {
      chase.current = false;
      lastInput = performance.now();
    };

    const resize = new ResizeObserver(onResize);
    resize.observe(body);
    // The view's own height too — the composer growing, the window resized — which moves the
    // bottom without changing the content.
    resize.observe(vp);
    // The same, the moment the transcript's DOM changes: in the task that changed it, before
    // anything can paint or read it. A ResizeObserver alone answers later in the frame, and a
    // chat drawn in between the two could be seen, for that moment, where it first fell.
    const mutation = new MutationObserver(onResize);
    mutation.observe(body, { childList: true, subtree: true, characterData: true });
    vp.addEventListener("scroll", onScroll, { passive: true });
    const inputs = ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"] as const;
    for (const e of inputs) vp.addEventListener(e, takeBack, { passive: true });
    pick();
    return () => {
      resize.disconnect();
      mutation.disconnect();
      vp.removeEventListener("scroll", onScroll);
      for (const e of inputs) vp.removeEventListener(e, takeBack);
    };
  }, [viewport, content]);

  useLayoutEffect(() => {
    const vp = viewport.current;
    if (!sending || !vp) return;
    chase.current = true;
    vp.scrollTo({ top: vp.scrollHeight, behavior: "smooth" });
  }, [viewport, sending]);

  const jump = () => {
    const vp = viewport.current;
    if (!vp) return;
    chase.current = true;
    setAway(false);
    vp.scrollTo({ top: vp.scrollHeight, behavior: "smooth" });
  };

  return { away, jump };
}

/** BOTTOM_SLACK_PX is how near the bottom still counts as at it. */
const BOTTOM_SLACK_PX = 4;

/**
 * HistoryEdge is the top of the loaded transcript. While there is more it holds a row's
 * height — the spinner shows in it while a page loads, so nothing shifts when it does —
 * and at the start of the conversation it says so, quietly.
 */
function HistoryEdge({ history }: { history: History }) {
  if (!history.more) {
    return (
      <p data-testid="chat-history-start" className="text-center text-2xs text-faint">
        Start of the conversation
      </p>
    );
  }
  return (
    <div data-testid="chat-history" className="flex h-6 items-center justify-center text-xs text-muted">
      {history.error ? (
        <span className="flex items-center gap-2">
          Earlier messages did not load
          <Button type="button" variant="ghost" size="xs" onClick={history.load}>
            Retry
          </Button>
        </span>
      ) : history.loading ? (
        <span role="status" className="flex animate-in items-center gap-2 fade-in-0 duration-200">
          <LoaderCircle aria-hidden className="size-3.5 animate-spin" />
          Loading earlier messages
        </span>
      ) : null}
    </div>
  );
}

/**
 * useEnters is whether a message fades in: only one that arrives as the newest, in a
 * conversation already on screen. The last of those it opened on was there before. Decided
 * once, when it mounts, so a message that stops being the newest does not lose its fade
 * halfway — and an older one, loaded above the reader or re-drawn, simply is there.
 */
function useEnters() {
  const isLast = useAuiState((s) => s.message.isLast);
  const { live } = useContext(ChatContext);
  const [enters] = useState(isLast && live === true);
  return enters;
}

/** ts turns a message's Date back into the Timestamp lib/format reads. */
const ts = (d?: Date) => (d ? timestampFromDate(d) : undefined);

const useCustom = () => useAuiState((s) => s.message.metadata.custom as MessageCustom);

/**
 * SystemMessage is Podium saying something about the chat rather than in it — that it is
 * multiplayer now, and answers only when mentioned. A quiet divider across the thread.
 */
function SystemMessage() {
  return (
    <MessagePrimitive.Root
      data-testid="chat-notice"
      data-chat-row=""
      className="flex items-center gap-3 py-1 text-2xs text-faint"
    >
      <span aria-hidden className="h-px flex-1 bg-border" />
      <span className="max-w-[80%] text-center">
        <MessagePrimitive.Parts components={{ Text: ({ text }) => <>{text}</> }} />
      </span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </MessagePrimitive.Root>
  );
}

/**
 * UserMessage is a question: short, scanned for, so a bubble on the right. The asker is
 * shown only when the message carries one — a mirrored thread, with more than one person in
 * it — and then with where they said it (a Slack or GitHub mark, linking to the message) and
 * whether they are in Podium at all. In a web chat with one person the only person asking
 * is the person reading.
 *
 * What nobody put to Podium is the conversation around it, and is drawn quieter: dimmed,
 * with a tooltip saying it did not reach Podium. A message deleted where it was said keeps
 * its place and says so.
 */
function UserMessage() {
  const custom = useCustom();
  const createdAt = useAuiState((s) => s.message.createdAt);
  const brand = useBrand();
  const where = surfaceName(custom?.via, brand);
  const unaddressed = custom?.addressed === false;
  const enters = useEnters();
  const external = Boolean(custom?.author) && !custom?.authorLogin && custom?.via !== "web";
  const bubble = (
    <div
      data-testid="chat-message"
      data-role="user"
      data-author={custom?.author}
      data-addressed={unaddressed ? "false" : "true"}
      title={unaddressed ? undefined : absolute(ts(createdAt))}
      className={cn(
        "min-w-0 max-w-[min(36rem,85%)] rounded-2xl rounded-br-md bg-run-bg px-4 py-2.5",
        unaddressed && "opacity-60",
        custom?.deleted && "border border-dashed border-border bg-transparent",
      )}
    >
      {custom?.deleted ? (
        <span data-testid="chat-deleted" className="text-sm italic text-muted">
          Message deleted on {where}
        </span>
      ) : (
        <>
          <MessagePrimitive.Parts components={{ Text: () => <MarkdownText /> }} />
          <ChatAttachments attachments={custom?.attachments ?? []} />
        </>
      )}
    </div>
  );
  return (
    <MessagePrimitive.Root
      data-chat-row=""
      className={cn("flex flex-col items-end gap-1", enters && "animate-in fade-in-0 duration-300")}
    >
      {custom?.author ? (
        <div className="flex items-center gap-1.5 pr-1">
          <OriginMark via={custom.via} url={custom.externalUrl} />
          <Avatar name={custom.author} src={custom.authorAvatar} login={custom.authorLogin} className="size-5" />
          <span data-testid="chat-author" className="text-xs font-medium text-muted">
            {custom.author}
          </span>
          {custom.authorHandle && custom.authorHandle !== custom.author ? (
            <span className="text-2xs text-faint">@{custom.authorHandle}</span>
          ) : null}
          {external ? (
            <span
              data-testid="chat-external"
              title={`Not in ${brand} · ${where}`}
              className="rounded-sm border border-border px-1 text-2xs leading-4 text-faint"
            >
              External
            </span>
          ) : null}
          {custom.edited && !custom.deleted ? (
            <span data-testid="chat-edited" className="text-2xs text-faint">
              (edited)
            </span>
          ) : null}
        </div>
      ) : null}
      {unaddressed ? (
        <Tooltip label={`Not sent to ${brand} — said in ${where} without mentioning it`} side="left">
          {bubble}
        </Tooltip>
      ) : (
        bubble
      )}
      <DeliveryNotice items={custom?.undelivered} />
    </MessagePrimitive.Root>
  );
}

/**
 * The assistant's thoughts and tool calls fold into one trail; a delegated task stands on
 * its own, because it is a unit of work somebody will want to open; answers are read.
 */
const groupBy = groupPartByType({
  reasoning: ["group-trail"],
  "tool-call": ["group-trail"],
  [`tool-call:${TASK_TOOL}`]: [],
});

/** Inside a task's block nothing folds again: the block is already the disclosure. */
const flat = groupPartByType({});

/**
 * AssistantMessage is everything said back between two questions — a document under a
 * name, the full measure of the column, where markdown has room to read as markdown.
 */
function AssistantMessage() {
  const { botName, lastReply } = useContext(ChatContext);
  const custom = useCustom();
  const id = useAuiState((s) => s.message.id);
  const createdAt = useAuiState((s) => s.message.createdAt);
  const enters = useEnters();
  const text = useAuiState((s) =>
    s.message.parts
      .map((p) => (p.type === "text" ? p.text : ""))
      .filter(Boolean)
      .join("\n\n"),
  );

  return (
    <MessagePrimitive.Root
      data-chat-row=""
      className={cn("group/turn flex gap-3", enters && "animate-in fade-in-0 duration-300")}
    >
      <span
        aria-hidden
        className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full border border-border bg-panel text-accent"
      >
        <Bot className="size-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-medium text-fg">{botName}</span>
          {custom?.ranAs ? (
            <span data-testid="chat-ran-as" className="truncate text-2xs text-muted">
              ran as {custom.ranAs}
            </span>
          ) : null}
          <span className="text-2xs text-faint" title={absolute(ts(createdAt))}>
            {relative(ts(createdAt))}
          </span>
        </div>
        {custom?.hiddenSteps ? <ForeignSteps steps={custom.hiddenSteps} ranAs={custom.ranAs} /> : null}
        <div data-testid="chat-message" data-role="assistant" className="min-w-0 space-y-3">
          <Parts />
        </div>
        <ChatAttachments attachments={custom?.attachments ?? []} />
        <DeliveryNotice items={custom?.undelivered} />
        <CopyMessage text={text} always={id === lastReply} />
      </div>
    </MessagePrimitive.Root>
  );
}

/**
 * ReplyText is what an assistant says. What comes in while the chat is open is typed out; what
 * was there when it opened is drawn whole, even in a reply that is still being added to.
 */
function ReplyText({ className }: { className?: string }) {
  const { live } = useContext(ChatContext);
  const [smooth] = useState(live === true);
  return <MarkdownText className={className} smooth={smooth} />;
}

/** Parts renders one message's parts. The nested thread of a task uses it too, flat. */
function Parts({ nested = false }: { nested?: boolean }) {
  return (
    <MessagePrimitive.GroupedParts groupBy={nested ? flat : groupBy} indicator={nested ? "never" : "always"}>
      {({ part, children }) => {
        switch (part.type) {
          case "group-trail":
            return <Trail running={part.status.type === "running"} steps={part.indices.length}>{children}</Trail>;
          case "text":
            return <ReplyText />;
          case "reasoning":
            return <ReplyText className="text-sm leading-6 text-muted" />;
          case "tool-call":
            return part.toolName === TASK_TOOL ? <TaskBlock {...part} /> : <ToolCall {...part} />;
          case "indicator":
            return <Waiting />;
          default:
            return null;
        }
      }}
    </MessagePrimitive.GroupedParts>
  );
}

/**
 * Waiting is the turn before it has words, in the row the answer will land in. It shows
 * only on the last message of a busy chat: a message kept running by a task that outlived
 * its turn has the task's own block to say so.
 */
function Waiting() {
  const { busy, progress, taskId } = useContext(ChatContext);
  const isLast = useAuiState((s) => s.message.isLast);
  const empty = useAuiState((s) => s.message.parts.length === 0);
  if (!busy || !isLast) return null;
  return (
    <div data-testid="chat-progress" role="status" aria-live="polite" className="flex min-w-0 items-center gap-2 text-sm text-muted">
      <Dots />
      <span className="min-w-0 truncate animate-shimmer">{empty ? (progress ?? "Thinking") : "Working"}</span>
      {taskId ? (
        <Link to={`/tasks/${taskId}`} title={taskId} className="font-mono shrink-0 text-2xs text-accent hover:underline">
          {taskId}
        </Link>
      ) : null}
    </div>
  );
}

/**
 * Dots is the three-dot wait. index.css flattens every animation under
 * prefers-reduced-motion, so there is nothing to opt out of here.
 */
function Dots() {
  return (
    <span aria-hidden className="flex shrink-0 items-center gap-1">
      {[0, 150, 300].map((delay) => (
        <span key={delay} style={{ animationDelay: `${delay}ms` }} className="size-1.5 animate-pulse rounded-full bg-muted" />
      ))}
    </span>
  );
}

/**
 * useDisclosure is open while the work runs and closed once it is done, until a person
 * says otherwise — then their choice holds.
 */
function useDisclosure(running: boolean) {
  const [chosen, setChosen] = useState<boolean | undefined>(undefined);
  return [chosen ?? running, setChosen] as const;
}

/** Trail is a run of thoughts and tool calls: what the assistant did on its way to an answer. */
function Trail({ running, steps, children }: { running: boolean; steps: number; children: ReactNode }) {
  const [open, setOpen] = useDisclosure(running);
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="chat-trail">
      <CollapsibleTrigger className="group/trigger flex items-center gap-1.5 py-0.5 text-sm text-muted transition-colors hover:text-fg">
        <Brain className="size-3.5" />
        <span className={cn(running && "animate-shimmer")}>
          {running ? "Thinking" : `Worked through ${steps} ${steps === 1 ? "step" : "steps"}`}
        </span>
        <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/trigger:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down overflow-hidden">
        <div className="mt-2 ml-1.5 space-y-2 border-l border-hairline pl-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * ForeignSteps is the trail of a turn somebody else ran, folded for good: it ran with their
 * secrets and accounts, so its tool calls and what they returned are theirs and an admin's to
 * read. The server sent only that each step happened; this says how many, and whose.
 */
function ForeignSteps({ steps, ranAs }: { steps: number; ranAs?: string }) {
  const label = `${steps} ${steps === 1 ? "step" : "steps"}${ranAs ? `, ran as ${ranAs}` : ""}`;
  return (
    <Tooltip label="Only the person this turn ran as, and admins, can see its steps.">
      <div data-testid="chat-foreign-steps" tabIndex={0} className="flex w-fit items-center gap-1.5 py-0.5 text-sm text-muted">
        <Lock className="size-3.5" aria-hidden />
        <span>{label}</span>
      </div>
    </Tooltip>
  );
}

/** ToolCall is one finished tool call, drawn the way the task page draws one. */
function ToolCall({ toolName, argsText, result, isError, artifact }: ToolCallMessagePartProps) {
  const title = (artifact as { title?: string } | undefined)?.title;
  const output = typeof result === "string" ? result : result === undefined ? "" : JSON.stringify(result, null, 2);
  return (
    <ToolCallRow
      tool={toolName}
      summary={toolSummary({ kind: "tool", tool: toolName, title, input: argsText })}
      input={argsText}
      output={output}
      isError={isError}
    />
  );
}

/**
 * TaskBlock is a delegated task: a subagent working in a container, with its own trail
 * nested inside the turn that started it. Its answer is not in here — it is said in the
 * turn, where the assistant's would be.
 */
function TaskBlock({ args, status, messages }: ToolCallMessagePartProps) {
  const { taskId } = args as TaskArgs;
  const running = status.type === "running";
  const failed = status.type === "incomplete";
  const [open, setOpen] = useDisclosure(running);
  const steps = messages?.[0]?.content.length ?? 0;
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid="chat-task"
      className="rounded-xl border border-border bg-panel"
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <CollapsibleTrigger className="group/trigger flex min-w-0 flex-1 items-center gap-2 text-left text-sm">
          <Terminal className="size-4 shrink-0 text-muted" />
          <span className="font-medium text-fg">Task</span>
          <span className={cn("text-xs text-muted", running && "animate-shimmer")}>
            {running ? "working" : failed ? "stopped" : "done"}
            {steps > 0 ? ` · ${steps} ${steps === 1 ? "step" : "steps"}` : ""}
          </span>
          <ChevronRight className="size-3.5 shrink-0 text-muted transition-transform group-data-[state=open]/trigger:rotate-90" />
        </CollapsibleTrigger>
        <Link to={`/tasks/${taskId}`} title={taskId} className="font-mono shrink-0 text-2xs text-accent hover:underline">
          {taskId}
        </Link>
        {running ? (
          <LoaderCircle aria-label="Running" className="size-3.5 shrink-0 animate-spin text-run" />
        ) : failed ? (
          <X aria-label="Stopped" className="size-3.5 shrink-0 text-err" />
        ) : (
          <Check aria-label="Done" className="size-3.5 shrink-0 text-ok" />
        )}
      </div>
      <CollapsibleContent className="data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down overflow-hidden">
        <div className="space-y-2 border-t border-hairline px-4 py-3">
          {steps === 0 ? <p className="text-sm text-muted">Nothing yet.</p> : null}
          <MessagePartPrimitive.Messages>
            {() => (
              <MessagePrimitive.Root className="space-y-2">
                <Parts nested />
              </MessagePrimitive.Root>
            )}
          </MessagePartPrimitive.Messages>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The newest reply always shows its copy button; an older one shows it on hover (always on a
 *  touch screen, which cannot hover). */
function CopyMessage({ text, always }: { text: string; always: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(id);
  }, [copied]);
  if (text.trim() === "") return null;
  return (
    <div
      className={cn(
        "flex transition-opacity",
        !always && "can-hover:opacity-0 group-hover/turn:opacity-100 group-focus-within/turn:opacity-100",
      )}
    >
      <Tooltip label={copied ? "Copied" : "Copy"}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={copied ? "Copied" : "Copy message"}
          onClick={() => {
            void navigator.clipboard?.writeText(text);
            setCopied(true);
          }}
        >
          {copied ? <Check className="text-ok" /> : <Copy />}
        </Button>
      </Tooltip>
    </div>
  );
}
