import { useQuery } from "@tanstack/react-query";
import type { McpServer } from "../gen/podium/agent/v1/agent_pb";
import { SecretScope } from "../gen/podium/v1/secret_pb";
import type { PlaybookAccess, Role, ServiceAccount } from "../gen/podium/v1/user_pb";
import { agent, secrets, users } from "./client";
import { useViewer } from "./identity";
import { areaLabel, playbookAccessKey } from "./permissions";

/** serviceAccountsKey is the query key of UserService.ListServiceAccounts. */
export const serviceAccountsKey = ["service-accounts"];

export const serviceMcpKey = (login: string) => ["agent", "mcp", login] as const;
export const serviceGitHubKey = (login: string) => ["agent", "github-account", login] as const;
export const serviceSecretsKey = (login: string) => ["secrets", login] as const;
export const profileKey = ["agent", "profile"] as const;

/** SERVICE_NAME_RE is store.serviceAccountNameRE: what CreateServiceAccount accepts. */
export const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const SERVICE_DESCRIPTION_MAX = 200;

/** nameProblem says what is wrong with a new service account's name, or nothing. */
export function nameProblem(name: string, taken: string[]): string | undefined {
  if (name === "") return undefined;
  if (!/^[a-z]/.test(name)) return "Start it with a lowercase letter.";
  if (/[^a-z0-9-]/.test(name)) return "Use only lowercase letters, digits and dashes.";
  if (name.length < 2) return "Make it at least 2 characters.";
  if (name.length > 40) return "Keep it to 40 characters.";
  if (taken.includes(name)) return `There is already a service account named ${name}.`;
  return SERVICE_NAME_RE.test(name) ? undefined : "That name can't be used.";
}

/** connectionSecret is a credential a connection keeps for itself, shown with it and not as a secret. */
export function connectionSecret(name: string): boolean {
  return name === "github.token" || name.startsWith("mcp.") || name.startsWith("model.");
}

/** runsForOf is the playbooks that run as login for people without a Podium account. */
export function runsForOf(access: PlaybookAccess[], login: string): string[] {
  return access
    .filter((a) => a.outsiders === "service" && a.runAs === login)
    .map((a) => a.playbook)
    .sort();
}

/**
 * accessSummary is one line of what some permissions and restricted playbooks give: the areas
 * edited and viewed, and the playbooks run.
 */
