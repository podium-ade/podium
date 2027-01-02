import type { ReactNode } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlarmClock,
  AtSign,
  Bell,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  CirclePause,
  ExternalLink,
  GitPullRequest,
  KeyRound,
  MessageSquare,
  Plus,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { isExternal } from "../../lib/notifications";
import { Link } from "react-router";
import { cn } from "@/lib/utils";
import { agent, errorMessage } from "../../lib/client";
import { useViewer } from "../../lib/identity";
import { can } from "../../lib/rbac";
import {
  clockOrDay,
  comingUp,
  needsYou,
  OUTCOME_ROUTINES,
  outcomeRoutines,
  routineOutcomes,
  type Need,
  type NeedKind,
  type Outcome,
  type Upcoming,
} from "../../lib/home";
import { useNotificationList } from "../../hooks/useNotifications";
import { useNow } from "../../hooks/useNow";
import { remindersKey } from "../../lib/reminders";
import { browserZone, routinesKey } from "../../lib/routines";
import { Badge, type Tone } from "../Badge";
import { Skeleton } from "../Skeleton";
import { useToast } from "../Toast";
import { Tooltip } from "../ui/tooltip";
import { OriginMark } from "../agent/OriginMark";

const rise = "home-rise";

/**
 * HomeCard is one of Home's panels: a heading row with what the panel counts and where its
 * full list is, and rows under it. `order` is its place in the page's entrance, so the panels
 * arrive one after another instead of all at once.
 */
function HomeCard({
  title,
  count,
  actions,
  order,
  children,
}: {
  title: string;
  count?: ReactNode;
  actions?: ReactNode;
  order: number;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      style={{ animationDelay: `${160 + order * 70}ms` }}
      className={cn(rise, "min-w-0 overflow-hidden rounded-lg border border-border bg-panel")}
    >
      <header className="flex min-h-12 items-center gap-2 py-1.5 pr-3 pl-5">
        <h2 className="text-sm font-semibold text-fg">{title}</h2>
        {count}
        <div className="ml-auto flex items-center gap-1">{actions}</div>
      </header>
      {children}
    </section>
  );
}

const headLink =
  "inline-flex min-h-11 items-center rounded-md px-2 text-xs font-semibold text-soft underline-offset-2 hover:text-fg hover:underline sm:min-h-9";

function Count({ n, tone = "idle" }: { n: number; tone?: Tone }) {
  return (
    <Badge tone={tone} dot={false} className="min-w-5 justify-center px-2 py-0.5 tabular-nums">
      {n}
    </Badge>
  );
}

function Rows({ loading, children }: { loading: boolean; children: ReactNode }) {
  if (loading) {
    return (
      <ul aria-busy="true" aria-label="Loading">
        {[0, 1, 2].map((i) => (
          <li key={i} className="flex items-center gap-3 border-t border-hairline px-5 py-3.5">
            <Skeleton className="size-7 shrink-0" />
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-3.5" style={{ width: `${70 - i * 12}%` }} />
              <Skeleton className="h-3" style={{ width: `${45 - i * 6}%` }} />
            </div>
          </li>
        ))}
      </ul>
    );
  }
  return <ul>{children}</ul>;
}

/** Quiet is a panel with nothing in it: one calm line, not an empty-state illustration. */
function Quiet({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <p className="flex items-center gap-3 border-t border-hairline px-5 py-4 text-sm text-muted">
      <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-md bg-raised text-soft">
        <Icon className="size-4" />
      </span>
      <span className="min-w-0">{children}</span>
    </p>
  );
}

// ---------------------------------------------------------------------------------------------

const NEED_LOOK: Record<NeedKind, { icon: LucideIcon; tone: string; word: string }> = {
  reminder: { icon: AlarmClock, tone: "bg-run-bg text-run", word: "Reminder" },
  review: { icon: GitPullRequest, tone: "bg-run-bg text-run", word: "Review request" },
  question: { icon: CircleHelp, tone: "bg-run-bg text-run", word: "Question" },
  routine: { icon: CirclePause, tone: "bg-warn-bg text-warn", word: "Paused routine" },
  model: { icon: KeyRound, tone: "bg-warn-bg text-warn", word: "Model credential" },
  mention: { icon: AtSign, tone: "bg-idle-bg text-soft", word: "Mention" },
  share: { icon: Users, tone: "bg-idle-bg text-soft", word: "Shared chat" },
  reply: { icon: MessageSquare, tone: "bg-idle-bg text-soft", word: "Reply" },
  other: { icon: Bell, tone: "bg-idle-bg text-soft", word: "Notification" },
};

