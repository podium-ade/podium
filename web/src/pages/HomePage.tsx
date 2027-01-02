import { myChats } from "../lib/chatQueries";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlarmClock,
  BookOpen,
  Bug,
  Check,
  ChevronDown,
  GitPullRequest,
  ListChecks,
  Repeat,
  type LucideIcon,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { ChatComposer } from "../components/agent/ChatComposer";
import { ConductorDown } from "../components/agent/ConductorDown";
import { ComingUp, NeedsYou, RoutineOutcomes } from "../components/home/HomeCards";
import { PageFrame } from "../components/PageHeader";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { useAgents } from "../hooks/useAgents";
import { useNow } from "../hooks/useNow";
import { useStartChat, type StartedChat } from "../hooks/useStartChat";
import { INHERIT, type AgentChoice } from "../lib/agents";
import { assistantName, useBrand } from "../lib/brand";
import { agent, isAgentUnreachable } from "../lib/client";
import { firstName, greeting, startersFor, todayText, type Starter, type StarterIcon } from "../lib/home";
import { useViewer } from "../lib/identity";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { comparePersonalities, inheritedAssistant } from "../lib/personality";
import { can, rbacEnforced } from "../lib/rbac";
import { cn } from "../lib/utils";
import { morph } from "../lib/viewTransition";

const STARTER_ICONS: Record<StarterIcon, LucideIcon> = {
  bug: Bug,
  review: GitPullRequest,
  tasks: ListChecks,
  routine: Repeat,
  reminder: AlarmClock,
  playbooks: BookOpen,
};

/** How long Home's own parts take to leave before its box sets off for the conversation. */
const LEAVE_MS = 220;

/** elapsed is the clock the leave is timed on. It is read when something is sent, never in render. */
const elapsed = () => performance.now();

/**
 * HomePage is where Podium opens: one box that starts a conversation, and under it what is
 * waiting on the viewer, what is coming, and what their routines did.
 *
 * Sending does not swap the screen. Home's other parts leave first, then the box itself
 * travels to the foot of the conversation it opened (lib/viewTransition): the thing typed into
 * is seen to become the chat, which is the whole idea of this page.
 *
 * What is on it follows the viewer's roles (lib/rbac): somebody whose roles do not reach
 * routines gets no agenda and no outcomes, and is told so in a line rather than shown gaps.
 */