export function accessSummary(permissions: Record<string, string>, playbooks: string[], none: string): string {
  const edits: string[] = [];
  const views: string[] = [];
  for (const [area, level] of Object.entries(permissions)) {
    if (level === "edit") edits.push(areaLabel(area));
    else if (level === "view") views.push(areaLabel(area));
  }
  const parts = [
    edits.length ? `Edits ${edits.join(", ")}` : "",
    views.length ? `Views ${views.join(", ")}` : "",
    playbooks.length ? `Runs ${playbooks.map((p) => `/${p}`).join(", ")}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : none;
}

/** grantedPlaybooks is the restricted playbooks any of these roles opens. */
export function grantedPlaybooks(roleIds: string[], access: PlaybookAccess[]): string[] {
  return access.filter((a) => a.restricted && roleIds.some((id) => a.grants[id])).map((a) => a.playbook);
}

/** roleSummary is one line of what a role gives. */
export function roleSummary(role: Role, access: PlaybookAccess[]): string {
  return accessSummary(role.permissions, grantedPlaybooks([role.id], access), role.description || "Gives nothing yet.");
}

export type NeedState = "ok" | "missing";

/** Need is one thing a playbook asks of whoever it runs as, and whether this account has it. */
export type Need = { kind: "mcp" | "secret"; name: string; state: NeedState; detail: string };

export type PlaybookNeeds = { playbook: string; needs: Need[]; known: boolean };

/**
 * mcpNeed is conductor.pickMCPServer read for a service account: its own server of the name
 * first, then the organization's only when that one is shared as a fallback.
 */
export function mcpNeed(name: string, login: string, servers: McpServer[]): Need {
  const own = servers.find((s) => s.owner === login && s.name === name);
  if (own) {
    if (!own.enabled) return { kind: "mcp", name, state: "missing", detail: "Its own, but turned off." };
    if (own.authKind === "oauth" && !own.tokenSet) {
      return { kind: "mcp", name, state: "missing", detail: "Its own, but its sign-in never finished." };
    }
    const how =
      own.authKind === "oauth" && own.tokenSet
        ? `signed in${own.account ? ` as ${own.account}` : ""}`
        : own.tokenSet
          ? `with a token${own.tokenHint ? ` ···${own.tokenHint}` : ""}`
          : "with no credential";
    return { kind: "mcp", name, state: "ok", detail: `Its own, ${how}.` };
  }
  const shared = servers.find((s) => !s.owner && s.name === name);
  if (!shared) return { kind: "mcp", name, state: "missing", detail: "No server of this name is registered." };
  if (!shared.fallback) {
    return {
      kind: "mcp",
      name,
      state: "missing",
      detail: "The organization's isn't shared with those who have none, and it has none of its own.",
    };
  }
  if (!shared.enabled) return { kind: "mcp", name, state: "missing", detail: "The organization's is turned off." };
  return { kind: "mcp", name, state: "ok", detail: "The organization's, shared with whoever has none of their own." };
}

/** needsOf is what one playbook asks of whoever it runs as, against what login holds. */
export function needsOf(
  def: { mcpServers: string[]; userSecrets: { name: string }[] },
  login: string,
  servers: McpServer[],
  secretNames: Set<string>,
): Need[] {
  return [
    ...def.mcpServers.map((m) => mcpNeed(m, login, servers)),
    ...def.userSecrets.map(
      (s): Need =>
        secretNames.has(s.name)
          ? { kind: "secret", name: s.name, state: "ok", detail: "Set." }
          : { kind: "secret", name: s.name, state: "missing", detail: "Not set, so its turns fail before they start." },
    ),
  ];
}

/**
 * useAccountNeeds is whether one service account holds what one saved playbook asks of it, for
 * the playbook's "Runs as".
 */
export function useAccountNeeds(login: string, playbook: string) {
  const viewer = useViewer();
  const on = Boolean(viewer?.agentEnabled) && login !== "" && playbook !== "";
  const profile = useQuery({ queryKey: profileKey, queryFn: () => agent.getProfile({}), enabled: on });
  const mcp = useQuery({
    queryKey: serviceMcpKey(login),
    queryFn: () => agent.listMcpServers({ forLogin: login }),
    enabled: on,
  });
  const held = useQuery({
    queryKey: serviceSecretsKey(login),
    queryFn: () => secrets.listSecrets({ owner: login }),
    enabled: on,
  });
  const def = profile.data?.playbooks.find((p) => p.name === playbook);
  const secretNames = new Set(
    (held.data?.secrets ?? []).filter((s) => s.scope === SecretScope.PERSONAL && s.owner === login).map((s) => s.name),
  );
  const queries = [profile, mcp, held];
  const needs = def ? needsOf(def, login, mcp.data?.servers ?? [], secretNames) : [];
  return {
    on,
    known: def !== undefined,
    needs,
    missing: needs.filter((n) => n.state === "missing"),
    loading: on && queries.some((q) => q.isPending),
    error: queries.find((q) => q.error)?.error ?? undefined,
  };
}

/**
 * useServiceAccountReadiness checks what each playbook that runs as the account asks of it
 * (its MCP servers and user_secrets) against what the account holds.
 */
export function useServiceAccountReadiness(account: ServiceAccount) {
  const viewer = useViewer();
  const conductor = Boolean(viewer?.agentEnabled) && account.manageable;
  const access = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const profile = useQuery({ queryKey: profileKey, queryFn: () => agent.getProfile({}), enabled: conductor });
  const mcp = useQuery({
    queryKey: serviceMcpKey(account.login),
    queryFn: () => agent.listMcpServers({ forLogin: account.login }),
    enabled: conductor,
  });
  const held = useQuery({
    queryKey: serviceSecretsKey(account.login),
    queryFn: () => secrets.listSecrets({ owner: account.login }),
    enabled: account.manageable,
  });

  const runsFor = runsForOf(access.data?.access ?? [], account.login);
  const secretNames = new Set(
    (held.data?.secrets ?? [])
      .filter((s) => s.scope === SecretScope.PERSONAL && s.owner === account.login)
      .map((s) => s.name),
  );
  const servers = mcp.data?.servers ?? [];
  const definitions = profile.data?.playbooks ?? [];

  const playbooks: PlaybookNeeds[] = runsFor.map((name) => {
    const def = definitions.find((p) => p.name === name);
    if (!def) return { playbook: name, needs: [], known: false };
    return { playbook: name, needs: needsOf(def, account.login, servers, secretNames), known: true };
  });

  const queries = [access, ...(conductor ? [profile, mcp] : []), ...(account.manageable ? [held] : [])];
  const missing = playbooks.reduce((n, p) => n + p.needs.filter((x) => x.state === "missing").length, 0);
  // neededSecrets is each secret a playbook asks for, with the playbooks that ask.
  const neededSecrets = new Map<string, string[]>();
  for (const p of playbooks) {
    for (const n of p.needs) {
      if (n.kind === "secret") neededSecrets.set(n.name, [...(neededSecrets.get(n.name) ?? []), p.playbook]);
    }
  }
  return {
    runsFor,
    playbooks,
    missing,
    /** checked is false while what it holds can't be read: the conductor is off or a read failed. */
    checked: conductor && account.manageable && queries.every((q) => q.isSuccess),
    loading: queries.some((q) => q.isPending),
    error: queries.find((q) => q.error)?.error ?? undefined,
    servers,
    secretNames,
    neededSecrets,
  };
}

export type Readiness = ReturnType<typeof useServiceAccountReadiness>;
