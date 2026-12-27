import type { AuditEntry } from "../gen/podium/v1/audit_pb";
import { toDate } from "./format";

/**
 * Audit log categories. Each is the action prefixes the server filters on
 * (AuditService.ListAuditLog). "Everything" is every change somebody made, and leaves out
 * what tasks read for themselves, which is one row per task and would bury the rest.
 */
export type AuditCategory = { id: string; label: string; prefixes: string[]; hint?: string };

const SECRET_CHANGES = [
  "secret.set",
  "secret.delete",
  "secret.rotate",
  "registry.set",
  "registry.delete",
  "sandbox_provider.set",
  "sandbox_provider.delete",
];
const SECRET_USE = ["secret.resolve", "secret.read", "registry.resolve", "sandbox_provider.resolve"];

const NAMED: AuditCategory[] = [
  { id: "people", label: "People and roles", prefixes: ["user.", "role."] },
  { id: "playbooks", label: "Playbook access", prefixes: ["playbook."] },
  { id: "service-accounts", label: "Service accounts", prefixes: ["service_account.", "identity.run_as"] },
  { id: "acting", label: "Acting for others", prefixes: ["identity."] },
  { id: "secrets", label: "Secrets and logins", prefixes: SECRET_CHANGES },
  { id: "chats", label: "Chats and sharing", prefixes: ["chat."] },
  { id: "routines", label: "Routines", prefixes: ["routine."] },
  { id: "snapshots", label: "Snapshots", prefixes: ["snapshot.", "sandbox_snapshot."] },
  {
    id: "secret-use",
    label: "Secrets tasks read",
    prefixes: SECRET_USE,
    hint: "One row each time a task or the assistant was handed secrets. Left out of Everything.",
  },
];

export const AUDIT_CATEGORIES: AuditCategory[] = [
  {
    id: "all",
    label: "Everything",
    prefixes: [...new Set(NAMED.filter((c) => c.id !== "secret-use").flatMap((c) => c.prefixes))],
  },
  ...NAMED,
];

export function auditCategory(id: string | null | undefined): AuditCategory {
  return AUDIT_CATEGORIES.find((c) => c.id === id) ?? AUDIT_CATEGORIES[0];
}

/** Names the log can put on logins and role ids; whatever it can't name, it shows as is. */
export type AuditNames = { person: (login: string) => string; role: (id: string) => string | undefined };

/** The subject's own page, and the link's text. */
export type AuditLink = { to: string; label: string };

export type AuditLine = {
  /** What happened, without who did it: "Changed the role Ops". */
  what: string;
  /** The subject's own page, when it has one. */
  link?: AuditLink;
};

const SERVICE_PREFIX = "service:";

/** actorLabel names who did it: a person, a service account, or Podium itself. */
export function actorLabel(actor: string, names: AuditNames): string {
  if (actor === "" || actor === "system") return "Podium";
  if (actor === "scheduler") return "The scheduler";
  // "agent" is the conductor on the local transport; "local" is whoever holds the local token.
  if (actor === "conductor" || actor === "agent") return "The assistant";
  if (actor === "local") return "The local token";
  if (actor === "unknown") return "Unknown";
  if (actor === "nodes") return "A node";
  if (actor === "dev-token") return "The dev token";
  if (actor.startsWith(SERVICE_PREFIX)) return actor.slice(SERVICE_PREFIX.length);
  return names.person(actor);
}

/** isMachine says the actor is Podium rather than somebody: no filter by them is offered. */
export function isMachine(actor: string): boolean {
  return ["", "system", "scheduler", "conductor", "agent", "nodes", "dev-token", "unknown"].includes(actor);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}
