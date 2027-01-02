import { timestampDate, type Timestamp } from "@bufbuild/protobuf/wkt";
import type { Reminder } from "../gen/podium/agent/v1/agent_pb";
import { describe, fromCron } from "./schedule";

/** remindersKey is the viewer's reminders, all of them, as the Reminders page reads them. */
export const remindersKey = ["agent", "reminders"] as const;

/** chatRemindersKey is the viewer's reminders waiting in one chat. */
export const chatRemindersKey = (chatId: string) => ["agent", "reminders", "chat", chatId] as const;

/** pending is whether a reminder has yet to fire. */
export const pending = (r: Pick<Reminder, "status">) => r.status === "pending";

/** repeatText is what a reminder repeats on, in words ("Every day at 09:00"), or "" for once. */
export function repeatText(r: Pick<Reminder, "schedule">): string {
  if (!r.schedule) return "";
  const read = fromCron(r.schedule);
  return read ? describe(read) : `On ${r.schedule}`;
}

/** zoneOffsetMs is how far tz is ahead of UTC at the instant ms. */
function zoneOffsetMs(ms: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUTC - Math.floor(ms / 1000) * 1000;
}

/**
 * zonedInstant is the moment a wall-clock time ("2026-12-22T09:00", as a datetime-local input
 * gives it) names in the IANA timezone tz. Null for text that is not one.
 */
export function zonedInstant(wall: string, tz: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(wall.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const guess = Date.UTC(y!, mo! - 1, d!, h!, mi!);
  try {
    // Twice: the offset at the guess can differ from the one at the answer across a change.
    const first = guess - zoneOffsetMs(guess, tz);
    return new Date(guess - zoneOffsetMs(first, tz));
  } catch {
    return null;
  }
}

/** wallTime is the instant d as a datetime-local input shows it in tz: "2026-12-22T09:00". */
export function wallTime(d: Date, tz: string): string {
  const shifted = new Date(d.getTime() + zoneOffsetMs(d.getTime(), tz));
  return shifted.toISOString().slice(0, 16);
}

/** whenText is a reminder's time as its owner reads it, in its own timezone: "Tue 22 Dec, 09:00 EST". */
export function whenText(ts: Timestamp | undefined, tz: string): string {
  if (!ts) return "";
  const d = timestampDate(ts);
  const say = (zone: string) => {
    const date = new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: zone,
    }).format(d);
    // US English names a zone the way people say it ("EST", "PST"); British English says
    // "GMT-5" for anywhere it has no abbreviation of its own.
    const name =
      new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "short" })
        .formatToParts(d)
        .find((p) => p.type === "timeZoneName")?.value ?? zone;
    return `${date} ${name}`;
  };
  try {
    return say(tz || "UTC");
  } catch {
    return say("UTC");
  }
}

/** untilText says how far off a moment is, roughly: "in 3 hours", "2 days ago". */
export function untilText(ts: Timestamp | undefined, now = Date.now()): string {
  if (!ts) return "";
  const ms = timestampDate(ts).getTime() - now;
  const past = ms < 0;
  const abs = Math.abs(ms);
  const unit = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  let s: string;
  if (abs < 60_000) return past ? "just now" : "in under a minute";
  if (abs < 3_600_000) s = unit(Math.round(abs / 60_000), "minute");
  else if (abs < 48 * 3_600_000) s = unit(Math.round(abs / 3_600_000), "hour");
  else s = unit(Math.round(abs / 86_400_000), "day");
  return past ? `${s} ago` : `in ${s}`;
}

/** whereText says where a reminder is said: its conversation, or the inbox (and Slack). */
export function whereText(r: Pick<Reminder, "chatId" | "chatTitle" | "sourceKind" | "slackDm">): string {
  if (!r.chatId) return r.slackDm ? "Inbox and Slack" : "Inbox";
  const surface = r.sourceKind === "slack" ? " (Slack)" : r.sourceKind === "linear" ? " (Linear)" : "";
  return `In “${r.chatTitle || "a conversation"}”${surface}`;
}

/** statusText is what became of a reminder that is over. */
export function statusText(r: Pick<Reminder, "status" | "failure">): string {
  switch (r.status) {
    case "fired":
      return r.failure ? `Fired · ${r.failure}` : "Fired";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return r.failure ? `Not said · ${r.failure}` : "Not said";
    default:
      return "";
  }
}

/** quickTimes are the times the new-reminder form offers with one click, from now in tz. */
export function quickTimes(now: Date, tz: string): { label: string; wall: string }[] {
  const inAnHour = wallTime(new Date(now.getTime() + 3_600_000), tz);
  const today = wallTime(now, tz).slice(0, 10);
  const tomorrow = wallTime(new Date(now.getTime() + 86_400_000), tz).slice(0, 10);
  const out = [{ label: "In 1 hour", wall: inAnHour }];
  const thisEvening = `${today}T17:00`;
  if (thisEvening > wallTime(now, tz)) out.push({ label: "This evening", wall: thisEvening });
  out.push({ label: "Tomorrow 9:00", wall: `${tomorrow}T09:00` });
  return out;
}

/** zoneName is how people say tz at the instant d: "EST", "PST", "UTC". */
export function zoneName(d: Date, tz: string): string {
  try {
    return (
      new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
        .formatToParts(d)
        .find((p) => p.type === "timeZoneName")?.value ?? tz
    );
  } catch {
    return tz;
  }
}

/** clockText is the time of day of d in tz, on the 24-hour clock: "09:05". */
export function clockText(d: Date, tz: string): string {
  return wallTime(d, tz).slice(11, 16);
}

/** dayText is the date of d in tz as a day's heading names it: "Wed 30 Dec". */
export function dayText(d: Date, tz: string): string {
  const [y, m, day] = wallTime(d, tz).slice(0, 10).split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(Date.UTC(y!, m! - 1, day!)),
  );
}

/** Day is one day of the agenda: its reminders, in the order they come due. */
export type Day = { key: string; title: string; date: string; reminders: Reminder[] };

/**
 * agenda puts waiting reminders under the day each comes due, as the viewer counts days (in
 * tz, where they are): "Today", "Tomorrow", then the date. Soonest first, overdue under today.
 */
export function agenda(reminders: Reminder[], now: Date, tz: string): Day[] {
  const today = wallTime(now, tz).slice(0, 10);
  const tomorrow = wallTime(new Date(now.getTime() + 86_400_000), tz).slice(0, 10);
  const due = (r: Reminder) => (r.dueAt ? timestampDate(r.dueAt).getTime() : 0);
  const days = new Map<string, Day>();
  for (const r of [...reminders].sort((a, b) => due(a) - due(b))) {
    const at = new Date(due(r));
    let key = wallTime(at, tz).slice(0, 10);
    if (key < today) key = today;
    let day = days.get(key);
    if (!day) {
      const date = key === today ? dayText(now, tz) : dayText(at, tz);
      const title = key === today ? "Today" : key === tomorrow ? "Tomorrow" : date;
      day = { key, title, date: title === date ? "" : date, reminders: [] };
      days.set(key, day);
    }
    day.reminders.push(r);
  }
  return [...days.values()];
}

/** soon is whether a waiting reminder comes due within the hour, or is already late. */
export function soon(ts: Timestamp | undefined, now = Date.now()): boolean {
  return !!ts && timestampDate(ts).getTime() - now < 3_600_000;
}
