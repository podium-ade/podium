import { useId, useState } from "react";
import { AlarmClock, CalendarClock, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { timestampDate, timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { Reminder } from "../../gen/podium/agent/v1/agent_pb";
import { agent, errorMessage, isAgentUnreachable } from "../../lib/client";
import { browserZone } from "../../lib/routines";
import {
  pending,
  quickTimes,
  remindersKey,
  statusText,
  untilText,
  wallTime,
  whenText,
  whereText,
  zonedInstant,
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
import { ConductorDown } from "./ConductorDown";
import { TimezonePicker } from "./TimezonePicker";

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
  const [creating, setCreating] = useState(false);
  const [moving, setMoving] = useState<Reminder | null>(null);

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: remindersKey });
  };
  const cancel = useMutation({
    mutationFn: (r: Reminder) => agent.cancelReminder({ id: r.id }),
    onSuccess: async () => {
      await refresh();
      toast("Reminder cancelled.", "ok");
    },
    onError: (err) => toast(errorMessage(err)),
  });

  const reminders = list.data?.reminders ?? [];
  const waiting = reminders.filter(pending);
  const done = reminders.filter((r) => !pending(r));
  const unreachable = list.isError && isAgentUnreachable(list.error);

  return (
    <PageFrame
      title="Reminders"
      lead="Things you asked to be told once. Ask an assistant in any chat, Slack thread or Linear issue (“remind me tomorrow at 9 to check the release”) and it is said there; or set one here for your inbox."
      actions={
        <Button size="sm" data-testid="reminders-new" onClick={() => setCreating(true)}>
          <Plus />
          New reminder
        </Button>
      }
    >
      {unreachable ? (
        <ConductorDown what="Reminders could not be read" onRetry={() => void list.refetch()} retrying={list.isFetching} />
      ) : null}
      {list.isError && !unreachable ? (
        <Empty icon={AlarmClock} title="Could not read reminders" hint={errorMessage(list.error)} />
      ) : null}
      {list.isPending ? (
        <div className="space-y-px overflow-hidden rounded-lg border border-border">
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
        <div className="space-y-6">
          <section aria-label="Coming up" className="space-y-2">
            <h2 className="text-2xs font-medium tracking-wider text-faint uppercase">Coming up</h2>
            {waiting.length === 0 ? (
              <p className="text-sm text-muted" data-testid="reminders-none-waiting">
                Nothing waiting.
              </p>
            ) : (
              <ul className="m-0 list-none divide-y divide-border overflow-hidden rounded-lg border border-border bg-panel p-0">
                {waiting.map((r) => (
                  <ReminderRow
                    key={r.id}
                    reminder={r}
                    busy={cancel.isPending && cancel.variables?.id === r.id}
                    onMove={() => setMoving(r)}
                    onCancel={() => cancel.mutate(r)}
                  />
                ))}
              </ul>
            )}
          </section>
          {done.length > 0 ? (
            <section aria-label="Earlier" className="space-y-2">
              <h2 className="text-2xs font-medium tracking-wider text-faint uppercase">Earlier</h2>
              <ul className="m-0 list-none divide-y divide-border overflow-hidden rounded-lg border border-border bg-panel p-0">
                {done.map((r) => (
                  <ReminderRow key={r.id} reminder={r} busy={false} />
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      ) : null}

      {creating ? (
        <ReminderDialog
          slackAvailable={list.data?.slackDmAvailable ?? false}
          onClose={() => setCreating(false)}
          onSave={async ({ note, due, timezone, slackDm }) => {
            const res = await agent.createReminder({
              note,
              dueAt: timestampFromDate(due),
              timezone,
              slackDm,
            });
            setCreating(false);
            await refresh();
            toast(`Reminder set for ${whenText(res.reminder?.dueAt, timezone)}.`, "ok");
          }}
        />
      ) : null}

      {moving ? (
        <ReminderDialog
          moving={moving}
          slackAvailable={false}
          onClose={() => setMoving(null)}
          onSave={async ({ due, timezone }) => {
            const res = await agent.rescheduleReminder({ id: moving.id, dueAt: timestampFromDate(due), timezone });
            setMoving(null);
            await refresh();
            toast(`Reminder moved to ${whenText(res.reminder?.dueAt, timezone)}.`, "ok");
          }}
        />
      ) : null}
    </PageFrame>
  );
}

function ReminderRow({
  reminder: r,
  busy,
  onMove,
  onCancel,
}: {
  reminder: Reminder;
  busy: boolean;
  onMove?: () => void;
  onCancel?: () => void;
}) {
  const waiting = pending(r);
  const failed = r.status === "failed";
  return (
    <li
      data-testid="reminder-row"
      data-status={r.status}
      className="grid gap-x-6 gap-y-2 px-4 py-3.5 sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center"
    >
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <p className="m-0 min-w-0 text-base font-semibold break-words text-fg whitespace-pre-wrap">{r.note}</p>
          {r.mode === "followup" ? <Badge tone="run" dot={false}>follow-up</Badge> : null}
          {!waiting ? (
            <Badge tone={failed ? "warn" : r.status === "fired" ? "ok" : "idle"}>{r.status}</Badge>
          ) : null}
        </div>
        <p className="m-0 text-sm text-muted">
          <span title={r.dueAt ? timestampDate(r.dueAt).toLocaleString() : undefined}>{whenText(r.dueAt, r.timezone)}</span>
          {waiting ? <span className="text-faint"> · {untilText(r.dueAt)}</span> : null}
          <span className="text-faint"> · </span>
          {r.chatId ? (
            <Link to={`/agent/chat/${r.chatId}`} className="underline-offset-4 hover:underline">
              {whereText(r)}
            </Link>
          ) : (
            <span>{whereText(r)}</span>
          )}
        </p>
        {!waiting ? (
          <p className={failed ? "m-0 text-xs text-warn" : "m-0 text-xs text-faint"} data-testid="reminder-status">
            {statusText(r)}
          </p>
        ) : null}
      </div>
      {waiting ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={`Actions for the reminder “${r.note}”`} disabled={busy}>
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onMove}>
              <CalendarClock />
              Move
            </DropdownMenuItem>
            <DropdownMenuItem variant="danger" onSelect={onCancel}>
              <Trash2 />
              Cancel reminder
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
  );
}

type ReminderDraft = { note: string; due: Date; timezone: string; slackDm: boolean };

/**
 * ReminderDialog sets a reminder for the inbox, or, given moving, moves one to a new time. The
 * time is a wall-clock time read in the chosen timezone.
 */
function ReminderDialog({
  moving,
  slackAvailable,
  onClose,
  onSave,
}: {
  moving?: Reminder;
  slackAvailable: boolean;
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
  const [slackDm, setSlackDm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const due = zonedInstant(wall, timezone);
  const problem = !moving && note.trim() === "" ? "Say what to remind you of." : due === null ? "Choose a date and time." : "";

  const save = async () => {
    if (problem || !due) return;
    setSaving(true);
    setError("");
    try {
      await onSave({ note: note.trim(), due, timezone, slackDm });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{moving ? "Move reminder" : "New reminder"}</DialogTitle>
          <DialogDescription>
            {moving
              ? whereText(moving) + ". It fires once, at the new time."
              : "It goes to your inbox at that time. To have it said in a conversation, ask an assistant there instead."}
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
          <div className="grid gap-1.5">
            <label htmlFor={ids.zone} className="text-sm font-medium">
              Timezone
            </label>
            <TimezonePicker id={ids.zone} data-testid="reminder-timezone" value={timezone} onChange={setTimezone} />
            {due ? (
              <p className="m-0 text-xs text-muted" data-testid="reminder-due">
                {untilText(timestampFromDate(due), opened.getTime()).replace(/^in /, "In ")}.
              </p>
            ) : null}
          </div>
          {!moving ? (
            <div className="grid grid-cols-[42px_minmax(0,1fr)] items-start gap-x-3">
              <Switch
                id={ids.slack}
                data-testid="reminder-slack"
                checked={slackDm && slackAvailable}
                disabled={!slackAvailable}
                onCheckedChange={setSlackDm}
                aria-describedby={`${ids.slack}-hint`}
              />
              <div className="grid gap-0.5">
                <label htmlFor={ids.slack} className="text-sm font-medium">
                  Also send it to me on Slack
                </label>
                <p id={`${ids.slack}-hint`} className="m-0 text-xs text-muted">
                  {slackAvailable
                    ? "A direct message from the bot, to the Slack account with your email."
                    : "Slack is not connected, so it can only go to your inbox."}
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
              {saving ? "Saving…" : moving ? "Move reminder" : "Set reminder"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
