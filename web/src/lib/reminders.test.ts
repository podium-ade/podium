import { describe, expect, it } from "vitest";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { quickTimes, statusText, untilText, wallTime, whenText, whereText, zonedInstant } from "./reminders";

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
