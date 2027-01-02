import { describe, expect, it } from "vitest";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ReminderSchema, RoutineRunSchema, RoutineSchema } from "../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import {
  clockOrDay,
  comingUp,
  firstName,
  greeting,
  needsYou,
  routineOutcomes,
  startersFor,
  todayText,
} from "./home";
import type { Viewer } from "./identity";
import type { AppNotification } from "./notifications";

const NOW = new Date("2026-11-24T15:45:00Z");
const at = (iso: string) => timestampFromDate(new Date(iso));

function reminder(over: MessageInitShape<typeof ReminderSchema> = {}) {
  return create(ReminderSchema, {
    id: "rmd_1",
    note: "Check that the tax fix reached production",
    mode: "nudge",
    dueAt: at("2026-11-24T16:15:00Z"),
    timezone: "UTC",
    chatId: "chat_1",
    chatTitle: "Checkout tests failing on dev",
    sourceKind: "chat",
    status: "pending",
    ...over,
  });
}

function routine(over: MessageInitShape<typeof RoutineSchema> = {}) {
  return create(RoutineSchema, {
    id: "rtn_1",
    name: "Lunch-hour support summary",
    scheduleText: "every weekday at 12:00",
    trigger: "schedule",
    enabled: true,
    chatId: "chat_rtn_1",
    ...over,
  });
}

function row(over: Partial<AppNotification> = {}): AppNotification {
  return {
    id: "n1",
    key: "inbox:1",
    level: "alert",
    title: "Reminder · “Supplier price list import”",
    body: "Check the new price list imported cleanly",
    href: "/agent/chat/chat_9",
    action: "Open conversation",
    createdAt: NOW.getTime() - 5 * 60_000,
    ...over,
  };
}

function viewer(partial: Partial<Viewer> = {}): Viewer {
  return {
    login: "sam@fernhill.invalid",
    displayName: "Sam Rivera",
    kind: IdentityKind.USER,
    agentEnabled: true,
    serverVersion: "dev",
    roles: ["member"],
    claimed: true,
    hostedDomain: "fernhill.invalid",
    canClaim: false,
    googleAuthEnabled: true,
    claimDomain: "fernhill.invalid",
    pictureUrl: "",
    ...partial,
  };
}

describe("greeting and names", () => {
  it("says the time of day", () => {
    expect(greeting(new Date(2026, 10, 24, 8))).toBe("Good morning");
    expect(greeting(new Date(2026, 10, 24, 13))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 10, 24, 19))).toBe("Good evening");
    expect(greeting(new Date(2026, 10, 24, 2))).toBe("Good evening");
  });

  it("calls a person by their first name and never by a login", () => {
    expect(firstName("Sam Rivera")).toBe("Sam");
    expect(firstName("  Priya  ")).toBe("Priya");
    expect(firstName("sam@fernhill.invalid")).toBe("");
    expect(firstName(undefined)).toBe("");
  });

  it("writes the date as a day's page does", () => {
    expect(todayText(new Date(2026, 10, 24, 9))).toBe("Tuesday 24 November");
  });
});

describe("startersFor", () => {
  it("offers everything where roles are not enforced", () => {
    expect(startersFor(viewer({ claimed: false })).map((s) => s.id)).toEqual([
      "bug",
      "review",
      "tasks",
      "routine",
      "reminder",
    ]);
  });

  it("leaves out what the viewer's roles do not reach", () => {
    const narrow = viewer({ permissions: { chat: "edit", tasks: "view" } });
    expect(startersFor(narrow).map((s) => s.id)).toEqual(["bug", "review", "tasks", "playbooks"]);
    // Seeing routines does not make a reminder: that is an edit, as setting a routine up is.
    const reader = viewer({ permissions: { chat: "edit", routines: "view" } });
    expect(startersFor(reader).map((s) => s.id)).toEqual(["bug", "review", "playbooks"]);
    const editor = viewer({ permissions: { chat: "edit", routines: "edit" } });
    expect(startersFor(editor).map((s) => s.id)).toEqual(["bug", "review", "routine", "reminder"]);
  });

  it("ends a sentence the person finishes with a space", () => {
    const all = startersFor(viewer({ claimed: false }));
    expect(all.find((s) => s.id === "reminder")?.text).toBe("Remind me tomorrow at 9 to ");
    expect(all.find((s) => s.id === "tasks")?.text).toBe("Why did my last task fail?");
  });
});