export function HomePage() {
  const viewer = useViewer();
  const brand = useBrand();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();

  const voices = useQuery({
    queryKey: ["agent", "personalities"],
    queryFn: () => agent.listPersonalities({}),
    staleTime: 30_000,
  });
  const playbooks = useQuery({
    queryKey: ["agent", "playbooks"],
    queryFn: () => agent.listPlaybooks({}),
    staleTime: 5 * 60_000,
  });
  const { agents } = useAgents();

  const personalities = [...(voices.data?.personalities ?? [])].sort(comparePersonalities);
  // ?assistant= names a personal assistant to talk to. One that is gone, or not loaded yet,
  // is the house assistant: Home never opens a chat with nobody.
  const asked = params.get("assistant") ?? "";
  const voice = personalities.find((p) => p.id === asked);
  const personalityId = voice?.id ?? "";
  // A message sent before the list is read waits for it: until then nobody knows whether the
  // assistant asked for is there, and it must not open a chat with another one.
  const answering = async () => {
    if (asked === "" || !voices.isPending) return personalityId;
    const { data, error } = await voices.refetch({ cancelRefetch: false });
    if (error) throw error;
    return data?.personalities.some((p) => p.id === asked) ? asked : "";
  };
  const houseName = assistantName(playbooks.data?.assistant?.displayName, brand);
  const botName = voice ? voice.displayName || voice.name : houseName;
  const answeredBy = inheritedAssistant(playbooks.data?.assistant, voice);

  const [picked, setPicked] = useState<AgentChoice | undefined>(undefined);
  const choice = picked ?? INHERIT;
  const [draft, setDraft] = useState<{ text: string; n: number } | undefined>(undefined);
  const typing = useRef<number | undefined>(undefined);
  const stopWriting = () => window.cancelAnimationFrame(typing.current ?? 0);
  useEffect(() => () => window.cancelAnimationFrame(typing.current ?? 0), []);

  /** write puts a starter's words in the box a few letters a frame, the way they would be typed. */
  const write = (text: string) => {
    stopWriting();
    const still =
      typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (still) {
      setDraft((d) => ({ text, n: (d?.n ?? 0) + 1 }));
      return;
    }
    let shown = 0;
    const step = () => {
      shown = Math.min(text.length, shown + 2);
      setDraft((d) => ({ text: text.slice(0, shown), n: (d?.n ?? 0) + 1 }));
      if (shown < text.length) typing.current = window.requestAnimationFrame(step);
    };
    step();
  };

  const leftAt = useRef(0);
  // Somebody who went to another page while the chat was being opened stays there.
  const onHome = useRef(true);
  useEffect(() => {
    onHome.current = true;
    return () => {
      onHome.current = false;
    };
  }, []);
  const open = async (chat: StartedChat) => {
    // The viewer's chats, read before the conversation is on screen: with its row in hand the
    // chat knows at once that this viewer may write, and draws the box this one lands on. It
    // is the list the sidebar shows, so the new chat is in it as the box arrives.
    await qc
      .fetchQuery(myChats)
      .catch(() => undefined);
    const wait = Math.max(0, LEAVE_MS - (elapsed() - leftAt.current));
    window.setTimeout(() => {
      if (!onHome.current) return;
      morph(
        () => void navigate(chat.path, { state: chat.sent ? { pendingText: chat.text } : { unsentText: chat.text } }),
        () => document.querySelector("[data-home]") === null,
      );
    }, wait);
  };
  const start = useStartChat(answering, (chat) => void open(chat));
  // Home is leaving from the moment a message is sent until the conversation replaces it. A
  // chat that could not be opened brings it back.
  const leaving = start.isPending || start.isSuccess;

  const seesRoutines = can(viewer, "routines", "view");
  const name = viewer?.kind === IdentityKind.USER ? firstName(viewer.displayName) : "";
  const now = new Date(useNow(60_000));
  const starters = startersFor(viewer);

  return (
    <PageFrame title="Home" bodyClassName="mx-auto flex max-w-[1040px] flex-col gap-10 pt-10 pb-14 sm:pt-16">
      <div data-home="" className={cn("contents", leaving && "home-leaving")}>
        {/* A field of dots behind the box, fading out below it: the page has one subject, and
            this is the light on it. It is decoration, so it leaves with everything else. */}
        <div aria-hidden className="home-rise home-field pointer-events-none absolute inset-x-0 top-0 h-[440px]" />
        <section aria-label="Start something" className="relative mx-auto flex w-full max-w-[720px] flex-col gap-3">
          <div className="home-rise mb-2 text-center">
            <p className="text-xs text-muted">
              {name ? `${greeting(now)}, ${name} · ` : ""}
              {todayText(now)}
            </p>
            {/* The page's name, Home, is the top bar's: this is a heading under it. */}
            <h2 className="mt-1 text-2xl leading-tight font-bold tracking-tight text-fg">
              What should{" "}
              {personalities.length > 0 ? (
                <AssistantPicker
                  name={botName}
                  house={houseName}
                  value={personalityId}
                  options={personalities.map((p) => ({ id: p.id, label: p.displayName || p.name }))}
                  onPick={(id) =>
                    setParams(
                      (prev) => {
                        const next = new URLSearchParams(prev);
                        if (id === "") next.delete("assistant");
                        else next.set("assistant", id);
                        return next;
                      },
                      { replace: true },
                    )
                  }
                />
              ) : (
                botName
              )}{" "}
              work on?
            </h2>
          </div>

          {isAgentUnreachable(voices.error) || isAgentUnreachable(playbooks.error) ? (
            <ConductorDown
              className="max-w-none"
              what="The assistant could not be reached"
              onRetry={() => {
                void voices.refetch();
                void playbooks.refetch();
              }}
              retrying={voices.isFetching || playbooks.isFetching}
            />
          ) : null}

          {/* Not among the parts that leave: this is the part that travels. */}
          <div className="home-rise-box" style={{ animationDelay: "60ms" }}>
            <ChatComposer
              hero
              focusOnMount
              disabled={leaving}
              agents={agents}
              assistant={answeredBy}
              choice={choice}
              onChoiceChange={setPicked}
              onSend={(text, c) => {
                stopWriting();
                leftAt.current = elapsed();
                // The box empties as it sends. A chat that could not be opened gives the message back.
                start.mutate({ text, choice: c }, { onError: () => setDraft((d) => ({ text, n: (d?.n ?? 0) + 1 })) });
              }}
              onType={stopWriting}
              botName={botName}
              draft={draft}
            />
          </div>

          <div
            role="group"
            aria-label="Things you can start"
            style={{ animationDelay: "120ms" }}
            className="home-rise mt-3.5 mb-2 flex flex-wrap justify-center gap-2 lg:-mx-6 xl:-mx-24"
          >
            {starters.map((s) => (
              <StarterButton key={s.id} starter={s} disabled={leaving} onPick={() => write(s.text)} />
            ))}
          </div>
        </section>

        <div className={cn("relative grid items-start gap-4", seesRoutines ? "lg:grid-cols-2" : "mx-auto w-full max-w-[720px]")}>
          <div className="grid min-w-0 gap-4">
            <NeedsYou order={0} />
            {seesRoutines ? <ComingUp order={1} onRemind={() => write("Remind me ")} /> : null}
          </div>
          {seesRoutines ? <RoutineOutcomes order={2} /> : null}
        </div>

        {!seesRoutines && rbacEnforced(viewer) ? (
          <p style={{ animationDelay: "300ms" }} className="home-rise relative text-center text-sm text-muted">
            Your roles cover chat{can(viewer, "tasks", "view") ? " and tasks" : ""}. Routines and reminders are not
            part of them.{" "}
            <Link to="/org/settings/roles" className="font-semibold text-soft underline underline-offset-2 hover:text-fg">
              See what each role allows
            </Link>
          </p>
        ) : null}
      </div>
    </PageFrame>
  );
}

