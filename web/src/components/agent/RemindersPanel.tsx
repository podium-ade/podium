import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AlarmClock, Bot, Globe2, CalendarClock, MessageSquare, MoreHorizontal, Plus, Repeat, Trash2 } from "lucide-react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { timestampDate, timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { Reminder } from "../../gen/podium/agent/v1/agent_pb";
import { agent, errorMessage, isAgentUnreachable } from "../../lib/client";
import { browserZone } from "../../lib/routines";
import { checkCron, DEFAULT_REPEAT, toCron } from "../../lib/schedule";
import { SEGMENT } from "../../lib/segment";
import { cn } from "../../lib/utils";
import {
  agenda,
  clockText,
  dayText,
  pending,
  quickTimes,
  repeatText,
  soon,
  remindersKey,
  untilText,
  wallTime,
  whenText,
  whereText,
  zoneName,
  zonedInstant,
  type Day,
} from "../../lib/reminders";
import { Badge } from "../Badge";
import { Empty } from "../Empty";
import { PageFrame } from "../PageHeader";
import { Skeleton } from "../Skeleton";
import { useToast } from "../Toast";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { ConductorDown } from "./ConductorDown";
import { ReminderChannels } from "./ReminderChannels";
import { OriginMark } from "./OriginMark";
import { ScheduleField } from "./ScheduleField";
import { TimezonePicker } from "./TimezonePicker";

/** useNow is the time, moved on every half minute: "in 3 minutes" moves, and so does today. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * RemindersPanel is the viewer's reminders: things they asked to be told once. One set in a
 * conversation, by asking an assistant there, is said there when it comes due; one set here
 * has no conversation, and goes to the inbox, and to Slack when they ask. Every reminder is its
 * owner's alone.
 */
