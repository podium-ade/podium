import { describe, expect, it } from "vitest";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ChatSchema, type Chat } from "../gen/podium/agent/v1/agent_pb";
import {
  HOUSE,
  NO_FILTERS,
  applyFilters,
  assistantOf,
  busy,
  chatPath,
  filterParams,
  filtered,
  filtersFrom,
  groupByOrigin,
  matchesSearch,
  newestFirst,
  originKey,
  originLabel,
  sectionKey,
  shortWhen,
  sourceCounts,
  sourceName,
  sourceOf,
  unreadLabel,
  when,
  whoseButtonLabel,
  whoseCounts,
  whoseOf,
} from "./chatList";

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);

/** chat is a Chat last touched `minutesAgo` before NOW. */
function chat(id: string, minutesAgo: number, init: MessageInitShape<typeof ChatSchema> = {}): Chat {
  return create(ChatSchema, {
    id,
    title: id,
    lastMessageAt: timestampFromDate(new Date(NOW - minutesAgo * 60_000)),
    ...init,
  });
}

const CHATS = [
  chat("web-old", 300, { title: "Refund policy wording", preview: "Draft the new wording" }),
  chat("web-new", 5, { title: "Checkout tests failing on dev", preview: "Updating the tax tests" }),
  chat("slack", 40, { origin: "slack", title: "#ops · Low-stock alerts are noisy" }),
  chat("pr", 20, { origin: "github", title: "storefront #349 · Round tax per line item" }),
  chat("routine", 60, { routineId: "rt_1", title: "Morning order digest" }),
  chat("scout", 90, { personalityId: "pers_scout", personalityDisplay: "Scout", title: "Supplier price list import" }),
  chat("shared", 10, { accessReason: "shared", sharedBy: "Priya", title: "Spring catalogue copy" }),
  chat("linked", 70, { sharedWithMe: true, origin: "slack", title: "#support · Reply about late parcels" }),
  chat("ws", 30, { accessReason: "workspace", title: "Holiday shipping cut-offs" }),
];

const ids = (list: { id: string }[]) => list.map((c) => c.id);

describe("chatPath", () => {
  it("is the chat's own address, under its personal assistant when it has one", () => {
    expect(chatPath("")).toBe("/agent/chat");
    expect(chatPath("", "chat_1")).toBe("/agent/chat/chat_1");
    expect(chatPath("pers_1")).toBe("/agent/chat/a/pers_1");
    expect(chatPath("pers_1", "chat_1")).toBe("/agent/chat/a/pers_1/chat_1");
  });
});

describe("recency", () => {
  it("orders by the last message, and by creation for a chat nobody has spoken in", () => {
    const silent = create(ChatSchema, { id: "silent", createdAt: timestampFromDate(new Date(NOW - 60_000)) });
    expect(when(silent)).toBe(NOW - 60_000);
    expect(when(create(ChatSchema, { id: "blank" }))).toBe(0);
    expect(ids(newestFirst([CHATS[0]!, silent, CHATS[1]!]))).toEqual(["silent", "web-new", "web-old"]);
  });

  it("says how long ago in as few characters as a row can spare", () => {
    expect(shortWhen(NOW - 30_000, NOW)).toBe("now");
    expect(shortWhen(NOW - 5 * 60_000, NOW)).toBe("5m");
    expect(shortWhen(NOW - 3 * 3_600_000, NOW)).toBe("3h");
    expect(shortWhen(NOW - 2 * 86_400_000, NOW)).toBe("2d");
    expect(shortWhen(NOW - 30 * 86_400_000, NOW)).toMatch(/Oct/);
  });
});

describe("the rail's sections", () => {
  it("names a source, and treats no origin as the web", () => {
    expect(originKey(undefined)).toBe("web");
    expect(originKey("")).toBe("web");
    expect(originKey("slack")).toBe("slack");
    expect(originLabel("routine")).toBe("Routines");
    expect(originLabel("github")).toBe("GitHub");
    expect(originLabel("teams")).toBe("Teams");
  });

  it("puts a routine's chat, a shared chat and the workspace's in lists of their own", () => {
    expect(sectionKey(CHATS.find((c) => c.id === "routine")!)).toBe("routine");
    expect(sectionKey(CHATS.find((c) => c.id === "shared")!)).toBe("shared");
    expect(sectionKey(CHATS.find((c) => c.id === "ws")!)).toBe("workspace");
    // A Slack thread the viewer spoke in stays under Slack even when it is somebody else's.
    expect(sectionKey(CHATS.find((c) => c.id === "linked")!)).toBe("slack");
    expect(sectionKey(create(ChatSchema, { sharedWithMe: true }))).toBe("shared");
  });

  it("groups in the order the rail lists them, unknown sources last", () => {
    const groups = groupByOrigin([...CHATS, chat("teams", 1, { origin: "teams" })]);
    expect(groups.map((g) => g.key)).toEqual(["web", "routine", "shared", "slack", "github", "workspace", "teams"]);
    expect(groups.find((g) => g.key === "slack")?.chats.map((c) => c.id)).toEqual(["slack", "linked"]);
    expect(groups.find((g) => g.key === "web")?.label).toBe("Web");
  });
});

