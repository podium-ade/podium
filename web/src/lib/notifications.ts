import type { Chat, Notification, ProviderSettings } from "../gen/podium/agent/v1/agent_pb";
import type { ChatSeen } from "./chatSeen";
import { PROVIDERS } from "./agents";
import { keyRefused, oauthExpired } from "./providerCredential";
import { brandName } from "./brand";

/** How many resolved alerts this browser keeps. Open ones are never dropped to make room. */
export const RESOLVED_KEEP = 50;

const STORAGE_KEY = "podium.notifications.v1";

/** NotificationLevel is the three looks the inbox renders.
 * alert: a person can fix it. standard: worth knowing, nothing to do.
 * error: Podium itself failed. Nothing raises an error yet. */
export type NotificationLevel = "error" | "alert" | "standard";

export const NOTIFICATION_LEVELS: readonly NotificationLevel[] = ["error", "alert", "standard"];

export type AppNotification = {
  id: string;
  /** key groups one ongoing condition, so a still-open alert is not recorded twice. */
  key: string;
  level: NotificationLevel;
  title: string;
  body: string;
  href: string;
  action: string;
  createdAt: number;
  readAt?: number;
  resolvedAt?: number;
  /** reply is set on a question the assistant asked the viewer: the inbox answers it inline,
   * by sending to the conversation it was asked in. */
  reply?: NotificationReply;
  /** dismissId is the conductor's inbox row a reminder is. Dismiss marks it read, which
   * resolves it in every browser; a reminder with no conversation has nothing else to open. */
  dismissId?: string;
  /** kind is what the row is about, for the mark Home draws beside it. Rows stored before it
   * existed have none. */
  kind?: NotificationKind;
};

/** NotificationKind is what a notification is about: a model credential, a reply in a chat, or
 * one of the conductor's inbox kinds. */
export type NotificationKind = "model" | "reply" | "question" | "reminder" | "routine" | "mention" | "share" | "review";

/** NotificationReply is where an inline answer goes, and the server row it closes. */
export type NotificationReply = {
  chatId: string;
  /** notificationId is the conductor's inbox row, which Dismiss marks read. */
  notificationId: string;
  /** issue is a Linear ticket's conversation, where the answer is also posted as a comment. */
  issue?: boolean;
};

export type AlertDraft = Omit<AppNotification, "id" | "createdAt" | "readAt" | "resolvedAt">;

/**
 * alertsFromProviders is the live set. History is everything this browser has already recorded.
 * scope says whose credentials these are: the global ones keep the key they always had, and the
 * viewer's own get a key of their own so the two never resolve each other.
 */
export function alertsFromProviders(
  providers: readonly ProviderSettings[] | undefined,
  now = Date.now(),
  scope: "global" | "personal" = "global",
): AlertDraft[] {
  const drafts: AlertDraft[] = [];
  for (const provider of PROVIDERS) {
    const row = providers?.find((p) => p.provider === provider.id);
    if (keyRefused(row)) {
      drafts.push({
        key:
          scope === "personal"
            ? `provider-key-refused:personal:${provider.id}`
            : `provider-key-refused:${provider.id}`,
        level: "alert",
        title: `${provider.name} is refusing the API key`,
        body:
          "The provider stopped accepting the stored key — it expired or was revoked. Turns that use it are stopped before they start until a working key is saved.",
        href: "/agent/settings/models",
        action: "Replace key",
        kind: "model",
      });
      continue;
    }
    if (!oauthExpired(row, now)) continue;
    drafts.push({
      key:
        scope === "personal"
          ? `provider-oauth-expired:personal:${provider.id}`
          : `provider-oauth-expired:${provider.id}`,
      level: "alert",
      title: `Sign in to ${provider.models} again`,
      body:
        "The subscription token expired and could not be renewed. Chats that use this model fail until you sign in again.",
      href: "/agent/settings/models",
      action: "Sign in again",
      kind: "model",
    });
  }
  return drafts;
}

/** ChatSeenBaseline is what a chat this browser has never seen counts as: already seen. */
export function chatSeenBaseline(chats: readonly Chat[], seen: ChatSeen): ChatSeen {
  const next = { ...seen };
  for (const chat of chats) {
    const at = chat.lastMessageAt ? Number(chat.lastMessageAt.seconds) * 1000 + Math.floor(chat.lastMessageAt.nanos / 1e6) : 0;
    if (next[chat.id] === undefined) next[chat.id] = at;
  }
  return next;
}

/**
 * alertsFromChats is a notice per chat with a message newer than this browser has seen — an
 * answer, or a delegated task's report, that arrived while the person was elsewhere. The chat
 * open on screen and one still answering are left out: the first is being read, the second is
 * not finished. So is one in `asking`, whose newest message is a question the inbox already has.
 */