describe("needsYou", () => {
  it("puts what can be acted on first, newest first, and leaves chat replies to the chat list", () => {
    const rows = [
      row({ id: "mention", key: "inbox:2", level: "standard", kind: "mention", title: "Priya mentioned you in “Spring catalogue copy”", body: "Open the chat to see the message.", createdAt: NOW.getTime() - 60_000 }),
      row({ id: "reply", key: "chat-reply:c1:1", level: "standard", kind: "reply", title: "New in “a chat”" }),
      row({ id: "old", key: "inbox:3", kind: "reminder", dismissId: "3", createdAt: NOW.getTime() - 3_600_000 }),
      row({ id: "new", key: "inbox:4", kind: "question", title: "Podium asks you about ENG-212 · Checkout tax rounding", body: "Round each line item, or the order total?", reply: { chatId: "chat_2", notificationId: "4" } }),
      row({ id: "done", key: "inbox:5", resolvedAt: NOW.getTime() }),
    ];
    const { shown, total } = needsYou(rows, NOW.getTime());
    expect(total).toBe(3);
    expect(shown.map((n) => n.id)).toEqual(["new", "old", "mention"]);
  });

  it("leads a reminder and a question with their own words", () => {
    const { shown } = needsYou(
      [
        row({ kind: "reminder", dismissId: "1" }),
        row({ id: "q", key: "inbox:2", kind: "question", title: "Podium asks you about ENG-212", body: "Round each line item?", createdAt: NOW.getTime() - 25 * 60_000 }),
      ],
      NOW.getTime(),
    );
    expect(shown[0]).toMatchObject({
      kind: "reminder",
      title: "Check the new price list imported cleanly",
      detail: "Reminder · “Supplier price list import” · 5m ago",
      href: "/agent/chat/chat_9",
      dismissId: "1",
    });
    expect(shown[1]).toMatchObject({ title: "Round each line item?", detail: "Podium asks you about ENG-212 · 25m ago" });
  });

  it("says why a routine was paused, and sends a reminder with no conversation to its page", () => {
    const { shown } = needsYou(
      [
        row({ kind: "routine", title: "“Low-stock sweep” was paused", body: "5 runs failed within an hour.", href: "/agent/chat/chat_r" }),
        row({ id: "r", key: "inbox:8", kind: "reminder", title: "Reminder", body: "Call the courier", href: "", action: "", dismissId: "8" }),
      ],
      NOW.getTime(),
    );
    expect(shown[0]).toMatchObject({ title: "“Low-stock sweep” was paused", detail: "5 runs failed within an hour. · 5m ago" });
    expect(shown[1]).toMatchObject({ title: "Call the courier", href: "/agent/reminders" });
  });

  it("reads the kind of a row recorded before rows said it", () => {
    const { shown } = needsYou(
      [
        row({ id: "a", dismissId: "1" }),
        row({ id: "b", key: "provider-key-refused:anthropic", title: "Anthropic is refusing the API key", body: "…", href: "/agent/settings/models" }),
        row({ id: "c", key: "chat-reply:c:1", level: "standard" }),
      ],
      NOW.getTime(),
    );
    expect(shown.map((n) => [n.id, n.kind])).toEqual([
      ["a", "reminder"],
      ["b", "model"],
    ]);
  });

  it("counts everything and shows the first few", () => {
    const rows = Array.from({ length: 7 }, (_, i) => row({ id: `n${i}`, key: `inbox:${i}`, createdAt: NOW.getTime() - i * 1000 }));
    const { shown, total } = needsYou(rows, NOW.getTime());
    expect(total).toBe(7);
    expect(shown).toHaveLength(4);
  });
});