function StarterButton({ starter, disabled, onPick }: { starter: Starter; disabled: boolean; onPick: () => void }) {
  const Icon = STARTER_ICONS[starter.icon];
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onPick}
      className={cn(
        "group inline-flex min-h-11 items-center gap-2 rounded-md border border-line-strong bg-panel px-3 text-sm font-semibold text-soft sm:min-h-9",
        "transition-[background-color,border-color,color,transform] duration-150 ease-out",
        "hover:-translate-y-px hover:border-muted hover:bg-raised hover:text-fg active:translate-y-0",
        "disabled:pointer-events-none disabled:opacity-45 motion-reduce:transform-none",
      )}
    >
      <Icon aria-hidden className="size-4 text-muted transition-colors duration-150 group-hover:text-accent" />
      {starter.label}
    </button>
  );
}

/**
 * AssistantPicker is the name in Home's heading when there is more than one assistant to ask:
 * the sentence itself says who will answer, and choosing another changes it.
 */
function AssistantPicker({
  name,
  house,
  value,
  options,
  onPick,
}: {
  name: string;
  house: string;
  value: string;
  options: { id: string; label: string }[];
  onPick: (id: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Assistant: ${name}. Choose another`}
        className={cn(
          "-my-1 inline-flex max-w-full items-center gap-1 rounded-md border border-transparent py-1 pr-1 pl-1.5 align-baseline text-fg",
          "transition-colors duration-150",
          "hover:border-border hover:bg-raised data-[state=open]:border-border data-[state=open]:bg-raised",
        )}
      >
        {/* The name is the text colour in both themes; the accent is the line under it, which
            is what says it can be changed. */}
        <span className="min-w-0 truncate underline decoration-accent decoration-[3px] underline-offset-[6px]">
          {name}
        </span>
        <ChevronDown aria-hidden className="size-5 shrink-0 text-muted" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="w-[min(280px,calc(100vw-2rem))]">
        {[{ id: "", label: house }, ...options].map((o) => (
          <DropdownMenuItem key={o.id || "house"} onSelect={() => onPick(o.id)}>
            <span className="min-w-0 flex-1 truncate">{o.label}</span>
            {o.id === value ? <Check aria-label="Chosen" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