function list(v: unknown): string[] {
  return Array.isArray(v) ? v.map(str).filter(Boolean) : [];
}
function joined(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const BUILTIN: Record<string, string> = { owner: "Owner", admin: "Admin", member: "Member" };
const ACCESS: Record<string, string> = {
  restricted: "only the people it's shared with",
  org: "everybody in the organization",
  link: "anybody with the link",
};
const OUTSIDERS: Record<string, string> = {
  "": "to follow the Identity setting for people without a Podium account",
  refuse: "to never run for people without a Podium account",
  podium: "to run for people without a Podium account as the organization",
  service: "to run for people without a Podium account as the service account",
};
const VIA: Record<string, string> = { slack: "Slack", linear: "Linear", github: "GitHub" };

export function parseDetails(json: string): Record<string, unknown> {
  if (!json) return {};
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function playbookLink(name: string): AuditLink | undefined {
  return name ? { to: `/agent/playbooks/${encodeURIComponent(name)}`, label: "Open the playbook" } : undefined;
}
function accountLink(login: string): AuditLink | undefined {
  if (!login.startsWith(SERVICE_PREFIX)) return undefined;
  const name = login.slice(SERVICE_PREFIX.length);
  return { to: `/org/settings/service-accounts/${encodeURIComponent(name)}`, label: "Open the account" };
}
function roleLink(id: string): AuditLink {
  return { to: `/org/settings/roles/${encodeURIComponent(id)}`, label: "Open the role" };
}

/**
 * describeAudit turns one entry into a sentence. An action it doesn't know still reads:
 * its action string and subject, so a new kind of row is never hidden.
 */
export function describeAudit(e: Pick<AuditEntry, "action" | "subject" | "detailsJson">, names: AuditNames): AuditLine {
  const d = parseDetails(e.detailsJson);
  const s = e.subject;
  const who = (login: string) => actorLabel(login, names);
  const roleName = (id: string) => names.role(id) ?? str(d.name) ?? "";
  switch (e.action) {
    case "user.role.set": {
      const to = BUILTIN[str(d.role)] ?? str(d.role);
      const was = list(d.was).map((r) => BUILTIN[r] ?? r);
      return { what: `Made ${who(s)} ${to}${was.length ? ` (was ${joined(was)})` : ""}` };
    }
    case "user.custom_roles.set": {
      const named = list(d.roles).map((id) => names.role(id) ?? "a deleted role");
      const subject = s.startsWith(SERVICE_PREFIX) ? `the service account ${who(s)}` : who(s);
      return {
        what: named.length
          ? `Gave ${subject} the custom ${named.length === 1 ? "role" : "roles"} ${joined(named)}`
          : `Took every custom role from ${subject}`,
        link: accountLink(s),
      };
    }
    case "role.create":
    case "role.update": {
      const live = names.role(s);
      return {
        what: `${e.action === "role.create" ? "Created" : "Changed"} the role ${roleName(s) || s}`,
        link: live ? roleLink(s) : undefined,
      };
    }
    case "role.delete":
      return { what: `Deleted the role ${str(d.name) || s}` };
    case "playbook.access.set": {
      const grants = d.grants && typeof d.grants === "object" ? Object.keys(d.grants) : [];
      return {
        what:
          d.restricted === true
            ? `Restricted ${s} to ${plural(grants.length, "role")}`
            : `Opened ${s} to everybody who may use playbooks`,
        link: playbookLink(s),
      };
    }
    case "playbook.outsiders.set": {
      const rule = OUTSIDERS[str(d.outsiders)] ?? `to ${str(d.outsiders)} for people without a Podium account`;
      const as = str(d.outsiders) === "service" && str(d.run_as) ? ` ${who(str(d.run_as))}` : "";
      return { what: `Set ${s} ${rule}${as}`, link: playbookLink(s) };
    }
    case "service_account.create":
      return { what: `Created the service account ${who(s)}`, link: accountLink(s) };
    case "service_account.update":
      return { what: `Changed the description of the service account ${who(s)}`, link: accountLink(s) };
    case "service_account.delete":
      return { what: `Deleted the service account ${who(s)}` };
    case "identity.run_as": {
      const via = VIA[str(d.via)] ?? str(d.via);
      return {
        what: `Ran ${str(d.playbook) || "a playbook"} for ${str(d.requester) || "somebody without a Podium account"}${via ? ` on ${via}` : ""}`,
        link: playbookLink(str(d.playbook)),
      };
    }
    case "identity.on_behalf": {
      const apps = list(d.apps).map((a) => (a === "github" ? "GitHub App" : a === "linear" ? "Linear app" : a));
      const via = VIA[str(d.via)] ?? str(d.via);
      return {
        what: `Wrote as the organization's ${joined(apps) || "apps"} for ${str(d.requester) || "somebody"}${via ? ` on ${via}` : ""}`,
      };
    }
    case "secret.set": {
      const owner = str(d.owner);
      const v = str(d.version);
      return {
        what: `Set the secret ${s}${owner ? ` for ${who(owner)}` : ""}${v ? ` (version ${v})` : ""}`,
        link: accountLink(owner),
      };
    }
    case "secret.delete": {
      const owner = str(d.owner);
      return { what: `Deleted the secret ${s}${owner ? ` of ${who(owner)}` : ""}`, link: accountLink(owner) };
    }
    case "secret.rotate":
      return { what: `Re-encrypted the secrets under a new key` };
    case "secret.resolve":
      return { what: `Handed a task its secrets: ${joined(list(d.names)) || "none"}`, link: taskLink(s) };
    case "secret.read":
      return { what: `Read the secret ${s}` };
    case "registry.set":
      return { what: `Set the registry login for ${s}` };
    case "registry.delete":
      return { what: `Removed the registry login for ${s}` };
    case "registry.resolve":
      return { what: `Handed a task its registry logins: ${joined(list(d.hosts)) || "none"}`, link: taskLink(s) };
    case "sandbox_provider.set":
      return { what: `Set the sandbox provider ${s}` };
    case "sandbox_provider.delete":
      return { what: `Removed the sandbox provider ${s}` };
    case "sandbox_provider.resolve":
      return { what: `Handed a node the sandbox provider ${s}` };
    case "chat.start":
      return { what: "Started a chat from another one", link: chatLink(s) };
    case "chat.share":
      return {
        what: `Shared a chat with ${who(str(d.login))}${str(d.role) ? ` as ${str(d.role)}` : ""}`,
        link: chatLink(s),
      };
    case "chat.unshare":
      return { what: `Stopped sharing a chat with ${who(str(d.login))}`, link: chatLink(s) };
    case "chat.general_access":
      return { what: `Opened a chat to ${ACCESS[str(d.access)] ?? str(d.access)}`, link: chatLink(s) };
    case "chat.link_reset":
      return { what: "Reset a chat's link, so the old one stops working", link: chatLink(s) };
    case "chat.join":
      return { what: "Joined a chat", link: chatLink(s) };
    case "chat.leave":
      return { what: "Left a chat", link: chatLink(s) };
    case "chat.delete":
      return { what: "Deleted a chat" };
    case "routine.create":
    case "routine.update":
    case "routine.delete":
    case "routine.pause":
    case "routine.resume":
    case "routine.run":
    case "routine.cancel": {
      const verb = {
        "routine.create": "Created",
        "routine.update": "Changed",
        "routine.delete": "Deleted",
        "routine.pause": "Paused",
        "routine.resume": "Resumed",
        "routine.run": "Ran",
        "routine.cancel": "Stopped a run of",
      }[e.action];
      const name = str(d.name);
      return {
        what: `${verb} the routine ${name || s}${e.action === "routine.run" ? " by hand" : ""}`,
        link: e.action === "routine.delete" ? undefined : { to: `/agent/routines/${encodeURIComponent(s)}`, label: "Open the routine" },
      };
    }
    case "routine.limits":
      return { what: "Changed how many routines each person may have" };
    case "snapshot.delete":
    case "sandbox_snapshot.delete":
      return { what: "Deleted a snapshot" };
    case "snapshot.retention.set":
    case "sandbox_snapshot.retention.set":
      return { what: "Changed how long snapshots are kept" };
    default:
      return { what: s ? `${e.action} — ${s}` : e.action };
  }
}

function chatLink(id: string): AuditLink | undefined {
  return id ? { to: `/agent/chat/${encodeURIComponent(id)}`, label: "Open the chat" } : undefined;
}
function taskLink(id: string): AuditLink | undefined {
  return id ? { to: `/tasks/${encodeURIComponent(id)}`, label: "Open the task" } : undefined;
}

/** detailRows is the entry's details as label and value, for the row's disclosure. */
export function detailRows(json: string): [string, string][] {
  const d = parseDetails(json);
  return Object.entries(d)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => [k.replace(/_/g, " "), typeof v === "string" ? v : JSON.stringify(v)]);
}

/** auditLogPath is the audit log filtered on a subject, for "See its history" links. */
export function auditLogPath(filter: { subject?: string; actor?: string; category?: string }): string {
  const q = new URLSearchParams();
  if (filter.category) q.set("category", filter.category);
  if (filter.actor) q.set("actor", filter.actor);
  if (filter.subject) q.set("subject", filter.subject);
  const qs = q.toString();
  return `/org/settings/audit${qs ? `?${qs}` : ""}`;
}

export type AuditDay = { key: string; label: string; entries: AuditEntry[] };

/** byDay groups entries, newest first, under Today, Yesterday or their date. */
export function byDay(entries: AuditEntry[], now = new Date()): AuditDay[] {
  const days: AuditDay[] = [];
  const today = startOfDay(now);
  for (const e of entries) {
    const at = toDate(e.at);
    const start = at ? startOfDay(at) : 0;
    const key = String(start);
    let day = days[days.length - 1];
    if (!day || day.key !== key) {
      const diff = Math.round((today - start) / 86_400_000);
      const label = !at
        ? "Undated"
        : diff === 0
          ? "Today"
          : diff === 1
            ? "Yesterday"
            : at.toLocaleDateString([], {
                weekday: "short",
                month: "short",
                day: "numeric",
                year: at.getFullYear() === now.getFullYear() ? undefined : "numeric",
              });
      day = { key, label, entries: [] };
      days.push(day);
    }
    day.entries.push(e);
  }
  return days;
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