describe("comingUp", () => {
  it("says what a reminder repeats on, and in whose clock when that is not the viewer's", () => {
    const { days } = comingUp(
      [
        reminder({ id: "once" }),
        reminder({ id: "daily", schedule: "0 9 * * *", dueAt: at("2026-11-25T09:00:00Z") }),
        reminder({ id: "away", schedule: "0 9 * * *", timezone: "America/Toronto", dueAt: at("2026-11-25T14:00:00Z") }),
      ],
      [],
      NOW,
      "UTC",
    );
    const repeats = days.flatMap((d) => d.items.map((i) => i.repeats));
    expect(repeats[0]).toBe("");
    expect(repeats[1]).toMatch(/^Every day at 0?9/);
    expect(repeats[2]).toBe(`${repeats[1]} · America/Toronto`);
  });

  it("puts reminders and routines' next runs on one agenda, by day, soonest first", () => {
    const { days, more } = comingUp(
      [
        reminder(),
        reminder({ id: "rmd_2", note: "Renew the staging certificate", chatId: "", chatTitle: "", dueAt: at("2026-11-25T09:00:00Z") }),
        reminder({ id: "rmd_3", note: "Said already", status: "fired" }),
      ],
      [
        routine({ nextRunAt: at("2026-11-24T17:00:00Z") }),
        routine({ id: "rtn_2", name: "Review pull requests", trigger: "github", nextRunAt: undefined }),
        routine({ id: "rtn_3", name: "Paused sweep", enabled: false, nextRunAt: at("2026-11-24T18:00:00Z") }),
      ],
      NOW,
      "UTC",
    );
    expect(more).toBe(0);
    expect(days.map((d) => [d.title, d.date])).toEqual([
      ["Today", "Tue 24 Nov"],
      ["Tomorrow", "Wed 25 Nov"],
    ]);
    expect(days[0]?.items.map((i) => [i.clock, i.kind, i.title])).toEqual([
      ["16:15", "reminder", "Check that the tax fix reached production"],
      ["17:00", "routine", "Lunch-hour support summary"],
    ]);
    expect(days[0]?.items[0]).toMatchObject({
      where: "In “Checkout tests failing on dev”",
      href: "/agent/chat/chat_1",
      soon: true,
      until: "in 30 minutes",
    });
    expect(days[0]?.items[1]).toMatchObject({ where: "Runs every weekday at 12:00", href: "/agent/chat/chat_rtn_1", soon: false });
    expect(days[1]?.items[0]).toMatchObject({ where: "Inbox", href: "/agent/reminders" });
  });

  it("names a routine's timezone where it is not the viewer's", () => {
    const where = (timezone: string) =>
      comingUp([], [routine({ timezone, nextRunAt: at("2026-11-24T17:00:00Z") })], NOW, "UTC").days[0]?.items[0]?.where;
    expect(where("America/Vancouver")).toMatch(/ · America\/Vancouver$/);
    expect(where("UTC")).not.toMatch(/UTC/);
  });

  it("keeps a late reminder under today and marks a follow-up", () => {
    const { days } = comingUp([reminder({ mode: "followup", dueAt: at("2026-11-23T10:00:00Z") })], [], NOW, "UTC");
    expect(days).toHaveLength(1);
    expect(days[0]?.title).toBe("Today");
    expect(days[0]?.items[0]).toMatchObject({ followUp: true, soon: true });
  });

  it("counts days where the viewer is, and says how many more there are", () => {
    // 23:30 in Los Angeles on the 24th is already the 25th in UTC.
    const late = reminder({ dueAt: at("2026-11-25T07:30:00Z") });
    expect(comingUp([late], [], NOW, "America/Los_Angeles").days[0]).toMatchObject({ title: "Today" });
    expect(comingUp([late], [], NOW, "UTC").days[0]).toMatchObject({ title: "Tomorrow" });
    const many = Array.from({ length: 8 }, (_, i) => reminder({ id: `r${i}`, dueAt: at(`2026-11-26T0${i}:00:00Z`) }));
    const { days, more, moreHref } = comingUp(many, [], NOW, "UTC");
    expect(days.flatMap((d) => d.items)).toHaveLength(5);
    expect(more).toBe(3);
    expect(moreHref).toBe("/agent/reminders");
    // When all that is left over is routines' runs, the rest is on Routines.
    const runs = Array.from({ length: 7 }, (_, i) =>
      routine({ id: `rtn_${i}`, nextRunAt: at(`2026-11-26T0${i}:00:00Z`) }),
    );
    expect(comingUp([], runs, NOW, "UTC")).toMatchObject({ more: 2, moreHref: "/agent/routines" });
  });
});

