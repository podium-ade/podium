import { timestampDate, type Timestamp } from "@bufbuild/protobuf/wkt";
import type { Reminder, Routine, RoutineRun } from "../gen/podium/agent/v1/agent_pb";
import type { Viewer } from "./identity";
import { ago, type AppNotification, type NotificationKind } from "./notifications";
import { can } from "./rbac";
import { clockText, dayText, repeatText, soon, untilText, wallTime, whereText } from "./reminders";
import { onEvents, routinePath, runsText, waitingText } from "./routines";

/**
 * Home is the first screen: one box to start something, and beside it what is waiting on the
 * viewer, what is coming, and what their routines did. Everything here is derived from lists
 * other screens already read, so Home never says something the Reminders, Routines or inbox
 * page would not.
 */

/** greeting is the time of day as somebody says it: morning until noon, afternoon until six. */
export function greeting(now: Date): string {
  const h = now.getHours();
  if (h < 5) return "Good evening";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

/** firstName is what to call a signed-in person: the first word of their name, never a login. */
export function firstName(displayName: string | undefined): string {
  const name = (displayName ?? "").trim();
  if (name === "" || name.includes("@")) return "";
  return name.split(/\s+/)[0] ?? "";
}

/** todayText is the date as the top of a day's page says it: "Tuesday 24 November". */
export function todayText(now: Date): string {
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" }).format(now);
}

// ---------------------------------------------------------------------------------------------
// Starters

export type StarterIcon = "bug" | "review" | "tasks" | "routine" | "reminder" | "playbooks";

/**
 * Starter is one thing the box can begin. Picking it writes `text` into the box and leaves the
 * caret after it: a starter that ends with a space is the start of a sentence the person
 * finishes, and one that does not is a whole question they can still edit. Nothing is sent.
 */
export type Starter = { id: string; label: string; text: string; icon: StarterIcon };

/** startersFor is what this viewer's roles let them begin from Home, most common first. */
export function startersFor(who: Viewer | undefined): Starter[] {
  const out: Starter[] = [
    { id: "bug", label: "Fix a bug", text: "Fix this bug: ", icon: "bug" },
    { id: "review", label: "Review a pull request", text: "Review this pull request: ", icon: "review" },
  ];
  if (can(who, "tasks", "view")) {
    out.push({ id: "tasks", label: "Ask about a task", text: "Why did my last task fail?", icon: "tasks" });
  }
  if (can(who, "routines", "edit")) {
    out.push({ id: "routine", label: "Set up a routine", text: "Set up a routine that ", icon: "routine" });
  }
  // Making a reminder is an edit of the routines area (auth/rbac.go), whoever's hands do it.
  if (can(who, "routines", "edit")) {
    out.push({ id: "reminder", label: "Remind me", text: "Remind me tomorrow at 9 to ", icon: "reminder" });
  } else {
    out.push({ id: "playbooks", label: "See what you can run", text: "Which playbooks can you run?", icon: "playbooks" });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Needs you

export type NeedKind = NotificationKind | "other";

/** Need is one open thing waiting on the viewer, as a row on Home. */
export type Need = {
  id: string;
  kind: NeedKind;
  /** title is what it is about, in the words it was said in where there are any. */
  title: string;
  /** detail is where it came from and how long ago. */
  detail: string;
  /** href is where the row goes. Every row goes somewhere. */
  href: string;
  /** dismissId is the conductor's inbox row a reminder is: the row can be closed from Home. */
  dismissId?: string;
};

function kindOf(row: AppNotification): NeedKind {
  if (row.kind) return row.kind;
  // A row recorded before rows said their kind.
  if (row.dismissId) return "reminder";
  if (row.reply) return "question";
  if (row.key.startsWith("provider-")) return "model";
  if (row.key.startsWith("chat-reply:")) return "reply";
  return "other";
}

/**
 * needsYou is the open notifications that ask something of the viewer, the ones they can act
 * on first and the newest first within each. A reply in a chat is not among them: the chat
 * list marks those unread, and Home would only repeat it.
 */
export function needsYou(
  rows: readonly AppNotification[],
  now = Date.now(),
  limit = 4,
): { shown: Need[]; total: number } {
  const rank = (row: AppNotification) => (row.level === "standard" ? 1 : 0);
  const open = rows
    .filter((row) => row.resolvedAt == null && kindOf(row) !== "reply")
    .sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt);
  const shown = open.slice(0, limit).map((row): Need => {
    const kind = kindOf(row);
    const when = ago(row.createdAt, now);
    // A reminder and a question have their own words in the body: those are the row. What
    // the inbox titles them with says where they came from, which is the line under it.
    const spoken = (kind === "reminder" || kind === "question") && row.body.trim() !== "";
    const said = kind === "routine" ? row.body : kind === "review" ? row.body.replace(/\.$/, "") : "";
    return {
      id: row.id,
      kind,
      title: spoken ? row.body : row.title,
      detail: spoken ? `${row.title} · ${when}` : said ? `${said} · ${when}` : when,
      href: row.href || (kind === "reminder" ? "/agent/reminders" : "/notifications"),
      ...(row.dismissId ? { dismissId: row.dismissId } : {}),
    };
  });
  return { shown, total: open.length };
}

// ---------------------------------------------------------------------------------------------
// Coming up

/** Upcoming is one thing that will happen at a time: a reminder of the viewer's, or a routine's next run. */
export type Upcoming = {
  key: string;
  kind: "reminder" | "routine";
  at: number;
  /** clock is the time of day it happens, in the viewer's timezone: "11:15". */
  clock: string;
  title: string;
  /** where says where a reminder is said, or how often a routine runs. */
  where: string;
  /** repeats is what a reminder repeats on, "" for one that is said once. */
  repeats: string;
  href: string;
  /** followUp is a reminder the assistant acts on, not only says. */
  followUp: boolean;
  /** soon is within the hour, or already late. */
  soon: boolean;
  /** until is how far off it is: "in 30 minutes". */
  until: string;
};

export type UpcomingDay = { key: string; title: string; date: string; items: Upcoming[] };

/** inZone is a schedule in words, with its timezone when that is not the viewer's. */
const inZone = (text: string, zone: string, tz: string) => (text && zone && zone !== tz ? `${text} · ${zone}` : text);

/**
 * comingUp is the viewer's waiting reminders and their routines' next runs on one agenda, by
 * day as the viewer counts days, soonest first. A late reminder sits under today. A routine
 * that runs on events has no next run and is not here; neither is a paused one.
 */
export function comingUp(
  reminders: readonly Reminder[],
  routines: readonly Routine[],
  now: Date,
  tz: string,
  limit = 5,
): { days: UpcomingDay[]; more: number; moreHref: string } {
  const nowMs = now.getTime();
  const items: Upcoming[] = [];
  for (const r of reminders) {
    if (r.status !== "pending" || !r.dueAt) continue;
    const at = timestampDate(r.dueAt);
    items.push({
      key: `reminder:${r.id}`,
      kind: "reminder",
      at: at.getTime(),
      clock: clockText(at, tz),
      title: r.note,
      where: whereText(r),
      repeats: inZone(repeatText(r), r.timezone, tz),
      href: r.chatId ? `/agent/chat/${r.chatId}` : "/agent/reminders",
      followUp: r.mode === "followup",
      soon: soon(r.dueAt, nowMs),
      until: untilText(r.dueAt, nowMs),
    });
  }
  for (const r of routines) {
    if (!r.enabled || onEvents(r) || !r.nextRunAt) continue;
    const at = timestampDate(r.nextRunAt);
    if (at.getTime() < nowMs) continue;
    items.push({
      key: `routine:${r.id}`,
      kind: "routine",
      at: at.getTime(),
      clock: clockText(at, tz),
      title: r.name,
      // The schedule is in the routine's own timezone and the clock is in the viewer's: where
      // the two differ, the row says so, or "10:00" sits beside "at 08:00" with no reason.
      where: inZone(runsText(r), r.timezone, tz),
      repeats: "",
      href: routinePath(r),
      followUp: false,
      soon: soon(r.nextRunAt, nowMs),
      until: untilText(r.nextRunAt, nowMs),
    });
  }
  items.sort((a, b) => a.at - b.at);
  const shown = items.slice(0, limit);

  const today = wallTime(now, tz).slice(0, 10);
  const tomorrow = wallTime(new Date(nowMs + 86_400_000), tz).slice(0, 10);
  const days = new Map<string, UpcomingDay>();
  for (const item of shown) {
    const at = new Date(item.at);
    let key = wallTime(at, tz).slice(0, 10);
    if (key < today) key = today;
    let day = days.get(key);
    if (!day) {
      const date = key === today ? dayText(now, tz) : dayText(at, tz);
      const title = key === today ? "Today" : key === tomorrow ? "Tomorrow" : date;
      day = { key, title, date: title === date ? "" : date, items: [] };
      days.set(key, day);
    }
    day.items.push(item);
  }
  // The rest is read where it lives: on Routines when every one of them is a routine's run.
  const rest = items.slice(limit);
  const moreHref = rest.length > 0 && rest.every((i) => i.kind === "routine") ? "/agent/routines" : "/agent/reminders";
  return { days: [...days.values()], more: rest.length, moreHref };
}

// ---------------------------------------------------------------------------------------------
// Routine outcomes

export type OutcomeStatus = "running" | "done" | "failed";

/** Outcome is what one run came to: one row of the card. */
export type Outcome = {
  id: string;
  /** title is what the run was about, a pull request or a ticket, or else the routine's name. */
  title: string;
  /** routine is the routine's name, when the title is not it. */
  routine: string;
  status: OutcomeStatus;
  /** at is when that run ended, undefined while it is going. */
  at?: number;
  /** summary is the line the run reported, or the start of its answer. */
  summary: string;
  href: string;
  /** trigger is what sets the routine off, for the mark beside the title. */
  trigger: string;
};

const OUTCOMES = 5;
/** PER_ROUTINE keeps one busy routine from pushing every other one off the card. */
const PER_ROUTINE = 3;
/** OUTCOME_ROUTINES is how many routines' runs are read for the card. */
export const OUTCOME_ROUTINES = 6;

/** bySubject is a routine that runs in the conversation of what it is about: each of its runs
 *  has a subject, and an outcome, of its own. */
const bySubject = (r: Routine) => r.chatMode === "subject";

const outcomeStatus = (status: string): OutcomeStatus | undefined =>
  status === "running" || status === "done" || status === "failed" ? status : undefined;

const millis = (ts?: Timestamp) => (ts ? timestampDate(ts).getTime() : 0);

/**
 * outcomeRoutines is the routines whose runs are worth reading for the card, the running ones
 * first and then the latest to run. One that last found nothing to do is not, unless its runs
 * are each about something else: a quiet look at one pull request does not undo what it said
 * of another.
 */
export function outcomeRoutines(routines: readonly Routine[]): Routine[] {
  return routines
    .filter((r) => r.running || outcomeStatus(r.lastRunStatus) || (bySubject(r) && r.lastRunStatus !== ""))
    .sort(
      (a, b) =>
        Number(b.running || b.lastRunStatus === "running") - Number(a.running || a.lastRunStatus === "running") ||
        millis(b.lastRunAt) - millis(a.lastRunAt),
    );
}

/**
 * routineOutcomes is what the routines' runs came to, the running ones first and then the most
 * recent. `runs` is each routine's latest runs, newest first, by routine id. A routine with a
 * chat of its own has one row, its latest run; one that runs in each pull request's or ticket's
 * conversation has a row for each of the last few. Runs that found nothing to do are counted,
 * not listed: a row each would bury the ones worth reading.
 */
export function routineOutcomes(
  routines: readonly Routine[],
  runs: Readonly<Record<string, readonly RoutineRun[] | undefined>>,
): { shown: Outcome[]; more: number; quiet: number; waiting: { name: string; text: string }[] } {
  const rows = outcomeRoutines(routines).flatMap((r) => {
    const mine = outcomesOf(r, runs[r.id] ?? []);
    return mine.map((o) => ({ routineId: r.id, o }));
  });
  rows.sort(
    (a, b) =>
      Number(b.o.status === "running") - Number(a.o.status === "running") || (b.o.at ?? 0) - (a.o.at ?? 0),
  );
  const top = rows.slice(0, OUTCOMES);
  const onCard = new Set(top.map((x) => x.routineId));
  const said = new Set(rows.map((x) => x.routineId));
  return {
    shown: top.map((x) => x.o),
    more: [...said].filter((id) => !onCard.has(id)).length,
    quiet: routines.filter((r) => !r.running && r.lastRunStatus === "idle" && !said.has(r.id)).length,
    waiting: routines
      .filter((r) => r.enabled && onEvents(r) && r.pendingEvents > 0)
      .map((r) => ({ name: r.name, text: waitingText(r.pendingEvents) })),
  };
}

function outcomesOf(r: Routine, runs: readonly RoutineRun[]): Outcome[] {
  const seen = new Set<string>();
  const out: Outcome[] = [];
  for (const run of runs) {
    const status = outcomeStatus(run.status);
    // The latest in each conversation: a second review of a pull request replaces the first.
    if (!status || seen.has(run.chatId)) continue;
    seen.add(run.chatId);
    const about = run.chatId !== "" && run.chatTitle !== "";
    out.push({
      id: run.id,
      title: about ? run.chatTitle : r.name,
      routine: about ? r.name : "",
      status,
      ...(status === "running" ? {} : { at: millis(run.finishedAt ?? run.createdAt) }),
      summary: run.summary,
      href: run.chatId ? `/agent/chat/${run.chatId}` : routinePath(r),
      trigger: r.trigger,
    });
    if (out.length === (bySubject(r) ? PER_ROUTINE : 1)) return out;
  }
  if (out.length > 0) return out;
  // Its runs are not in hand: what the routine's own row says of the latest stands for them.
  const status = r.running ? "running" : outcomeStatus(r.lastRunStatus);
  if (!status) return [];
  return [
    {
      id: r.id,
      title: r.name,
      routine: "",
      status,
      ...(status === "running" ? {} : { at: millis(r.lastRunAt) }),
      summary: "",
      href: routinePath(r),
      trigger: r.trigger,
    },
  ];
}

/** clockOrDay is when a finished run was, short: its time today, else its day. */
export function clockOrDay(at: number, now: Date, tz: string): string {
  const d = new Date(at);
  const sameDay = wallTime(d, tz).slice(0, 10) === wallTime(now, tz).slice(0, 10);
  return sameDay ? clockText(d, tz) : dayText(d, tz);
}
