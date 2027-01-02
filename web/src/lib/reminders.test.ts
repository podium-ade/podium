import { describe, expect, it } from "vitest";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { Reminder } from "../gen/podium/agent/v1/agent_pb";
import { agenda, clockText, dayText, quickTimes, repeatText, soon, statusText, untilText, wallTime, whenText, whereText, zoneName, zonedInstant } from "./reminders";

describe("zonedInstant", () => {
  it("reads a wall-clock time in its timezone, across daylight saving", () => {
    expect(zonedInstant("2026-12-22T09:00", "America/Toronto")?.toISOString()).toBe("2026-12-22T14:00:00.000Z");
    expect(zonedInstant("2026-07-01T09:00", "America/Toronto")?.toISOString()).toBe("2026-07-01T13:00:00.000Z");
    expect(zonedInstant("2026-12-22T09:00", "Asia/Kolkata")?.toISOString()).toBe("2026-12-22T03:30:00.000Z");
    expect(zonedInstant("2026-12-22T09:00", "UTC")?.toISOString()).toBe("2026-12-22T09:00:00.000Z");
  });

  it("is null for text that is not a time, or a zone that is not one", () => {
    expect(zonedInstant("", "UTC")).toBeNull();
    expect(zonedInstant("tomorrow", "UTC")).toBeNull();
    expect(zonedInstant("2026-12-22T09:00", "Mars/Olympus")).toBeNull();
  });

  it("round-trips with wallTime", () => {
    const d = new Date("2026-03-08T15:30:00Z");
    for (const tz of ["America/Toronto", "Europe/Madrid", "Australia/Adelaide", "UTC"]) {
      expect(zonedInstant(wallTime(d, tz), tz)?.toISOString()).toBe(d.toISOString());
    }
  });
});

describe("what a reminder says about itself", () => {
  const at = timestampFromDate(new Date("2026-12-22T14:00:00Z"));

  it("says its time in its own timezone", () => {
    expect(whenText(at, "America/Toronto")).toBe("Tue 22 Dec, 09:00 EST");
    expect(whenText(at, "not/a zone")).toBe("Tue 22 Dec, 14:00 UTC");
    expect(whenText(undefined, "UTC")).toBe("");
  });

  it("says how far off it is", () => {
    const now = Date.parse("2026-12-22T11:00:00Z");
    expect(untilText(at, now)).toBe("in 3 hours");
    expect(untilText(at, Date.parse("2026-12-22T13:59:30Z"))).toBe("in under a minute");
    expect(untilText(at, Date.parse("2026-12-25T14:00:00Z"))).toBe("3 days ago");
  });

  it("says where it is said", () => {
    expect(whereText({ chatId: "", chatTitle: "", sourceKind: "", slackDm: false })).toBe("Inbox");
    expect(whereText({ chatId: "", chatTitle: "", sourceKind: "", slackDm: true })).toBe("Inbox and Slack");
    expect(whereText({ chatId: "c", chatTitle: "Release", sourceKind: "chat", slackDm: false })).toBe("In “Release”");
    expect(whereText({ chatId: "c", chatTitle: "", sourceKind: "slack", slackDm: false })).toBe("In “a conversation” (Slack)");
  });

  it("says what became of one that is over", () => {
    expect(statusText({ status: "fired", failure: "" })).toBe("Fired");
    expect(statusText({ status: "failed", failure: "its conversation was busy for a day" })).toBe(
      "Not said · its conversation was busy for a day",
    );
    expect(statusText({ status: "cancelled", failure: "" })).toBe("Cancelled");
  });
});

describe("quickTimes", () => {
  it("offers an hour from now, this evening while it is ahead, and tomorrow morning", () => {
    const morning = new Date("2026-12-22T14:00:00Z"); // 09:00 in Toronto
    expect(quickTimes(morning, "America/Toronto")).toEqual([
      { label: "In 1 hour", wall: "2026-12-22T10:00" },
      { label: "This evening", wall: "2026-12-22T17:00" },
      { label: "Tomorrow 9:00", wall: "2026-12-23T09:00" },
    ]);
    const late = new Date("2026-12-23T02:00:00Z"); // 21:00 in Toronto
    expect(quickTimes(late, "America/Toronto").map((q) => q.label)).toEqual(["In 1 hour", "Tomorrow 9:00"]);
  });
});

describe("the agenda", () => {
  const make = (id: string, iso: string) =>
    ({ id, status: "pending", dueAt: timestampFromDate(new Date(iso)) }) as unknown as Reminder;
  const now = new Date("2026-12-27T18:00:00Z"); // 10:00 in Vancouver

  it("puts each under the day it comes due where the viewer is, soonest first", () => {
    const days = agenda(
      [
        make("later", "2026-12-30T20:00:00Z"),
        make("tonight", "2026-12-28T06:30:00Z"), // 22:30 on the 27th in Vancouver
        make("soon", "2026-12-27T18:25:00Z"),
        make("tomorrow", "2026-12-28T17:00:00Z"),
      ],
      now,
      "America/Vancouver",
    );
    expect(days.map((d) => [d.title, d.date, d.reminders.map((r) => r.id)])).toEqual([
      ["Today", "Sun 27 Dec", ["soon", "tonight"]],
      ["Tomorrow", "Mon 28 Dec", ["tomorrow"]],
      ["Wed 30 Dec", "", ["later"]],
    ]);
  });

  it("keeps one that is late under today", () => {
    const days = agenda([make("late", "2026-12-26T18:00:00Z")], now, "America/Vancouver");
    expect(days.map((d) => d.title)).toEqual(["Today"]);
  });

  it("tells the time and the zone as people say them", () => {
    const d = new Date("2026-12-27T14:05:00Z");
    expect(clockText(d, "America/Toronto")).toBe("09:05");
    expect(zoneName(d, "America/Toronto")).toBe("EST");
    expect(dayText(d, "Asia/Tokyo")).toBe("Sun 27 Dec");
  });

  it("calls one soon within the hour, or late", () => {
    const at = (iso: string) => timestampFromDate(new Date(iso));
    expect(soon(at("2026-12-27T18:59:00Z"), now.getTime())).toBe(true);
    expect(soon(at("2026-12-27T17:00:00Z"), now.getTime())).toBe(true);
    expect(soon(at("2026-12-27T19:01:00Z"), now.getTime())).toBe(false);
  });
});

describe("repeatText", () => {
  it("says a schedule the way the builder does, and any other as it is", () => {
    expect(repeatText({ schedule: "" })).toBe("");
    expect(repeatText({ schedule: "0 9 * * 1,3,5" })).toBe("Mon, Wed and Fri at 09:00");
    expect(repeatText({ schedule: "0 9 1 1 *" })).toBe("On 0 9 1 1 *");
  });
});