describe("routineOutcomes", () => {
  const run = (over: MessageInitShape<typeof RoutineRunSchema>) =>
    create(RoutineRunSchema, { status: "done", createdAt: at("2026-11-24T08:00:00Z"), ...over });

  it("lists the running ones first, then the latest to say or break something", () => {
    const { shown, quiet, waiting, more } = routineOutcomes(
      [
        routine({ id: "a", name: "Morning order digest", lastRunStatus: "done", lastRunAt: at("2026-11-24T08:00:00Z") }),
        routine({ id: "b", name: "Weekly sales report", lastRunStatus: "failed", lastRunAt: at("2026-11-24T09:00:00Z") }),
        routine({ id: "c", name: "Fix failing CI", trigger: "github", lastRunStatus: "running" }),
        routine({ id: "d", name: "Low-stock sweep", lastRunStatus: "idle", lastRunAt: at("2026-11-24T10:00:00Z") }),
        routine({ id: "e", name: "Fix merge conflicts", trigger: "github", pendingEvents: 2, chatId: "" }),
        routine({ id: "f", name: "Never ran" }),
      ],
      {
        a: [
          run({ id: "a2", summary: "42 orders", finishedAt: at("2026-11-24T08:01:00Z") }),
          run({ id: "a1", summary: "yesterday's" }),
        ],
      },
    );
    expect(shown.map((o) => [o.title, o.status, o.summary])).toEqual([
      ["Fix failing CI", "running", ""],
      ["Weekly sales report", "failed", ""],
      ["Morning order digest", "done", "42 orders"],
    ]);
    expect(shown[0]?.at).toBeUndefined();
    expect(shown[0]?.trigger).toBe("github");
    expect(quiet).toBe(1);
    expect(more).toBe(0);
    expect(waiting).toEqual([{ name: "Fix merge conflicts", text: "2 events" }]);
  });

  it("gives each pull request a review looked at a row of its own, its latest run", () => {
    const review = routine({ id: "rv", name: "Review pull requests", trigger: "github", chatMode: "subject", chatId: "", lastRunStatus: "idle" });
    const pr = (n: number, over: MessageInitShape<typeof RoutineRunSchema> = {}) =>
      run({ id: `r${n}`, chatId: `c${n}`, chatTitle: `#${n}: A change`, summary: `Verdict ${n}`, finishedAt: at(`2026-11-24T0${n}:00:00Z`), ...over });
    const { shown, quiet } = routineOutcomes([review], {
      rv: [pr(6, { status: "running", summary: "", finishedAt: undefined }), pr(5), pr(5, { id: "older", summary: "Old" }), pr(4, { chatTitle: "" }), pr(3)],
    });
    expect(shown.map((o) => [o.title, o.routine, o.status, o.summary, o.href])).toEqual([
      ["#6: A change", "Review pull requests", "running", "", "/agent/chat/c6"],
      ["#5: A change", "Review pull requests", "done", "Verdict 5", "/agent/chat/c5"],
      // A conversation the viewer may not read has no title to give.
      ["Review pull requests", "", "done", "Verdict 4", "/agent/chat/c4"],
    ]);
    expect(quiet).toBe(0);
  });

  it("opens a routine with no chat of its own on its page", () => {
    const { shown } = routineOutcomes(
      [routine({ id: "rtn_9", chatId: "", trigger: "github", lastRunStatus: "done", lastRunAt: at("2026-11-24T08:00:00Z") })],
      {},
    );
    expect(shown[0]?.href).toBe("/agent/routines/rtn_9");
  });

  it("says how many more routines there are past the few it shows", () => {
    const seven = Array.from({ length: 7 }, (_, i) =>
      routine({ id: `r${i}`, lastRunStatus: "done", lastRunAt: at(`2026-11-24T0${i}:00:00Z`) }),
    );
    const { shown, more } = routineOutcomes(seven, {});
    expect(shown).toHaveLength(5);
    expect(more).toBe(2);
  });
});

describe("clockOrDay", () => {
  it("is the time today and the day before that", () => {
    expect(clockOrDay(new Date("2026-11-24T10:12:00Z").getTime(), NOW, "UTC")).toBe("10:12");
    expect(clockOrDay(new Date("2026-11-23T10:12:00Z").getTime(), NOW, "UTC")).toBe("Mon 23 Nov");
  });
});