function Tile({ icon: Icon, tone, label }: { icon: LucideIcon; tone: string; label: string }) {
  return (
    <span role="img" aria-label={label} className={cn("grid size-7 shrink-0 place-items-center rounded-md", tone)}>
      <Icon aria-hidden className="size-4" />
    </span>
  );
}

const rowLink =
  "group/row flex min-w-0 flex-1 items-start gap-3 py-3.5 pl-5 text-left outline-offset-[-3px] transition-colors duration-150 hover:bg-raised";

/** Chevron is the row's own arrow: it says the whole row opens, and leans in when it is about to. */
function Chevron() {
  return (
    <ChevronRight
      aria-hidden
      className="size-4 shrink-0 self-center text-muted transition-transform duration-150 ease-out group-hover/row:translate-x-0.5 group-hover/row:text-fg motion-reduce:transition-none"
    />
  );
}

/**
 * NeedsYou is what is waiting on the viewer: a reminder that came due, a question an assistant
 * asked them, a pull request that asks for their review, a routine that was paused, a mention. Each row is one link to where it is dealt
 * with. A reminder can also be closed here, since reading it is all it asks, and so can a question
 * that is answered in Slack or on GitHub, and a review asked of them, which GitHub may not say was
 * given.
 */
export function NeedsYou({ order }: { order: number }) {
  const rows = useNotificationList();
  const now = useNow();
  const { shown, total } = needsYou(rows, now);
  return (
    <HomeCard
      title="Needs you"
      order={order}
      count={total > 0 ? <Count n={total} tone="run" /> : undefined}
      actions={
        <Link to="/notifications" className={headLink}>
          All notifications
        </Link>
      }
    >
      {shown.length === 0 ? (
        <Quiet icon={Check}>Nothing is waiting on you.</Quiet>
      ) : (
        <ul data-testid="home-needs">
          {shown.map((need) => (
            <NeedRow key={need.id} need={need} />
          ))}
          {total > shown.length ? (
            <li className="border-t border-hairline">
              <Link to="/notifications" className="flex min-h-11 items-center px-5 text-xs font-semibold text-soft hover:bg-raised hover:text-fg">
                {total - shown.length} more in your notifications
              </Link>
            </li>
          ) : null}
        </ul>
      )}
    </HomeCard>
  );
}

/** NeedLink is a whole row as a link: to a page here, or to GitHub beside it. */
function NeedLink({ href, className, children }: { href: string; className: string; children: ReactNode }) {
  if (!isExternal(href)) {
    return (
      <Link to={href} className={className}>
        {children}
      </Link>
    );
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
      {children}
      <span className="sr-only">(opens GitHub in a new tab)</span>
    </a>
  );
}