describe("the All chats filters", () => {
  it("says whose a chat is, where it started and who answers in it", () => {
    const by = (id: string) => CHATS.find((c) => c.id === id)!;
    expect(whoseOf(by("web-new"))).toBe("yours");
    expect(whoseOf(by("slack"))).toBe("yours");
    expect(whoseOf(by("shared"))).toBe("shared");
    expect(whoseOf(by("linked"))).toBe("shared");
    expect(whoseOf(by("ws"))).toBe("workspace");
    expect(sourceOf(by("routine"))).toBe("routine");
    expect(sourceOf(by("pr"))).toBe("github");
    expect(sourceOf(by("shared"))).toBe("web");
    expect(sourceName("routine")).toBe("Routine");
    expect(sourceName("slack")).toBe("Slack");
    expect(assistantOf(by("web-new"))).toBe(HOUSE);
    expect(assistantOf(by("scout"))).toBe("pers_scout");
    expect(whoseButtonLabel("yours")).toBe("Your chats");
    expect(whoseButtonLabel("shared")).toBe("Shared with you");
  });

  it("lists the viewer's own chats by default, newest first", () => {
    expect(ids(applyFilters(CHATS, NO_FILTERS))).toEqual(["web-new", "pr", "slack", "routine", "scout", "web-old"]);
  });

  it("narrows by whose, source, assistant and search together", () => {
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, whose: "shared" }))).toEqual(["shared", "linked"]);
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, whose: "workspace" }))).toEqual(["ws"]);
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, source: "github" }))).toEqual(["pr"]);
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, source: "routine" }))).toEqual(["routine"]);
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, assistant: "pers_scout" }))).toEqual(["scout"]);
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, assistant: HOUSE, source: "web" }))).toEqual(["web-new", "web-old"]);
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, q: "  TAX " }))).toEqual(["web-new", "pr"]);
    expect(ids(applyFilters(CHATS, { ...NO_FILTERS, q: "tax", source: "web" }))).toEqual(["web-new"]);
  });

  it("searches the title and the preview, with a mention read as its name", () => {
    expect(matchesSearch({ title: "Q3", preview: "" }, "")).toBe(true);
    expect(matchesSearch({ title: "Q3 numbers", preview: "" }, "NUMB")).toBe(true);
    expect(matchesSearch({ title: "Q3", preview: "ask @[Priya Nair](mention:priya@fernhill.test) first" }, "@priya nair")).toBe(true);
    expect(matchesSearch({ title: "Q3", preview: "nothing" }, "refund")).toBe(false);
    // A ticket's row shows its identifier and the issue's title, whatever the chat was first called.
    const ticket = chat("t", 1, { title: "Old name", linearIssue: { identifier: "ENG-42", title: "Checkout is slow" } });
    expect(matchesSearch(ticket, "eng-42")).toBe(true);
    expect(matchesSearch(ticket, "checkout")).toBe(true);
  });

  it("counts what each whose choice would list with the other filters as they are", () => {
    expect(whoseCounts(CHATS, NO_FILTERS)).toEqual({ yours: 6, shared: 2, workspace: 1 });
    // The count ignores the whose filter itself and keeps the source.
    expect(whoseCounts(CHATS, { ...NO_FILTERS, whose: "workspace", source: "slack" })).toEqual({
      yours: 1,
      shared: 1,
      workspace: 0,
    });
    expect(whoseCounts(CHATS, { ...NO_FILTERS, q: "catalogue" })).toEqual({ yours: 0, shared: 1, workspace: 0 });
  });

  it("offers every source the list has, and counts each under the search and the assistant", () => {
    expect(sourceCounts(CHATS, NO_FILTERS)).toEqual({
      all: 6,
      sources: [
        { key: "web", label: "Web", count: 3 },
        { key: "routine", label: "Routines", count: 1 },
        { key: "slack", label: "Slack", count: 1 },
        { key: "github", label: "GitHub", count: 1 },
      ],
    });
    // A search empties a source without taking its pill away, and the chosen source does
    // not narrow the other pills' counts.
    const searched = sourceCounts(CHATS, { ...NO_FILTERS, q: "tax", source: "github" });
    expect(searched.all).toBe(2);
    expect(searched.sources.map((s) => [s.key, s.count])).toEqual([
      ["web", 1],
      ["routine", 0],
      ["slack", 0],
      ["github", 1],
    ]);
    // A source from a link the list does not have still shows, with nothing in it.
    expect(sourceCounts(CHATS, { ...NO_FILTERS, whose: "workspace", source: "linear" }).sources).toEqual([
      { key: "web", label: "Web", count: 1 },
      { key: "linear", label: "Linear", count: 0 },
    ]);
  });

  it("reads the filters from the address and writes only what is not the default", () => {
    expect(filtersFrom(new URLSearchParams(""))).toEqual(NO_FILTERS);
    const f = filtersFrom(new URLSearchParams("q=tax&whose=shared&from=slack&assistant=pers_scout"));
    expect(f).toEqual({ q: "tax", whose: "shared", source: "slack", assistant: "pers_scout" });
    expect(filterParams(f).toString()).toBe("q=tax&whose=shared&from=slack&assistant=pers_scout");
    expect(filterParams(NO_FILTERS).toString()).toBe("");
    expect(filtersFrom(new URLSearchParams("whose=everyone")).whose).toBe("yours");
    expect(filtered(NO_FILTERS)).toBe(false);
    expect(filtered({ ...NO_FILTERS, q: "  " })).toBe(false);
    expect(filtered({ ...NO_FILTERS, assistant: HOUSE })).toBe(true);
  });

  it("says when something is still running, and how many messages are unread", () => {
    expect(busy(create(ChatSchema, {}))).toBe(false);
    expect(busy(create(ChatSchema, { turnRunning: true }))).toBe(true);
    expect(busy(create(ChatSchema, { taskRunning: true }))).toBe(true);
    expect(unreadLabel(create(ChatSchema, {}))).toBe("");
    expect(unreadLabel(create(ChatSchema, { unreadCount: 3n }))).toBe("3");
    expect(unreadLabel(create(ChatSchema, { unreadCount: 240n }))).toBe("99+");
  });
});