export function alertsFromChats(
  chats: readonly Chat[],
  seen: ChatSeen,
  openChatId: string,
  asking: ReadonlySet<string> = new Set(),
): AlertDraft[] {
  const drafts: AlertDraft[] = [];
  for (const chat of chats) {
    if (!chat.lastMessageAt || chat.turnRunning || chat.id === openChatId || asking.has(chat.id)) continue;
    const at = Number(chat.lastMessageAt.seconds) * 1000 + Math.floor(chat.lastMessageAt.nanos / 1e6);
    const was = seen[chat.id];
    if (was === undefined || at <= was) continue;
    drafts.push({
      key: `chat-reply:${chat.id}:${at}`,
      level: "standard",
      title: `New in “${chat.title || "a chat"}”`,
      body: chat.preview,
      href: `/agent/chat/${chat.id}`,
      action: "Open",
      kind: "reply",
    });
  }
  return drafts;
}

/**
 * alertsFromInbox is the conductor's own inbox (phase 5): a chat shared with this person, a
 * message that mentioned them, a question an assistant asked them, a routine of theirs that
 * was paused, a reminder of theirs that came due, or a pull request that asks for their review. Unlike everything else here these are the SERVER's rows, so
 * every browser the person uses agrees; an unread one is an open alert, and it resolves when
 * it is marked read — which opening the chat does. The chat on screen is not announced.
 */
export function alertsFromInbox(
  rows: readonly Notification[],
  openChatId: string,
  brand: string = brandName(),
): AlertDraft[] {
  const drafts: AlertDraft[] = [];
  for (const n of rows) {
    // A question or a review request stays while its chat is on screen: it is open until acted
    // on, and dropping it there would resolve it in the history only to bring it back as new on
    // leaving.
    if (n.read || (onScreen(n, openChatId) && !waitsForAction(n))) continue;
    const chat = `“${n.chatTitle || "a chat"}”`;
    const who = n.actor || "Somebody";
    if (n.kind === "question") {
      // The assistant asked them something and waits. It is answered right here: the reply goes
      // to the conversation as theirs, and the row closes when the conversation hears from
      // anybody. A Slack thread's or a pull request's task hears only its own surface, so those
      // are answered there and can only be closed from here.
      const elsewhere = ELSEWHERE[n.chatOrigin] !== undefined;
      drafts.push({
        key: `inbox:${n.id}`,
        level: "alert",
        title: questionTitle(n, brand),
        body: n.detail || "Open the conversation to see the question.",
        href: `/agent/chat/${n.chatId}`,
        action: "Open conversation",
        ...(elsewhere
          ? { dismissId: n.id.toString() }
          : { reply: { chatId: n.chatId, notificationId: n.id.toString(), issue: n.chatOrigin === "linear" } }),
        kind: "question",
      });
      continue;
    }
    if (n.kind === "review") {
      // Somebody asked for their review by name. It closes when they give it on GitHub. Podium's
      // conversation about the pull request is the way in when there is one they may open.
      drafts.push({
        key: `inbox:${n.id}`,
        level: "alert",
        title: `Review requested: ${n.detail || n.pullRef}`,
        body: n.actor ? `${n.actor} asked for your review of ${n.pullRef}.` : `${n.pullRef} is waiting for your review.`,
        href: n.chatId ? `/agent/chat/${n.chatId}` : n.pullUrl,
        action: n.chatId ? "Open conversation" : "Review on GitHub",
        dismissId: n.id.toString(),
        kind: "review",
      });
      continue;
    }
    if (n.kind === "reminder") {
      // A reminder of theirs came due. One set in a conversation was said there too; one set
      // on the Reminders page has no conversation, and is closed here.
      drafts.push({
        key: `inbox:${n.id}`,
        level: "alert",
        title: n.chatId ? `Reminder · ${chat}` : "Reminder",
        body: n.detail,
        href: n.chatId ? `/agent/chat/${n.chatId}` : "",
        action: n.chatId ? "Open conversation" : "",
        dismissId: n.id.toString(),
        kind: "reminder",
      });
      continue;
    }
    if (n.kind === "routine") {
      // A routine of theirs was paused, by Podium (it kept failing, or reached its spend cap)
      // or by an admin. It needs them: it stays paused until they look and resume it.
      drafts.push({
        key: `inbox:${n.id}`,
        level: "alert",
        title: `${chat} was paused`,
        body: [n.detail || "Open the routine to see why.", n.actor ? `By ${n.actor}.` : ""].filter(Boolean).join(" "),
        href: `/agent/chat/${n.chatId}`,
        action: "Open routine",
        kind: "routine",
      });
      continue;
    }
    drafts.push({
      key: `inbox:${n.id}`,
      level: "standard",
      title: n.kind === "mention" ? `${who} mentioned you in ${chat}` : `${who} shared ${chat} with you`,
      body: n.kind === "mention" ? "Open the chat to see the message." : "It is in your chats under Shared with me.",
      href: `/agent/chat/${n.chatId}`,
      action: "Open",
      kind: n.kind === "mention" ? "mention" : "share",
    });
  }
  return drafts;
}

