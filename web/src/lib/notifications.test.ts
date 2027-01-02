import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { ChatSchema, NotificationSchema, ProviderSettingsSchema, type Chat } from "../gen/podium/agent/v1/agent_pb";
import {
  RESOLVED_KEEP,
  alertsFromChats,
  alertsFromInbox,
  alertsFromProviders,
  chatSeenBaseline,
  mergeNotifications,
  onScreen,
  type AppNotification,
} from "./notifications";

const now = Date.parse("2026-10-05T20:00:00Z");

function expiredXai() {
  return create(ProviderSettingsSchema, {
    provider: "xai",
    keySet: true,
    authKind: "oauth",
    expiresAt: timestampFromDate(new Date(now - 1000)),
  });
}

function row(over: Partial<AppNotification> = {}): AppNotification {
  return {
    id: "provider-oauth-expired:xai:1",
    key: "provider-oauth-expired:xai",
    level: "alert",
    title: "Sign in to Grok again",
    body: "expired",
    href: "/agent/settings/models",
    action: "Sign in again",
    createdAt: now - 10_000,
    ...over,
  };
}

describe("alertsFromProviders", () => {
  it("warns for a subscription whose access token is already past", () => {
    const alerts = alertsFromProviders([expiredXai()], now);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.key).toBe("provider-oauth-expired:xai");
    expect(alerts[0]?.href).toBe("/agent/settings/models");
    expect(alertsFromProviders([], now)).toEqual([]);
  });

  it("warns for an API key the provider is refusing, and not for one it accepts", () => {
    const refused = create(ProviderSettingsSchema, {
      provider: "anthropic",
      keySet: true,
      authKind: "api_key",
      keyHint: "abcd",
      refusedAt: timestampFromDate(new Date(now - 60_000)),
      refusal: "invalid x-api-key",
    });
    const alerts = alertsFromProviders([refused], now);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.key).toBe("provider-key-refused:anthropic");
    expect(alerts[0]?.title).toBe("Anthropic is refusing the API key");
    expect(alerts[0]?.href).toBe("/agent/settings/models");

    const working = create(ProviderSettingsSchema, { provider: "anthropic", keySet: true, authKind: "api_key" });
    expect(alertsFromProviders([working], now)).toEqual([]);
  });
});

describe("mergeNotifications", () => {
  it("records an open alert once, then resolves it when the condition clears", () => {
    const first = mergeNotifications([], alertsFromProviders([expiredXai()], now), now);
    expect(first).toHaveLength(1);
    expect(first[0]?.resolvedAt).toBeUndefined();

    const again = mergeNotifications(first, alertsFromProviders([expiredXai()], now), now + 1000);
    expect(again).toHaveLength(1);
    expect(again[0]?.id).toBe(first[0]?.id);

    const cleared = mergeNotifications(again, [], now + 2000);
    expect(cleared[0]?.resolvedAt).toBe(now + 2000);
  });

  it("starts a new row when the same condition comes back", () => {
    const resolved = row({ resolvedAt: now - 500 });
    const next = mergeNotifications([resolved], alertsFromProviders([expiredXai()], now), now);
    expect(next).toHaveLength(2);
    expect(next.filter((item) => item.resolvedAt == null)).toHaveLength(1);
  });

  it("keeps every open alert and only the newest resolved ones", () => {
    const resolved = Array.from({ length: RESOLVED_KEEP + 5 }, (_, i) =>
      row({
        id: `old:${i}`,
        key: `old:${i}`,
        createdAt: i,
        resolvedAt: i,
      }),
    );
    const open = row({ id: "open", key: "open", createdAt: now, resolvedAt: undefined });
    const next = mergeNotifications([open, ...resolved], [], now);
    expect(next.some((item) => item.id === "open")).toBe(true);
    expect(next.filter((item) => item.resolvedAt != null)).toHaveLength(RESOLVED_KEEP);
  });
});

function chat(id: string, lastMs: number | null, extra: { turnRunning?: boolean } = {}): Chat {
  return create(ChatSchema, {
    id,
    title: `Chat ${id}`,
    preview: `last words of ${id}`,
    lastMessageAt:
      lastMs == null ? undefined : { seconds: BigInt(Math.floor(lastMs / 1000)), nanos: (lastMs % 1000) * 1e6 },
    ...extra,
  });
}

