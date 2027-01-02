import { describe, expect, it } from "vitest";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ChatCountSchema, ChatSchema, type Chat } from "../gen/podium/agent/v1/agent_pb";
import {
  fromApps,
  HOUSE,
  NO_FILTERS,
  SIDEBAR_CHATS,
  busy,
  chatPath,
  filterParams,
  filtered,
  filtersFrom,
  groupByOrigin,
  homePath,
  matchesSearch,
  newestFirst,
  openChatAt,
  originKey,
  originLabel,
  sectionKey,
  shortName,
  shortWhen,
  rowLead,
  rowTitle,
  sidebarChats,
  sidebarMark,
  sourceCounts,
  sourceName,
  sourceOf,
  unreadLabel,
  when,
  whoseButtonLabel,
  whoseCounts,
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
  it("says where a chat started and whose the list is", () => {
    const by = (id: string) => CHATS.find((c) => c.id === id)!;
    expect(sourceOf(by("routine"))).toBe("routine");
    expect(sourceOf(by("pr"))).toBe("github");
    expect(sourceOf(by("shared"))).toBe("web");
    expect(sourceName("routine")).toBe("Routine");
    expect(sourceName("slack")).toBe("Slack");
    expect(whoseButtonLabel("yours")).toBe("Your chats");
    expect(whoseButtonLabel("shared")).toBe("Shared with you");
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

  const count = (whose: string, source: string, all: number, matching = all) =>
    create(ChatCountSchema, { whose, source, all, matching });

  it("counts what each whose choice would list with the other filters as they are", () => {
    const counts = [count("yours", "web", 3), count("yours", "slack", 1), count("shared", "slack", 2, 1)];
    expect(whoseCounts(counts, NO_FILTERS)).toEqual({ yours: 4, shared: 1, workspace: 0 });
    // The count ignores the whose filter itself and keeps the source.
    expect(whoseCounts(counts, { source: "slack" })).toEqual({ yours: 1, shared: 1, workspace: 0 });
  });

  it("offers every source the list has, and counts each under the search and the assistant", () => {
    // A search empties a source without taking its pill away, and the chosen source does not
    // narrow the other pills' counts.
    const counts = [
      count("yours", "github", 1),
      count("yours", "routine", 1, 0),
      count("yours", "web", 3, 1),
      count("workspace", "web", 1),
    ];
    expect(sourceCounts(counts, { whose: "yours", source: "github" })).toEqual({
      all: 2,
      sources: [
        { key: "web", label: "Web", count: 1 },
        { key: "routine", label: "Routines", count: 0 },
        { key: "github", label: "GitHub", count: 1 },
      ],
    });
    // A source from a link the list does not have still shows, with nothing in it.
    expect(sourceCounts(counts, { whose: "workspace", source: "linear" }).sources).toEqual([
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

describe("the app sidebar's chats", () => {
  it("reads the open chat out of the address, under an assistant or not", () => {
    expect(openChatAt("/agent/chat/chat_01abc")).toBe("chat_01abc");
    expect(openChatAt("/agent/chat/a/pers_scout/chat_01abc")).toBe("chat_01abc");
    expect(openChatAt("/agent/chat/chat_01abc/")).toBe("chat_01abc");
    // No chat is open on the bare address, on an assistant's, or on any other page.
    expect(openChatAt("/agent/chat")).toBe("");
    expect(openChatAt("/agent/chat/")).toBe("");
    expect(openChatAt("/agent/chat/a/pers_scout")).toBe("");
    expect(openChatAt("/agent/chats")).toBe("");
    expect(openChatAt("/agent/chatter/chat_01abc")).toBe("");
    expect(openChatAt("/")).toBe("");
    expect(openChatAt("/tasks/chat_01abc")).toBe("");
  });

  it("lists the viewer's chats newest first, wherever each started", () => {
    const { shown, more } = sidebarChats(CHATS, "", 20);
    // Web chats, a shared one, a pull request, Slack threads, a routine's and an assistant's: one list.
    expect(shown.map((c) => c.id)).toEqual(["web-new", "shared", "pr", "slack", "routine", "linked", "scout", "web-old"]);
    expect(more).toBe(0);
  });

  it("leaves a chat the workspace shares, and the viewer never opened, to All chats", () => {
    const { shown, more } = sidebarChats(CHATS, "", 20);
    expect(shown.map((c) => c.id)).not.toContain("ws");
    // It is not counted as one more of theirs, either.
    expect(more).toBe(0);
    expect(sidebarChats([chat("ws", 1, { accessReason: "workspace" })], "")).toEqual({ shown: [], more: 0 });
  });

  it("stops at its limit and says how many more there are", () => {
    const many = Array.from({ length: SIDEBAR_CHATS + 5 }, (_, i) => chat(`c${i}`, i));
    const { shown, more } = sidebarChats(many, "");
    expect(shown).toHaveLength(SIDEBAR_CHATS);
    expect(shown[0].id).toBe("c0");
    expect(shown.at(-1)?.id).toBe(`c${SIDEBAR_CHATS - 1}`);
    expect(more).toBe(5);

    const three = sidebarChats(many, "", 3);
    expect(three.shown.map((c) => c.id)).toEqual(["c0", "c1", "c2"]);
    expect(three.more).toBe(SIDEBAR_CHATS + 2);
  });

  it("always shows the open chat, after the newest, and does not count it twice", () => {
    const many = Array.from({ length: 6 }, (_, i) => chat(`c${i}`, i));
    const old = sidebarChats(many, "c5", 3);
    expect(old.shown.map((c) => c.id)).toEqual(["c0", "c1", "c2", "c5"]);
    expect(old.more).toBe(2);
    // One already in the head of the list is not repeated.
    const recent = sidebarChats(many, "c1", 3);
    expect(recent.shown.map((c) => c.id)).toEqual(["c0", "c1", "c2"]);
    expect(recent.more).toBe(3);
    // An open chat that is not the viewer's has no row: the list does not invent one.
    const foreign = sidebarChats([...many, chat("ws", 0, { accessReason: "workspace" })], "ws", 3);
    expect(foreign.shown.map((c) => c.id)).toEqual(["c0", "c1", "c2"]);
    expect(sidebarChats(many, "nope", 3).shown).toHaveLength(3);
  });

  it("does not reorder the list it was given", () => {
    const given = [chat("old", 50), chat("new", 1)];
    sidebarChats(given, "");
    expect(given.map((c) => c.id)).toEqual(["old", "new"]);
  });

  it("tells a chat had here from one an app or a routine brought", () => {
    expect(fromApps({ routineId: "", origin: "" })).toBe(false);
    expect(fromApps({ routineId: "", origin: "web" })).toBe(false);
    for (const origin of ["slack", "github", "linear"]) expect(fromApps({ routineId: "", origin })).toBe(true);
    expect(fromApps({ routineId: "rt_1", origin: "web" })).toBe(true);
  });

  it("says where a row's chat is before its title, once", () => {
    const surfaces = [{ kind: "github", label: "fernhill/storefront#349" }];
    const pr = chat("pr", 1, { origin: "github", title: "#349: Round tax", surfaces });
    expect([rowLead(pr), rowTitle(pr)]).toEqual(["storefront #349", "Round tax"]);
    // A server that names no repository still gives the number, and a bare number is the whole row.
    const bare = chat("pr", 1, { origin: "github", title: "#349" });
    expect([rowLead(bare), rowTitle(bare)]).toEqual(["#349", ""]);
    const slack = chat("s", 1, { origin: "slack", title: "Late parcels", channel: "#ops" });
    expect([rowLead(slack), rowTitle(slack)]).toEqual(["#ops", "Late parcels"]);
    const web = chat("w", 1, { origin: "web", title: "#1: my list" });
    expect([rowLead(web), rowTitle(web)]).toEqual(["", "#1: my list"]);
  });

  it("marks a row with where its chat lives, and a web chat with nothing", () => {
    expect(sidebarMark({ routineId: "", origin: "" })).toBe("");
    expect(sidebarMark({ routineId: "", origin: "web" })).toBe("");
    expect(sidebarMark({ routineId: "", origin: "slack" })).toBe("slack");
    expect(sidebarMark({ routineId: "", origin: "github" })).toBe("github");
    expect(sidebarMark({ routineId: "", origin: "linear" })).toBe("linear");
    // A routine's chat is the routine's, whatever surface it was started from.
    expect(sidebarMark({ routineId: "rt_1", origin: "" })).toBe("routine");
    expect(sidebarMark({ routineId: "rt_1", origin: "slack" })).toBe("routine");
  });

  it("starts a conversation on Home, with the assistant picked in the address", () => {
    expect(homePath()).toBe("/");
    expect(homePath("")).toBe("/");
    expect(homePath("pers_scout")).toBe("/?assistant=pers_scout");
    // An id is data: nothing in it can add a parameter or leave the query.
    expect(homePath("a b&x=1#frag")).toBe("/?assistant=a%20b%26x%3D1%23frag");
    expect(new URLSearchParams(homePath("a b&x=1#frag").slice(2)).get("assistant")).toBe("a b&x=1#frag");
  });

  it("names an assistant by who it is, without the job title after it", () => {
    expect(shortName("Ledger — Finance reviewer")).toBe("Ledger");
    expect(shortName("Ledger – Finance reviewer")).toBe("Ledger");
    expect(shortName("Ledger - Finance reviewer")).toBe("Ledger");
    expect(shortName("Fern: customer support")).toBe("Fern");
    expect(shortName("Fern (support)")).toBe("Fern");
    expect(shortName("Scout, research")).toBe("Scout");
    // Only the first break counts, and what is kept is trimmed.
    expect(shortName("  Night Owl  — late shift, on call")).toBe("Night Owl");
    // A hyphen inside a name is part of the name: only one set apart by spaces divides it.
    expect(shortName("Jean-Luc")).toBe("Jean-Luc");
    expect(shortName("Night Owl")).toBe("Night Owl");
    expect(shortName("")).toBe("");
    // A name that is nothing but what follows it is left whole rather than emptied.
    expect(shortName("(support)")).toBe("(support)");
    expect(shortName(": ops")).toBe(": ops");
  });
});