/**
 * onScreen is whether an inbox row is about the chat open now. A row with no chat (a reminder
 * set on the Reminders page) is about none, however the page is.
 */
export function onScreen(n: Pick<Notification, "chatId">, openChatId: string): boolean {
  return n.chatId !== "" && n.chatId === openChatId;
}

/** waitsForAction is whether an inbox row closes only when the viewer acts on it, and not by its
 * chat being looked at. */
export function waitsForAction(n: Pick<Notification, "kind">): boolean {
  return n.kind === "question" || n.kind === "review";
}

/** isExternal is whether a row's link leaves Podium: a pull request on GitHub. */
export function isExternal(href: string): boolean {
  return href.startsWith("https://");
}

/** ELSEWHERE is the surfaces whose questions are answered there, as a person says them. */
const ELSEWHERE: Record<string, string> = { slack: "in Slack", github: "on GitHub" };

/** questionTitle says who asks and where: the ticket a question is about ("ENG-12 · Export is
 * slow"), or the chat it was asked in. */
export function questionTitle(
  n: Pick<Notification, "linearIdentifier" | "linearTitle" | "chatTitle"> & { chatOrigin?: string },
  brand: string = brandName(),
): string {
  const ticket = [n.linearIdentifier, n.linearTitle].filter(Boolean).join(" · ");
  if (ticket) return `${brand} asks you about ${ticket}`;
  const where = ELSEWHERE[n.chatOrigin ?? ""];
  return `${brand} asks you${where ? ` ${where},` : ""} in “${n.chatTitle || "a chat"}”`;
}

/**
 * mergeNotifications folds the live set into the stored log.
 * An open row with the same key stays. A condition that cleared is marked resolved.
 * A condition that comes back after that is a new row, so the history keeps both.
 */
export function mergeNotifications(
  stored: readonly AppNotification[],
  current: readonly AlertDraft[],
  now: number,
): AppNotification[] {
  const next = stored.map((row) => ({ ...row }));
  const openKeys = new Set(current.map((alert) => alert.key));
  for (const alert of current) {
    const open = next.find((row) => row.key === alert.key && row.resolvedAt == null);
    if (open) {
      open.level = alert.level;
      open.title = alert.title;
      open.body = alert.body;
      open.href = alert.href;
      open.action = alert.action;
      if (alert.reply) open.reply = alert.reply;
      else delete open.reply;
      if (alert.dismissId) open.dismissId = alert.dismissId;
      else delete open.dismissId;
      if (alert.kind) open.kind = alert.kind;
      continue;
    }
    next.push({ ...alert, id: `${alert.key}:${now}`, createdAt: now });
  }
  for (const row of next) {
    if (row.resolvedAt == null && !openKeys.has(row.key)) row.resolvedAt = now;
  }
  const unresolved = next.filter((row) => row.resolvedAt == null);
  const resolved = next
    .filter((row) => row.resolvedAt != null)
    .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))
    .slice(0, RESOLVED_KEEP);
  return [...unresolved, ...resolved].sort((a, b) => b.createdAt - a.createdAt);
}

export function ago(at: number, now = Date.now()): string {
  const secs = Math.round((now - at) / 1000);
  if (secs < 10) return "just now";
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

type Listener = () => void;

const listeners = new Set<Listener>();
let cache: AppNotification[] | null = null;
const EMPTY: AppNotification[] = [];

function parseStored(raw: string | null): AppNotification[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isNotification).map(withLevel);
  } catch {
    return [];
  }
}

function withLevel(row: AppNotification): AppNotification {
  if (row.level === "error" || row.level === "alert" || row.level === "standard") return row;
  return { ...row, level: "alert" };
}

function isNotification(value: unknown): value is AppNotification {
  if (!value || typeof value !== "object") return false;
  const row = value as AppNotification;
  return (
    typeof row.id === "string" &&
    typeof row.key === "string" &&
    typeof row.title === "string" &&
    typeof row.body === "string" &&
    typeof row.href === "string" &&
    typeof row.action === "string" &&
    typeof row.createdAt === "number"
  );
}

export function readNotifications(): AppNotification[] {
  if (cache) return cache;
  cache = parseStored(typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY));
  return cache;
}

export function writeNotifications(rows: AppNotification[]) {
  cache = rows;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(rows));
  } catch {
    // A full or blocked store still shows the list for this page view.
  }
  for (const listener of listeners) listener();
}

export function subscribeNotifications(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notificationSnapshot(): AppNotification[] {
  return readNotifications();
}

export function notificationServerSnapshot(): AppNotification[] {
  return EMPTY;
}

export function sameNotifications(a: readonly AppNotification[], b: readonly AppNotification[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** resetNotificationsForTests drops the in-memory list and the browser store. */
export function resetNotificationsForTests() {
  cache = [];
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // jsdom always has localStorage; ignore a host that does not.
  }
  for (const listener of listeners) listener();
}