describe("alertsFromChats", () => {
  it("announces a reply that arrived after the chat was last seen, once per reply", () => {
    const seen = { a: 1_000, b: 5_000 };
    const drafts = alertsFromChats([chat("a", 2_000), chat("b", 5_000)], seen, "");
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ key: "chat-reply:a:2000", href: "/agent/chat/a", body: "last words of a" });
  });

  it("leaves out the chat on screen, one still answering, and one never seen", () => {
    const seen = { a: 1_000, b: 1_000 };
    expect(alertsFromChats([chat("a", 2_000)], seen, "a")).toEqual([]);
    // Its newest message is a question, which the inbox already has.
    expect(alertsFromChats([chat("a", 2_000)], seen, "", new Set(["a"]))).toEqual([]);
    expect(alertsFromChats([chat("b", 2_000, { turnRunning: true })], seen, "")).toEqual([]);
    expect(alertsFromChats([chat("c", 2_000)], seen, "")).toEqual([]);
  });

  it("counts a chat this browser has never seen as seen, so nothing old is announced", () => {
    const seen = chatSeenBaseline([chat("a", 3_000), chat("b", null)], { c: 9 });
    expect(seen).toEqual({ a: 3_000, b: 0, c: 9 });
  });
});

describe("alertsFromInbox", () => {
  it("says a paused routine is the owner's to look at, why, and who paused it", () => {
    const rows = [
      create(NotificationSchema, {
        id: 7n, kind: "routine", chatId: "chat_r", chatTitle: "PR digest", actor: "alice", detail: "Paused by an admin.",
      }),
      create(NotificationSchema, {
        id: 8n, kind: "routine", chatId: "chat_s", chatTitle: "Stale branches",
        detail: "5 runs failed within an hour. Look at the last one, then resume it.",
      }),
    ];
    const [byAdmin, byPodium] = alertsFromInbox(rows, "");
    expect(byAdmin).toMatchObject({
      level: "alert",
      title: "“PR digest” was paused",
      body: "Paused by an admin. By alice.",
      href: "/agent/chat/chat_r",
      action: "Open routine",
    });
    expect(byPodium?.body).toBe("5 runs failed within an hour. Look at the last one, then resume it.");
  });

  it("leaves out a routine notice that was read, or whose chat is open", () => {
    const row = create(NotificationSchema, { id: 7n, kind: "routine", chatId: "chat_r", detail: "x" });
    expect(alertsFromInbox([{ ...row, read: true }], "")).toEqual([]);
    expect(alertsFromInbox([row], "chat_r")).toEqual([]);
  });

  it("names a question's ticket, quotes it, and is answered inline into its conversation", () => {
    const row = create(NotificationSchema, {
      id: 12n, kind: "question", chatId: "chat_t", chatTitle: "ENG-12 Export is slow",
      detail: "Which region is slow?", linearIdentifier: "ENG-12", linearTitle: "Export is slow",
    });
    const [q] = alertsFromInbox([row], "");
    expect(q).toMatchObject({
      key: "inbox:12",
      level: "alert",
      title: "Podium asks you about ENG-12 · Export is slow",
      body: "Which region is slow?",
      href: "/agent/chat/chat_t",
      action: "Open conversation",
      reply: { chatId: "chat_t", notificationId: "12" },
    });
  });

  it("sends a review request to the pull request on GitHub, or to its chat when there is one", () => {
    const row = create(NotificationSchema, {
      id: 31n, kind: "review", actor: "dana", detail: "Fix tax rounding",
      pullRef: "acme/shop#12", pullUrl: "https://github.com/acme/shop/pull/12",
    });
    expect(alertsFromInbox([row], "")[0]).toMatchObject({
      level: "alert",
      kind: "review",
      title: "Review requested: Fix tax rounding",
      body: "dana asked for your review of acme/shop#12.",
      href: "https://github.com/acme/shop/pull/12",
      action: "Review on GitHub",
      dismissId: "31",
    });
    const withChat = { ...row, chatId: "chat_pr" };
    // Reading the conversation is not the review: the row stays while it is open.
    for (const open of ["", "chat_pr"]) {
      expect(alertsFromInbox([withChat], open)[0]).toMatchObject({ href: "/agent/chat/chat_pr", action: "Open conversation" });
    }
    expect(alertsFromInbox([{ ...row, read: true }], "")).toEqual([]);
  });

  it("says a reminder that came due, opens its conversation, and is dismissed from the inbox", () => {
    const row = create(NotificationSchema, {
      id: 21n, kind: "reminder", chatId: "chat_r", chatTitle: "Release", detail: "check #42's CI", reminderId: "rmd_1",
    });
    expect(alertsFromInbox([row], "")[0]).toMatchObject({
      key: "inbox:21",
      level: "alert",
      title: "Reminder · “Release”",
      body: "check #42's CI",
      href: "/agent/chat/chat_r",
      action: "Open conversation",
      dismissId: "21",
    });
    // Said in the conversation on screen: it is in front of them already.
    expect(alertsFromInbox([row], "chat_r")).toEqual([]);
  });

  it("keeps a reminder with no conversation whatever page is open", () => {
    const row = create(NotificationSchema, { id: 22n, kind: "reminder", chatId: "", detail: "renew the domain" });
    for (const open of ["", "chat_x"]) {
      const [draft] = alertsFromInbox([row], open);
      expect(draft).toMatchObject({ title: "Reminder", body: "renew the domain", href: "", action: "", dismissId: "22" });
    }
    expect(onScreen(row, "")).toBe(false);
    expect(alertsFromInbox([{ ...row, read: true }], "")).toEqual([]);
  });

  it("keeps an unanswered question while its conversation is open, and drops an answered one", () => {
    const row = create(NotificationSchema, { id: 12n, kind: "question", chatId: "chat_t", detail: "?" });
    expect(alertsFromInbox([row], "chat_t")).toHaveLength(1);
    expect(alertsFromInbox([{ ...row, read: true }], "chat_t")).toEqual([]);
  });

  it("falls back to the chat's title for a question whose ticket the webhooks never named", () => {
    const row = create(NotificationSchema, { id: 13n, kind: "question", chatId: "chat_p", chatTitle: "Q4 launch" });
    expect(alertsFromInbox([row], "")[0]?.title).toBe("Podium asks you in “Q4 launch”");
  });

  it("answers a web chat's question here, and a Slack or GitHub one where it was asked", () => {
    const at = (chatOrigin: string) =>
      alertsFromInbox(
        [create(NotificationSchema, { id: 14n, kind: "question", chatId: "chat_w", chatTitle: "Ship it", detail: "Which branch?", chatOrigin })],
        "",
      )[0];
    expect(at("web")).toMatchObject({
      title: "Podium asks you in “Ship it”", reply: { chatId: "chat_w", notificationId: "14", issue: false },
    });
    expect(alertsFromInbox([create(NotificationSchema, { id: 15n, kind: "question", chatId: "c", chatTitle: "Ship it" })], "", "AI Buddy")[0]?.title)
      .toBe("AI Buddy asks you in “Ship it”");
    expect(at("linear")?.reply?.issue).toBe(true);
    expect(at("slack")).toMatchObject({ title: "Podium asks you in Slack, in “Ship it”", dismissId: "14" });
    expect(at("slack")?.reply).toBeUndefined();
    expect(at("github")?.title).toBe("Podium asks you on GitHub, in “Ship it”");
  });

  it("is one row per question: the next poll updates it, and the answer resolves it", () => {
    const draft = alertsFromInbox(
      [create(NotificationSchema, { id: 12n, kind: "question", chatId: "chat_t", detail: "Which region?" })],
      "",
    );
    const first = mergeNotifications([], draft, now);
    const again = mergeNotifications(
      first,
      alertsFromInbox(
        [create(NotificationSchema, { id: 12n, kind: "question", chatId: "chat_t", detail: "And since when?" })],
        "",
      ),
      now + 1000,
    );
    expect(again).toHaveLength(1);
    expect(again[0]).toMatchObject({ body: "And since when?", reply: { chatId: "chat_t" } });
    const answered = mergeNotifications(again, [], now + 2000);
    expect(answered[0]?.resolvedAt).toBe(now + 2000);
  });
});