export function RemindersPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const list = useQuery({
    queryKey: remindersKey,
    queryFn: () => agent.listReminders({ includeDone: true, limit: 200 }),
    // A reminder fires on its own, and "in 3 minutes" moves.
    refetchInterval: 30_000,
  });
  const [creating, setCreatingState] = useState(false);
  const [moving, setMovingState] = useState<Reminder | null>(null);
  // A dialog here is mounted only while open, so it cannot hand focus back itself: the control
  // that opened it gets it back on closing, as a keyboard user expects.
  const opener = useRef<HTMLElement | null>(null);
  const remember = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  const giveBack = () => {
    const el = opener.current;
    opener.current = null;
    requestAnimationFrame(() => el?.isConnected && el.focus());
  };
  const setCreating = (open: boolean) => {
    if (open) remember();
    else giveBack();
    setCreatingState(open);
  };
  const setMoving = (r: Reminder | null) => {
    if (r) remember();
    else giveBack();
    setMovingState(r);
  };
  const [showAll, setShowAll] = useState(false);
  const earlierId = useId();
  const zone = browserZone();
  const now = useNow();

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: remindersKey });
  };
  const cancel = useMutation({
    mutationFn: (r: Reminder) => agent.cancelReminder({ id: r.id }),
    onSuccess: async (_, r) => {
      await refresh();
      toast(r.schedule ? "Reminder cancelled. It will not repeat." : "Reminder cancelled.", "ok");
    },
    // Cancelled in another tab, or fired meanwhile: say so, and show the list as it is now.
    onError: async (err) => {
      toast(sentence(errorMessage(err)));
      await refresh();
    },
  });

  const reminders = list.data?.reminders ?? [];
  const days = agenda(reminders.filter(pending), new Date(now), zone);
  const waiting = days.flatMap((d) => d.reminders);
  const done = reminders.filter((r) => !pending(r));
  const unreachable = list.isError && isAgentUnreachable(list.error);

  return (
    <PageFrame
      title="Reminders"
      lead="Things you asked to be told, once or on repeat. Ask an assistant in any chat, Slack thread or Linear issue (“remind me every weekday at 9 to check PRs”) and it is said there; or set one here for your inbox."
      actions={
        <Button size="sm" data-testid="reminders-new" onClick={() => setCreating(true)}>
          <Plus />
          New reminder
        </Button>
      }
    >
      {list.isSuccess ? (
        <ReminderChannels slackAvailable={list.data.slackDmAvailable} slackDm={list.data.prefs?.slackDm ?? false} />
      ) : null}
      {unreachable ? (
        <ConductorDown what="Reminders could not be read" onRetry={() => void list.refetch()} retrying={list.isFetching} />
      ) : null}
      {list.isError && !unreachable ? (
        <Empty icon={AlarmClock} title="Could not read reminders" hint={errorMessage(list.error)} />
      ) : null}
      {list.isPending ? (
        <div className="space-y-px overflow-hidden rounded-md border border-border">
          <Skeleton className="h-[68px] w-full rounded-none" />
          <Skeleton className="h-[68px] w-full rounded-none" />
        </div>
      ) : null}

      {list.isSuccess && reminders.length === 0 ? (
        <Empty
          icon={AlarmClock}
          title="No reminders yet"
          hint="Ask an assistant in a chat: “remind me in an hour to check whether the deploy finished”. Or set one here."
          action={
            <Button size="sm" data-testid="reminders-new-empty" onClick={() => setCreating(true)}>
              <Plus />
              New reminder
            </Button>
          }
        />
      ) : null}

      {list.isSuccess && reminders.length > 0 ? (
        <div className="space-y-8">
          {waiting.length === 0 ? (
            <div
              className="rounded-md border border-dashed border-line-strong px-4 py-5 text-sm text-muted sm:px-5"
              data-testid="reminders-none-waiting"
            >
              Nothing waiting. The ones that are over are below.
            </div>
          ) : (
            <section aria-label="Coming up" className="space-y-6">
              {days.map((day) => (
                <DayGroup key={day.key} day={day}>
                  {day.reminders.map((r) => (
                    <ReminderRow
                      key={r.id}
                      reminder={r}
                      zone={zone}
                      now={now}
                      next={r.id === waiting[0]?.id}
                      slackAlways={list.data?.prefs?.slackDm ?? false}
                      busy={cancel.isPending && cancel.variables?.id === r.id}
                      onMove={() => setMoving(r)}
                      onCancel={() => cancel.mutate(r)}
                    />
                  ))}
                </DayGroup>
              ))}
            </section>
          )}
          {done.length > 0 ? (
            <section aria-labelledby={earlierId} className="space-y-2.5">
              <div className="flex items-baseline justify-between gap-4">
                <h2 id={earlierId} className="m-0 text-base font-semibold text-fg">
                  Earlier
                </h2>
                <span className="text-xs text-faint tabular-nums">{count(done.length, "reminder")}</span>
              </div>
              <ul className="m-0 list-none divide-y divide-border overflow-hidden rounded-md border border-border bg-panel p-0">
                {(showAll ? done : done.slice(0, EARLIER)).map((r) => (
                  <PastRow key={r.id} reminder={r} zone={zone} />
                ))}
              </ul>
              {done.length > EARLIER ? (
                <Button variant="ghost" size="xs" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? "Show fewer" : `Show all ${done.length}`}
                </Button>
              ) : null}
            </section>
          ) : null}
        </div>
      ) : null}

      {creating ? (
        <ReminderDialog
          slackAvailable={list.data?.slackDmAvailable ?? false}
          slackAlways={list.data?.prefs?.slackDm ?? false}
          onClose={() => setCreating(false)}
          onSave={async ({ note, due, schedule, timezone, slackDm }) => {
            const res = await agent.createReminder({
              note,
              dueAt: due ? timestampFromDate(due) : undefined,
              schedule,
              timezone,
              slackDm,
            });
            setCreating(false);
            await refresh();
            toast(`Reminder set${schedule ? ", first" : ""} for ${whenText(res.reminder?.dueAt, timezone)}.`, "ok");
          }}
        />
      ) : null}

      {moving ? (
        <ReminderDialog
          moving={moving}
          slackAvailable={false}
          onClose={() => setMoving(null)}
          onSave={async ({ due, schedule, timezone }) => {
            const res = await agent.rescheduleReminder({
              id: moving.id,
              dueAt: due ? timestampFromDate(due) : undefined,
              schedule,
              timezone,
            });
            setMoving(null);
            await refresh();
            toast(`Reminder ${schedule ? "changed; next" : "moved to"} ${whenText(res.reminder?.dueAt, timezone)}.`, "ok");
          }}
        />
      ) : null}
    </PageFrame>
  );
}