function NeedRow({ need }: { need: Need }) {
  const look = NEED_LOOK[need.kind];
  const qc = useQueryClient();
  const toast = useToast();
  const dismiss = useMutation({
    mutationFn: (id: string) => agent.markNotificationsRead({ ids: [BigInt(id)] }),
    onSuccess: () => {
      // The row is about to go, and its button with it: the keyboard stays in the panel.
      document.querySelector<HTMLElement>('[data-testid="home-needs"] a[href]')?.focus();
      void qc.invalidateQueries({ queryKey: ["agent", "notifications"] });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const dismissId = need.dismissId;
  const external = isExternal(need.href);
  return (
    <li
      className={cn(
        "flex items-stretch border-t border-hairline transition-opacity duration-200",
        dismiss.isPending || dismiss.isSuccess ? "opacity-40" : "",
      )}
    >
      <NeedLink href={need.href} className={cn(rowLink, dismissId ? "pr-2" : "pr-4")}>
        <Tile icon={look.icon} tone={look.tone} label={look.word} />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-sm leading-5 font-semibold text-fg [overflow-wrap:anywhere]">
            {need.title}
          </span>
          <span className="mt-0.5 block truncate text-xs leading-4 text-muted">{need.detail}</span>
        </span>
        {external ? <ExternalLink aria-hidden className="size-4 shrink-0 self-center text-muted group-hover/row:text-fg" /> : null}
        {dismissId ? null : <Chevron />}
      </NeedLink>
      {dismissId ? (
        <span className="flex items-center pr-3">
          <Tooltip label={`Dismiss this ${look.word.toLowerCase()}`}>
            <button
              type="button"
              aria-label={`Dismiss the ${look.word.toLowerCase()}: ${need.title}`}
              disabled={dismiss.isPending || dismiss.isSuccess}
              onClick={() => dismiss.mutate(dismissId)}
              className="grid size-11 place-items-center rounded-md text-muted transition-colors duration-150 hover:bg-raised hover:text-fg sm:size-9"
            >
              <X aria-hidden className="size-4" />
            </button>
          </Tooltip>
        </span>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------------------------------------

/**
 * ComingUp is the viewer's waiting reminders and their routines' next runs, on one agenda led
 * by the time. It reads the same lists the Reminders and Routines pages do.
 */
export function ComingUp({ order, onRemind }: { order: number; onRemind: () => void }) {
  // Seeing the agenda is a view of routines; adding to it is an edit.
  const mayRemind = can(useViewer(), "routines", "edit");
  const reminders = useQuery({
    queryKey: remindersKey,
    queryFn: () => agent.listReminders({ includeDone: true, limit: 200 }),
    refetchInterval: 30_000,
  });
  const routines = useQuery({
    queryKey: routinesKey,
    queryFn: () => agent.listRoutines({}),
    refetchInterval: 60_000,
  });
  const now = useNow();
  const zone = browserZone();
  const { days, more, moreHref } = comingUp(
    reminders.data?.reminders ?? [],
    routines.data?.routines ?? [],
    new Date(now),
    zone,
  );
  // Empty is only said once both lists are in; a list that could not be read is said to be so.
  const loading = days.length === 0 && (reminders.isPending || routines.isPending);
  const unread = [reminders.isLoadingError ? "reminders" : "", routines.isLoadingError ? "routines" : ""].filter(Boolean);
  return (
    <HomeCard
      title="Coming up"
      order={order}
      actions={
        <>
          {mayRemind ? (
            <button type="button" onClick={onRemind} className={cn(headLink, "gap-1.5 hover:bg-raised hover:no-underline")}>
              <Plus aria-hidden className="size-3.5" />
              New reminder
            </button>
          ) : null}
          <Link to="/agent/reminders" className={headLink}>
            All reminders
          </Link>
        </>
      }
    >
      {loading ? (
        <Rows loading>{null}</Rows>
      ) : days.length === 0 && unread.length > 0 ? (
        <Quiet icon={CircleAlert}>Your {unread.join(" and ")} could not be loaded.</Quiet>
      ) : days.length === 0 ? (
        <Quiet icon={AlarmClock}>
          Nothing is scheduled. Ask to be reminded of something and it shows up here.
        </Quiet>
      ) : (
        <div data-testid="home-coming-up">
          {days.map((day) => (
            <div key={day.key}>
              <h3 className="flex items-baseline gap-2 border-t border-hairline bg-raised/60 px-5 py-1.5 text-xs font-bold tracking-[0.08em] text-muted uppercase">
                {day.title}
                {day.date ? <span className="font-normal tracking-normal normal-case">{day.date}</span> : null}
              </h3>
              <ul>
                {day.items.map((item) => (
                  <UpcomingRow key={item.key} item={item} />
                ))}
              </ul>
            </div>
          ))}
          {more > 0 ? (
            <Link
              to={moreHref}
              className="flex min-h-11 items-center border-t border-hairline px-5 text-xs font-semibold text-soft hover:bg-raised hover:text-fg"
            >
              {more} more after these
            </Link>
          ) : null}
          {unread.length > 0 ? (
            <p className="border-t border-hairline px-5 py-3 text-xs text-muted">
              Your {unread.join(" and ")} could not be loaded.
            </p>
          ) : null}
        </div>
      )}
    </HomeCard>
  );
}

function UpcomingRow({ item }: { item: Upcoming }) {
  return (
    <li className={cn("border-t border-hairline", item.soon && "bg-run-bg/50")}>
      <Link to={item.href} className={cn(rowLink, "items-baseline pr-4")}>
        <span className={cn("w-11 shrink-0 text-sm font-bold tabular-nums", item.soon ? "text-run" : "text-fg")}>
          {item.clock}
        </span>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-sm leading-5 font-semibold text-fg [overflow-wrap:anywhere]">
            {item.title}
          </span>
          <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4 text-muted">
            <span className="min-w-0 truncate">
              {[item.kind === "reminder" ? "Reminder" : "Routine", item.repeats, item.where].filter(Boolean).join(" · ")}
            </span>
            {item.followUp ? (
              <Badge tone="run" dot={false} className="px-1.5 py-0.5">
                <Bot className="size-3" aria-hidden />
                follow-up
              </Badge>
            ) : null}
          </span>
        </span>
        {item.soon ? (
          <Badge tone="run" className="self-center">
            {item.until}
          </Badge>
        ) : (
          <span className="shrink-0 self-center text-xs text-muted">{item.until}</span>
        )}
      </Link>
    </li>
  );
}

// ---------------------------------------------------------------------------------------------

const OUTCOME_LOOK: Record<Outcome["status"], { tone: Tone; word: string }> = {
  running: { tone: "run", word: "Running" },
  done: { tone: "ok", word: "Done" },
  failed: { tone: "err", word: "Failed" },
};

/**
 * RoutineOutcomes is what the viewer's routines last did: the runs going now, then the latest
 * that said something or failed, each with the line it reported or the start of its answer. A
 * routine that runs in each pull request's or ticket's conversation has a row for each of the
 * last few. Runs that found nothing to do are one sentence at the foot.
 */
export function RoutineOutcomes({ order }: { order: number }) {
  const routines = useQuery({
    queryKey: routinesKey,
    queryFn: () => agent.listRoutines({}),
    refetchInterval: 60_000,
  });
  const all = routines.data?.routines ?? [];
  // What a run came to is the run's, not the routine's, so it is read per routine, and only for
  // the few that could be on the card.
  const read = outcomeRoutines(all).slice(0, OUTCOME_ROUTINES);
  const latest = useQueries({
    queries: read.map((r) => ({
      queryKey: ["agent", "routine-runs", r.id, "latest"],
      queryFn: async () => (await agent.listRoutineRuns({ id: r.id, includeIdle: false, page: { limit: 8 } })).runs,
      refetchInterval: 60_000,
    })),
  });
  const { shown, more, quiet, waiting } = routineOutcomes(
    all,
    Object.fromEntries(read.map((r, i) => [r.id, latest[i]?.data])),
  );
  const loading = routines.isPending || latest.some((q) => q.isPending);
  const now = useNow();
  const zone = browserZone();
  const total = routines.data?.routines.length ?? 0;
  const foot = [
    quiet > 0 ? `${quiet} ${quiet === 1 ? "routine" : "routines"} found nothing to do on ${quiet === 1 ? "its" : "their"} last run.` : "",
    ...waiting.map((w) => `${w.text} ${w.text === "1 event" ? "is" : "are"} waiting for ${w.name}.`),
  ].filter(Boolean);
  return (
    <HomeCard
      title="Routine outcomes"
      order={order}
      actions={
        <Link to="/agent/routines" className={headLink}>
          All routines
        </Link>
      }
    >
      {loading ? (
        <Rows loading>{null}</Rows>
      ) : routines.isLoadingError ? (
        <Quiet icon={CircleAlert}>Your routines could not be loaded.</Quiet>
      ) : shown.length === 0 ? (
        <Quiet icon={Check}>
          {total === 0
            ? "No routines yet. Ask for one in the box above, and what it does shows up here."
            : "None of your routines has reported anything yet."}
        </Quiet>
      ) : (
        <ul data-testid="home-outcomes">
          {shown.map((o) => (
            <OutcomeRow key={o.id} outcome={o} now={now} zone={zone} />
          ))}
        </ul>
      )}
      {more > 0 || foot.length > 0 ? (
        <p className="border-t border-hairline px-5 py-3 text-xs leading-5 text-muted">
          {more > 0 ? `${more} more on the Routines page. ` : ""}
          {foot.join(" ")}
        </p>
      ) : null}
    </HomeCard>
  );
}

function OutcomeRow({
  outcome: o,
  now,
  zone,
}: {
  outcome: Outcome;
  now: number;
  zone: string;
}) {
  const look = OUTCOME_LOOK[o.status];
  return (
    <li className="border-t border-hairline">
      <Link to={o.href} className={cn(rowLink, "pr-4")}>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <Badge tone={look.tone}>{look.word}</Badge>
            {o.trigger === "github" || o.trigger === "linear" ? <OriginMark origin={o.trigger} /> : null}
            <span className="min-w-0 truncate text-sm leading-5 font-semibold text-fg">{o.title}</span>
            {o.at ? (
              <span className="ml-auto shrink-0 text-xs text-muted tabular-nums">
                {clockOrDay(o.at, new Date(now), zone)}
              </span>
            ) : null}
          </span>
          {o.summary || o.routine ? (
            <span className="mt-1.5 line-clamp-2 text-sm leading-5 text-soft [overflow-wrap:anywhere]">
              {o.routine ? <span className="text-muted">{o.routine}{o.summary ? " · " : ""}</span> : null}
              {o.summary}
            </span>
          ) : null}
        </span>
        <Chevron />
      </Link>
    </li>
  );
}