/** sentence is a server's message as the page says it: a capital first, a stop last. */
function sentence(msg: string): string {
  const t = msg.trim();
  if (!t) return t;
  const s = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

/** LONG is how long a note may be before the row shows only its start, so a long one does not
 * push its own Move and menu screens away. */
const LONG = 280;

/** Note is a reminder's note, the start of a long one with a control to read all of it. */
function Note({ text, className }: { text: string; className: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > LONG;
  return (
    <div className="min-w-0">
      <p className={cn("m-0 break-words whitespace-pre-wrap", long && !open && "line-clamp-4", className)}>{text}</p>
      {long ? (
        <button
          type="button"
          className="mt-1 text-xs font-medium text-muted underline-offset-4 hover:text-fg hover:underline focus-visible:underline focus-visible:outline-none"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Show less" : "Show all of it"}
        </button>
      ) : null}
    </div>
  );
}

/** EARLIER is how many reminders that are over the page shows before "Show all". */
const EARLIER = 8;

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** DayGroup is one day of what is coming up: its name, its date, and its reminders. */
function DayGroup({ day, children }: { day: Day; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="space-y-2.5" data-testid="reminder-day">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id={id} className="m-0 flex items-baseline gap-2 text-base font-semibold text-fg">
          {day.title}
          {day.date ? <span className="text-sm font-normal text-muted">{day.date}</span> : null}
        </h2>
        <span className="text-xs text-faint tabular-nums">{count(day.reminders.length, "reminder")}</span>
      </div>
      <ul className="m-0 list-none divide-y divide-border overflow-hidden rounded-md border border-border bg-panel p-0">
        {children}
      </ul>
    </div>
  );
}

/** originOf is the mark for where a reminder is said: its conversation's surface, or the inbox. */
function originOf(r: Reminder): string {
  if (!r.chatId) return "inbox";
  return r.sourceKind === "slack" || r.sourceKind === "linear" ? r.sourceKind : "web";
}

/** Where says where a reminder is said, after its mark: the conversation, linked, or the inbox. */
function Where({ reminder: r, slackAlways = false }: { reminder: Reminder; slackAlways?: boolean }) {
  if (!r.chatId) {
    return <span className="min-w-0 truncate">{r.slackDm || slackAlways ? "Inbox and Slack" : "Inbox"}</span>;
  }
  const surface = r.sourceKind === "slack" ? " (Slack)" : r.sourceKind === "linear" ? " (Linear)" : "";
  return (
    <Link
      to={`/agent/chat/${r.chatId}`}
      aria-label={whereText(r)}
      className="min-w-0 truncate text-soft underline-offset-4 hover:text-fg hover:underline focus-visible:underline"
    >
      {r.chatTitle || "a conversation"}
      {surface ? <span className="sr-only">{surface}</span> : null}
    </Link>
  );
}

/** Repeats says what a reminder repeats on, for one that does. */
function Repeats({ reminder: r }: { reminder: Reminder }) {
  const text = repeatText(r);
  if (!text) return null;
  return (
    <span
      className="inline-flex items-center gap-1 text-soft"
      data-testid="reminder-repeats"
      title={r.firedAt ? `Last said ${whenText(r.firedAt, r.timezone || "UTC")}` : undefined}
    >
      <Repeat className="size-3.5 shrink-0" aria-hidden />
      {text}
    </span>
  );
}

/** FollowUp marks a reminder the assistant acts on when it comes due, not only says. */
function FollowUp() {
  return (
    <Badge tone="run" dot={false} className="px-1.5 py-0.5">
      <Bot className="size-3" aria-hidden />
      follow-up
    </Badge>
  );
}

function ReminderRow({
  reminder: r,
  zone,
  now,
  next,
  slackAlways,
  busy,
  onMove,
  onCancel,
}: {
  reminder: Reminder;
  zone: string;
  now: number;
  next: boolean;
  slackAlways: boolean;
  busy: boolean;
  onMove: () => void;
  onCancel: () => void;
}) {
  const at = r.dueAt ? timestampDate(r.dueAt) : new Date(now);
  const own = r.timezone || "UTC";
  const elsewhere = zoneName(at, own) !== zoneName(at, zone);
  const until = untilText(r.dueAt, now);
  const close = soon(r.dueAt, now);
  return (
    <li
      data-testid="reminder-row"
      data-status={r.status}
      data-next={next || undefined}
      className={cn(
        "grid grid-cols-[3.75rem_minmax(0,1fr)] gap-x-4 gap-y-3 px-4 py-4 transition-colors hover:bg-raised/60 sm:grid-cols-[4.5rem_minmax(0,1fr)_auto] sm:items-center sm:px-5",
        next && "bg-run-bg/35",
      )}
    >
      <div className="self-start sm:self-center" title={whenText(r.dueAt, own)}>
        <p className={cn("m-0 text-xl leading-none font-semibold tabular-nums", close ? "text-run" : "text-fg")}>
          {clockText(at, zone)}
        </p>
        <p className="m-0 mt-1.5 text-2xs text-faint">{zoneName(at, zone)}</p>
      </div>
      <div className="min-w-0 space-y-1.5">
        <Note text={r.note} className="text-base font-semibold text-fg" />
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
          <OriginMark origin={originOf(r)} />
          <Where reminder={r} slackAlways={slackAlways} />
          <Repeats reminder={r} />
          {r.mode === "followup" ? <FollowUp /> : null}
          {elsewhere ? (
            <span
              className="inline-flex items-center gap-1 text-faint tabular-nums"
              data-testid="reminder-own-time"
              title={`Set for ${whenText(r.dueAt, own)}, in ${own}`}
            >
              <Globe2 className="size-3.5" aria-hidden />
              {clockText(at, own)} {zoneName(at, own)}
            </span>
          ) : null}
        </div>
        {r.failure ? (
          <p className="m-0 text-xs text-warn" data-testid="reminder-status">
            Not said last time: {r.failure}
          </p>
        ) : null}
      </div>
      <div className="col-start-2 flex items-center gap-2 sm:col-start-auto sm:justify-end">
        {next ? (
          <Badge tone="run" className="tabular-nums">
            {until}
          </Badge>
        ) : (
          <span className={cn("text-sm tabular-nums", close ? "font-semibold text-run" : "text-muted")}>{until}</span>
        )}
        <span className="flex-1 sm:hidden" />
        <Button size="sm" variant="outline" disabled={busy} onClick={onMove}>
          <CalendarClock />
          {r.schedule ? "Change" : "Move"}
        </Button>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={`Actions for the reminder “${r.note}”`} disabled={busy}>
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {r.chatId ? (
              <DropdownMenuItem asChild>
                <Link to={`/agent/chat/${r.chatId}`}>
                  <MessageSquare />
                  Open conversation
                </Link>
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem variant="danger" onSelect={onCancel}>
              <Trash2 />
              Cancel reminder
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
}

/** PastRow is a reminder that is over: when it was for, and what became of it. */
function PastRow({ reminder: r, zone }: { reminder: Reminder; zone: string }) {
  const at = r.dueAt ? timestampDate(r.dueAt) : null;
  const failed = r.status === "failed";
  return (
    <li
      data-testid="reminder-row"
      data-status={r.status}
      className="grid grid-cols-[3.75rem_minmax(0,1fr)] gap-x-4 gap-y-2 px-4 py-3 sm:grid-cols-[4.5rem_minmax(0,1fr)_auto] sm:items-center sm:px-5"
    >
      <div className="self-start sm:self-center" title={whenText(r.dueAt, r.timezone || "UTC")}>
        {at ? (
          <>
            <p className="m-0 text-sm leading-none font-medium text-soft tabular-nums">{clockText(at, zone)}</p>
            <p className="m-0 mt-1.5 text-2xs text-faint">{dayText(at, zone).replace(/^\w+ /, "")}</p>
          </>
        ) : null}
      </div>
      <div className="min-w-0 space-y-1">
        <Note
          text={r.note}
          className={cn(
            "text-sm font-medium",
            r.status === "cancelled" ? "text-muted line-through decoration-line-strong" : "text-soft",
          )}
        />
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
          <Where reminder={r} />
          <Repeats reminder={r} />
          {r.mode === "followup" ? <FollowUp /> : null}
        </div>
        {r.failure ? (
          <p className={cn("m-0 text-xs", failed ? "text-warn" : "text-faint")} data-testid="reminder-status">
            {r.failure}
          </p>
        ) : null}
      </div>
      <div className="col-start-2 sm:col-start-auto sm:justify-self-end">
        <Badge tone={failed ? "warn" : r.status === "fired" ? "ok" : "idle"}>{pastLabel[r.status] ?? r.status}</Badge>
      </div>
    </li>
  );
}

const pastLabel: Record<string, string> = { fired: "said", cancelled: "cancelled", failed: "not said" };

/** A draft fires once at due, or, with a schedule, repeats on it and has no due. */
type ReminderDraft = { note: string; due?: Date; schedule: string; timezone: string; slackDm: boolean };

/**
 * ReminderDialog sets a reminder for the inbox, or, given moving, changes when one is. Once is a
 * wall-clock time; Repeats is the schedule a routine is given. Either is read in the chosen
 * timezone. A follow-up starts the assistant, so it is never offered a repeat.
 */
function ReminderDialog({
  moving,
  slackAvailable,
  slackAlways = false,
  onClose,
  onSave,
}: {
  moving?: Reminder;
  slackAvailable: boolean;
  /** slackAlways is the person's choice to have every reminder on Slack: this one goes there anyway. */
  slackAlways?: boolean;
  onClose: () => void;
  onSave: (d: ReminderDraft) => Promise<void>;
}) {
  const ids = { note: useId(), when: useId(), zone: useId(), slack: useId() };
  // The moment the dialog opened, which its quick times count from.
  const [opened] = useState(() => new Date());
  const [timezone, setTimezone] = useState(moving?.timezone || browserZone());
  const [note, setNote] = useState(moving?.note ?? "");
  const [wall, setWall] = useState(() =>
    moving?.dueAt ? wallTime(timestampDate(moving.dueAt), moving.timezone || "UTC") : quickTimes(opened, browserZone())[0]!.wall,
  );
  const [repeats, setRepeats] = useState(!!moving?.schedule);
  const [schedule, setSchedule] = useState(moving?.schedule || toCron(DEFAULT_REPEAT));
  const [slackDm, setSlackDm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const due = zonedInstant(wall, timezone);
  const problem = !moving && note.trim() === "" ? "Say what to remind you of." : repeats ? checkCron(schedule) : due === null ? "Choose a date and time." : "";

  const save = async () => {
    if (problem) return;
    setSaving(true);
    setError("");
    try {
      await onSave({
        note: note.trim(),
        due: repeats ? undefined : (due ?? undefined),
        schedule: repeats ? schedule.trim() : "",
        timezone,
        slackDm,
      });
    } catch (err) {
      setError(sentence(errorMessage(err)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{moving ? (moving.schedule ? "Change reminder" : "Move reminder") : "New reminder"}</DialogTitle>
          <DialogDescription>
            {moving
              ? `${whereText(moving)}. ${repeats ? "It repeats until you cancel it." : "It fires once, at the new time."}`
              : `It goes to your inbox ${repeats ? "each time, until you cancel it" : "at that time"}. To have it said in a conversation, ask an assistant there instead.`}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {moving ? (
            <p className="m-0 text-sm font-semibold whitespace-pre-wrap text-fg">{moving.note}</p>
          ) : (
            <div className="grid gap-1.5">
              <label htmlFor={ids.note} className="text-sm font-medium">
                Remind me to
              </label>
              <Textarea
                id={ids.note}
                data-testid="reminder-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={2000}
                placeholder="Renew the domain before the card on file expires."
                className="min-h-[72px]"
              />
            </div>
          )}
          {moving?.mode === "followup" ? null : (
            <ToggleGroup
              type="single"
              value={repeats ? "repeats" : "once"}
              aria-label="Once or repeating"
              onValueChange={(v) => v && setRepeats(v === "repeats")}
              className={cn("grid w-full grid-cols-2", SEGMENT.track)}
            >
              <ToggleGroupItem value="once" data-testid="reminder-once" className={cn("h-8 text-sm", SEGMENT.item)}>
                Once
              </ToggleGroupItem>
              <ToggleGroupItem value="repeats" data-testid="reminder-repeat" className={cn("h-8 text-sm", SEGMENT.item)}>
                Repeats
              </ToggleGroupItem>
            </ToggleGroup>
          )}
          {repeats ? (
            <ScheduleField value={schedule} onChange={setSchedule} />
          ) : (
            <div className="grid gap-1.5">
              <label htmlFor={ids.when} className="text-sm font-medium">
                When
              </label>
              <Input
                id={ids.when}
                data-testid="reminder-when"
                type="datetime-local"
                value={wall}
                onChange={(e) => setWall(e.target.value)}
              />
              <div className="flex flex-wrap gap-1.5">
                {quickTimes(opened, timezone).map((q) => (
                  <Button key={q.label} type="button" variant="outline" size="xs" onClick={() => setWall(q.wall)}>
                    {q.label}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <div className="grid gap-1.5">
            <label htmlFor={ids.zone} className="text-sm font-medium">
              Timezone
            </label>
            <TimezonePicker id={ids.zone} data-testid="reminder-timezone" value={timezone} onChange={setTimezone} />
            {due && !repeats ? (
              <p className="m-0 flex items-center gap-1.5 text-sm text-soft" data-testid="reminder-due">
                <AlarmClock className="size-3.5 shrink-0 text-muted" aria-hidden />
                <span>
                  {whenText(timestampFromDate(due), timezone)}
                  <span className="text-muted"> · {untilText(timestampFromDate(due), opened.getTime())}</span>
                </span>
              </p>
            ) : null}
          </div>
          {!moving ? (
            <div className="grid grid-cols-[42px_minmax(0,1fr)] items-start gap-x-3">
              <Switch
                id={ids.slack}
                data-testid="reminder-slack"
                checked={slackAvailable && (slackDm || slackAlways)}
                disabled={!slackAvailable || slackAlways}
                onCheckedChange={setSlackDm}
                aria-describedby={`${ids.slack}-hint`}
              />
              <div className="grid gap-0.5">
                <label htmlFor={ids.slack} className="text-sm font-medium">
                  Also send it to me on Slack
                </label>
                <p id={`${ids.slack}-hint`} className="m-0 text-xs text-muted">
                  {!slackAvailable
                    ? "Slack is not connected, so it can only go to your inbox."
                    : slackAlways
                      ? "Every reminder of yours goes to you on Slack; turn that off on this page."
                      : "A direct message from the bot, to the Slack account with your email."}
                </p>
              </div>
            </div>
          ) : null}
          {error ? (
            <p className="m-0 text-sm text-err" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Close
            </Button>
            <Button type="submit" data-testid="reminder-save" disabled={saving || problem !== ""} title={problem || undefined}>
              {saving ? "Saving…" : moving ? (repeats || moving.schedule ? "Save changes" : "Move reminder") : "Set reminder"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
