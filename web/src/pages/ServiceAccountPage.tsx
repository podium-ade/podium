import { useState, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Bot, Check, KeyRound, Pencil, Plus } from "lucide-react";
import { BrandTile } from "../components/agent/BrandIcon";
import { ConnectDialog, McpServerList, type McpSeed } from "../components/agent/McpPanel";
import { Empty } from "../components/Empty";
import { Skeleton } from "../components/Skeleton";
import { useToast } from "../components/Toast";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Textarea } from "../components/ui/textarea";
import type { McpServer } from "../gen/podium/agent/v1/agent_pb";
import { SecretScope, type Secret } from "../gen/podium/v1/secret_pb";
import type { PlaybookAccess, Role, ServiceAccount } from "../gen/podium/v1/user_pb";
import { auditLogPath } from "../lib/audit";
import { agent, errorMessage, secrets, users } from "../lib/client";
import { relative } from "../lib/format";
import { githubCallbackURL, rememberGitHubPending } from "../lib/github";
import { useViewer } from "../lib/identity";
import { presetFor, serviceAccountPath, type McpReturn } from "../lib/mcp";
import { playbookAccessKey, union } from "../lib/permissions";
import { canManageInfra, canManageUsers } from "../lib/rbac";
import {
  SERVICE_DESCRIPTION_MAX,
  accessSummary,
  connectionSecret,
  grantedPlaybooks,
  roleSummary,
  serviceAccountsKey,
  serviceGitHubKey,
  serviceMcpKey,
  serviceSecretsKey,
  useServiceAccountReadiness,
  type Need,
  type Readiness,
} from "../lib/serviceAccounts";
import { useLeaveWarning } from "../lib/unsaved";
import { cn } from "../lib/utils";

const SERVICE_ACCOUNT_TABS = ["overview", "roles", "connections", "secrets"] as const;
type Tab = (typeof SERVICE_ACCOUNT_TABS)[number];

const LIST_PATH = "/org/settings/service-accounts";

/**
 * ServiceAccountPage is one service account, on a page of its own with a tab for each part:
 * whether it is ready for the playbooks that run as it, its roles, its connections and its
 * secrets. Each part is saved on its own, and says so; nothing is kept half-edited.
 */
export function ServiceAccountPage({ name, tab }: { name: string; tab: string }) {
  const query = useQuery({ queryKey: serviceAccountsKey, queryFn: () => users.listServiceAccounts({}) });
  const account = query.data?.accounts.find((a) => a.name === name);

  if (query.isPending) {
    return (
      <div className="flex flex-col gap-4 p-6" aria-busy="true">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (query.error) {
    return (
      <div className="p-6">
        <Alert variant="destructive" title="Could not read the service accounts">
          {errorMessage(query.error)}
        </Alert>
      </div>
    );
  }
  if (!account) {
    return (
      <Empty
        icon={Bot}
        title={`There is no service account named ${name}`}
        hint="It may have been deleted."
        action={
          <Button asChild variant="outline" size="sm">
            <Link to={LIST_PATH}>All service accounts</Link>
          </Button>
        }
      />
    );
  }
  if (!(SERVICE_ACCOUNT_TABS as readonly string[]).includes(tab)) {
    return <Navigate to={serviceAccountPath(name)} replace />;
  }
  return <AccountView key={account.login} account={account} tab={tab as Tab} />;
}

function AccountView({ account, tab }: { account: ServiceAccount; tab: Tab }) {
  const viewer = useViewer();
  const conductor = Boolean(viewer?.agentEnabled);
  const readiness = useServiceAccountReadiness(account);
  const rolesQuery = useQuery({ queryKey: ["roles"], queryFn: () => users.listRoles({}) });
  const accessQuery = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const roles = (rolesQuery.data?.roles ?? []).filter((r) => !r.builtin);
  const access = accessQuery.data?.access ?? [];
  const manage = account.manageable;
  // Connections and secrets are credentials: only those who may manage the account see them.
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "overview", label: "Overview" },
    { id: "roles", label: "Roles", count: account.customRoleIds.length },
    ...(manage && conductor
      ? [{ id: "connections" as const, label: "Connections", count: readiness.servers.filter((s) => s.owner === account.login).length }]
      : []),
    ...(manage
      ? [{ id: "secrets" as const, label: "Secrets", count: [...readiness.secretNames].filter((n) => !connectionSecret(n)).length }]
      : []),
  ];
  if (!tabs.some((t) => t.id === tab)) return <Navigate to={serviceAccountPath(account.name)} replace />;

  return (
    <div className="flex flex-col gap-5 p-6">
      <Header account={account} readiness={readiness} />
      <nav aria-label={`${account.name}'s sections`} className="flex gap-6 overflow-x-auto border-b border-border">
        {tabs.map((t) => (
          <Link
            key={t.id}
            to={serviceAccountPath(account.name, t.id === "overview" ? undefined : t.id)}
            aria-current={t.id === tab ? "page" : undefined}
            className={cn(
              "inline-flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-0.5 text-sm whitespace-nowrap",
              t.id === tab ? "border-accent font-semibold text-fg" : "border-transparent text-muted hover:text-fg",
            )}
          >
            {t.label}
            {t.count !== undefined ? (
              <span className="inline-grid h-5 min-w-5 place-items-center rounded-sm border border-line-strong px-1 text-xs font-bold text-fg tabular-nums">
                {t.count}
              </span>
            ) : null}
          </Link>
        ))}
      </nav>
      {tab === "overview" ? <Overview account={account} readiness={readiness} roles={roles} /> : null}
      {tab === "roles" ? <RolesTab account={account} roles={roles} access={access} /> : null}
      {tab === "connections" ? <ConnectionsTab account={account} /> : null}
      {tab === "secrets" ? <SecretsTab account={account} readiness={readiness} /> : null}
    </div>
  );
}

function Header({ account, readiness }: { account: ServiceAccount; readiness: Readiness }) {
  const admin = canManageInfra(useViewer());
  const [editing, setEditing] = useState(false);
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="flex min-w-0 flex-1 basis-[24rem] items-start gap-3.5">
        <span className="grid size-12 shrink-0 place-items-center rounded-md border border-line-strong bg-raised text-fg">
          <Bot aria-hidden className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-2xl leading-8 font-bold break-all">{account.name}</h2>
            <Badge>Service account</Badge>
            <Badge>Can&rsquo;t sign in</Badge>
          </div>
          <p className="mt-0.5 font-mono text-xs text-muted">{account.login}</p>
          <p className={cn("mt-1.5 max-w-prose text-sm", account.description ? "text-soft" : "text-muted italic")}>
            {account.description || "No description yet."}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <ReadinessBadge readiness={readiness} />
        {admin ? (
          <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
            <Pencil /> Edit details
          </Button>
        ) : null}
      </div>
      {editing ? <DetailsDialog account={account} onClose={() => setEditing(false)} /> : null}
    </div>
  );
}

/**
 * DetailsDialog edits what a service account is for. Its name is how the audit log and the
 * playbooks that run as it know it, so it is shown but can't change.
 */
function DetailsDialog({ account, onClose }: { account: ServiceAccount; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [description, setDescription] = useState(account.description);
  const changed = description.trim() !== account.description;
  const save = useMutation({
    mutationFn: () => users.updateServiceAccount({ login: account.login, description: description.trim() }),
    onSuccess: async () => {
      toast(`${account.name} saved.`, "ok");
      await qc.invalidateQueries({ queryKey: serviceAccountsKey });
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(o) => !o && !save.isPending && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <form
          className="flex flex-col gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (changed) save.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Edit {account.name}</DialogTitle>
            <DialogDescription>What it&rsquo;s for shows on its page and in the list of service accounts.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="sa-name">Name</Label>
            <Input id="sa-name" value={account.name} readOnly disabled className="font-mono" />
            <p className="text-xs text-muted">A name can&rsquo;t change: the audit log and its playbooks know it by it.</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <Label htmlFor="sa-description">What it&rsquo;s for</Label>
              <span className="text-xs text-muted tabular-nums">
                {description.length} / {SERVICE_DESCRIPTION_MAX}
              </span>
            </div>
            <Textarea
              id="sa-description"
              autoFocus
              value={description}
              rows={3}
              maxLength={SERVICE_DESCRIPTION_MAX}
              placeholder="Answers incident triage for people in #ops without a Podium account."
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          {save.error ? (
            <Alert variant="destructive" title="Not saved">
              {errorMessage(save.error)}
            </Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={!changed || save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ReadinessBadge({ readiness }: { readiness: Readiness }) {
  if (readiness.runsFor.length === 0) return <Badge>Runs for no playbook</Badge>;
  if (!readiness.checked) return null;
  return readiness.missing > 0 ? (
    <Badge variant="warn">
      {readiness.missing} {readiness.missing === 1 ? "thing" : "things"} missing
    </Badge>
  ) : (
    <Badge variant="ok">Ready</Badge>
  );
}

/** Card is one part of a tab: a title with what it is for, its one action, then its rows. */
function Card({
  title,
  hint,
  action,
  children,
  danger,
  labelId,
}: {
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  danger?: boolean;
  labelId: string;
}) {
  return (
    <section
      aria-labelledby={labelId}
      className={cn("overflow-hidden rounded-md border bg-panel", danger ? "border-err" : "border-border")}
    >
      <div className={cn("flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-5 py-4", children ? "border-b border-hairline" : "")}>
        <div className="min-w-0 flex-1 basis-80">
          <h3 id={labelId} className="text-base font-bold">
            {title}
          </h3>
          {hint ? <p className="mt-0.5 text-sm text-muted">{hint}</p> : null}
        </div>
        {action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

function GroupLabel({ children }: { children: ReactNode }) {
  return (
    <div className="border-b border-hairline bg-raised px-5 py-2 text-xs font-bold tracking-[0.06em] text-muted uppercase">
      {children}
    </div>
  );
}

function Row({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-hairline px-5 py-3.5 last:border-b-0", className)}>
      {children}
    </div>
  );
}

function StateIcon({ ok }: { ok: boolean }) {
  return ok ? (
    <Check role="img" aria-label="Done" className="size-4 shrink-0 text-ok" />
  ) : (
    <AlertCircle role="img" aria-label="Missing" className="size-4 shrink-0 text-err" />
  );
}

// ---------------------------------------------------------------------------------------
// Overview

function Overview({ account, readiness, roles }: { account: ServiceAccount; readiness: Readiness; roles: Role[] }) {
  const viewer = useViewer();
  const admin = canManageInfra(viewer);
  const conductor = Boolean(viewer?.agentEnabled);
  const gh = useQuery({
    queryKey: serviceGitHubKey(account.login),
    queryFn: () => agent.getGitHubAccount({ forLogin: account.login }),
    enabled: conductor && account.manageable,
  });
  const own = readiness.servers.filter((s) => s.owner === account.login);
  const shared = readiness.servers.filter((s) => !s.owner && s.fallback && s.enabled);
  const secretCount = [...readiness.secretNames].filter((n) => !connectionSecret(n)).length;
  const missingSecrets = [...readiness.neededSecrets.keys()].filter((n) => !readiness.secretNames.has(n)).length;
  const roleNames = account.customRoleIds.map((id) => roles.find((r) => r.id === id)?.name ?? id);
  const tile = (to: string, label: string, value: string, detail: string, warn?: boolean) => (
    <Link
      to={to}
      className="block rounded-md border border-border bg-panel px-4 py-3.5 text-fg no-underline hover:border-accent"
    >
      <span className="block text-xs font-bold tracking-[0.06em] text-muted uppercase">{label}</span>
      <span className="mt-1 block font-semibold">{value}</span>
      <span className={cn("block text-sm", warn ? "text-err" : "text-muted")}>{detail}</span>
    </Link>
  );

  return (
    <div className="flex flex-col gap-5">
      <ReadyCard account={account} readiness={readiness} />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {tile(
          serviceAccountPath(account.name, "roles"),
          "Roles",
          roleNames.length ? roleNames.join(", ") : "No roles",
          roleNames.length ? "What it may see, change and run" : "It can't see or run anything",
          roleNames.length === 0,
        )}
        {account.manageable && conductor
          ? tile(
              serviceAccountPath(account.name, "connections"),
              "GitHub",
              gh.data?.account?.connected ? `@${gh.data.account.githubLogin}` : "Not connected",
              gh.data?.account?.connected
                ? gh.data.account.needsReconnect
                  ? "Needs connecting again"
                  : "Its pushes are its own"
                : "Its pushes use the GitHub App",
              gh.data?.account?.needsReconnect,
            )
          : null}
        {account.manageable && conductor
          ? tile(
              serviceAccountPath(account.name, "connections"),
              "MCP servers",
              `${own.length} of its own`,
              `and ${shared.length} of the organization's it can use`,
            )
          : null}
        {account.manageable
          ? tile(
              serviceAccountPath(account.name, "secrets"),
              "Secrets",
              `${secretCount} set`,
              missingSecrets ? `${missingSecrets} a playbook needs ${missingSecrets === 1 ? "is" : "are"} missing` : "Nothing its playbooks ask for is missing",
              missingSecrets > 0,
            )
          : null}
      </div>
      {admin ? (
        <Card
          labelId="sa-history"
          title="History"
          hint="Every run as it for somebody without a Podium account, and every change to it, is in the audit log."
          action={
            <>
              <Button asChild variant="outline">
                <Link to={auditLogPath({ actor: account.login })}>What it did</Link>
              </Button>
              <Button asChild variant="outline">
                <Link to={auditLogPath({ subject: account.login })}>Changes to it</Link>
              </Button>
            </>
          }
        />
      ) : null}
      {admin ? <DeleteCard account={account} runsFor={readiness.runsFor} /> : null}
    </div>
  );
}

function ReadyCard({ account, readiness }: { account: ServiceAccount; readiness: Readiness }) {
  const conductor = Boolean(useViewer()?.agentEnabled);
  const hint =
    readiness.runsFor.length === 0
      ? undefined
      : `What each playbook that runs as ${account.name} asks of it, checked against what it holds now.`;
  return (
    <Card labelId="sa-ready" title="Ready for its playbooks?" hint={hint}>
      {readiness.runsFor.length === 0 ? (
        <Row>
          <p className="text-sm text-soft">
            No playbook runs as {account.name} yet. A playbook runs as it for people without a Podium account when its{" "}
            <strong className="text-fg">Who can run it</strong> says so, on the playbook&rsquo;s page.
          </p>
        </Row>
      ) : !account.manageable || !conductor ? (
        readiness.runsFor.map((p) => (
          <Row key={p}>
            <Link to={`/agent/playbooks/${encodeURIComponent(p)}`} className="font-mono text-sm font-semibold">
              /{p}
            </Link>
            <span className="text-sm text-muted">
              {account.manageable ? "The conductor is off, so what it needs can't be checked." : "Admins and owners see what it needs."}
            </span>
          </Row>
        ))
      ) : readiness.error ? (
        <Row>
          <Alert variant="destructive" title="Could not check what it holds" className="w-full">
            {errorMessage(readiness.error)}
          </Alert>
        </Row>
      ) : readiness.loading ? (
        <Row>
          <Skeleton className="h-4 w-72" />
        </Row>
      ) : (
        readiness.playbooks.map((p) => {
          const missing = p.needs.filter((n) => n.state === "missing").length;
          return (
            <div key={p.playbook}>
              <Row className="bg-raised py-2.5">
                <span className="min-w-0 flex-1">
                  <Link to={`/agent/playbooks/${encodeURIComponent(p.playbook)}`} className="font-mono text-sm font-semibold">
                    /{p.playbook}
                  </Link>
                  <span className="ml-2 text-sm text-muted">runs as {account.name} for people without a Podium account</span>
                </span>
                {!p.known ? null : missing > 0 ? <Badge variant="warn">{missing} missing</Badge> : <Badge variant="ok">Ready</Badge>}
              </Row>
              {!p.known ? (
                <Row>
                  <span className="text-sm text-muted">The assistant has no playbook of this name, so what it needs can&rsquo;t be read.</span>
                </Row>
              ) : p.needs.length === 0 ? (
                <Row>
                  <StateIcon ok />
                  <span className="text-sm text-soft">It asks for no MCP server or secret.</span>
                </Row>
              ) : (
                p.needs.map((n) => <NeedRow key={`${n.kind}:${n.name}`} account={account} need={n} />)
              )}
            </div>
          );
        })
      )}
    </Card>
  );
}

function NeedRow({ account, need }: { account: ServiceAccount; need: Need }) {
  const ok = need.state === "ok";
  return (
    <Row>
      <span className="flex min-w-0 flex-1 basis-64 items-start gap-4">
        <span className="pt-0.5">
          <StateIcon ok={ok} />
        </span>
        <span className="min-w-0">
          <span className="block text-sm font-semibold">
            {need.kind === "mcp" ? "MCP server" : "Secret"} <code className="font-mono break-all">{need.name}</code>
          </span>
          <span className="block text-sm text-muted">{need.detail}</span>
        </span>
      </span>
      {ok ? null : (
        <Button asChild size="sm">
          <Link
            to={
              need.kind === "mcp"
                ? serviceAccountPath(account.name, "connections")
                : `${serviceAccountPath(account.name, "secrets")}?add=${encodeURIComponent(need.name)}`
            }
          >
            {need.kind === "mcp" ? "Connect" : "Add value"}
          </Link>
        </Button>
      )}
    </Row>
  );
}

/**
 * DeleteCard removes the account's connections at the conductor first, then the account,
 * which takes its roles and secrets with it. A connection that can't be removed stops the
 * delete, so nothing is left behind under a name somebody could later reuse.
 */
function DeleteCard({ account, runsFor }: { account: ServiceAccount; runsFor: string[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const viewer = useViewer();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const remove = useMutation({
    mutationFn: async () => {
      if (viewer?.agentEnabled) {
        const mcp = await agent.listMcpServers({ forLogin: account.login });
        for (const s of mcp.servers.filter((x) => x.owner === account.login)) {
          await agent.deleteMcpServer({ name: s.name, forLogin: account.login });
        }
        await agent.disconnectGitHubAccount({ forLogin: account.login });
      }
      await users.deleteServiceAccount({ login: account.login });
    },
    onSuccess: async () => {
      toast(`${account.name} deleted.`, "ok");
      setOpen(false);
      navigate(LIST_PATH);
      await Promise.all([
        qc.invalidateQueries({ queryKey: serviceAccountsKey }),
        qc.invalidateQueries({ queryKey: playbookAccessKey }),
        qc.invalidateQueries({ queryKey: ["roles"] }),
      ]);
    },
    onError: async () => {
      // Some connections may be gone already: show what is left.
      await qc.invalidateQueries({ queryKey: serviceMcpKey(account.login) });
    },
  });
  const plural = runsFor.length !== 1;
  return (
    <Card
      labelId="sa-delete"
      danger
      title={`Delete ${account.name}`}
      hint={
        <>
          Its roles, secrets and connections go with it. What it already did stays in the audit log.
          {runsFor.length > 0
            ? ` ${runsFor.map((p) => `/${p}`).join(", ")} will refuse people without a Podium account until someone picks who ${plural ? "they run" : "it runs"} as.`
            : ""}
        </>
      }
      action={
        <Button
          variant="outline"
          className="text-err"
          onClick={() => {
            setTyped("");
            remove.reset();
            setOpen(true);
          }}
        >
          Delete…
        </Button>
      }
    >
      {null}
      <Dialog open={open} onOpenChange={(o) => !remove.isPending && setOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {account.name}?</DialogTitle>
            <DialogDescription>
              Its roles, secrets, GitHub account and MCP servers go with it. There is no undo.
            </DialogDescription>
          </DialogHeader>
          {runsFor.length > 0 ? (
            <Alert variant="warn" title={`${runsFor.map((p) => `/${p}`).join(", ")} ${plural ? "run" : "runs"} as it`}>
              For people without a Podium account. {plural ? "They" : "It"} will refuse them until you change who can run{" "}
              {plural ? "them" : "it"}.
            </Alert>
          ) : null}
          <form
            id="sa-delete-form"
            className="flex flex-col gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (typed === account.name) remove.mutate();
            }}
          >
            <Label htmlFor="sa-delete-confirm">
              Type <code className="font-mono">{account.name}</code> to confirm
            </Label>
            <Input
              id="sa-delete-confirm"
              value={typed}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setTyped(e.target.value)}
              className="font-mono"
            />
          </form>
          {remove.error ? (
            <Alert variant="destructive" title={`${account.name} was not deleted`}>
              {errorMessage(remove.error)} What wasn&rsquo;t removed yet is still there; try again.
            </Alert>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={remove.isPending}>
              Keep {account.name}
            </Button>
            <Button type="submit" form="sa-delete-form" variant="destructive" disabled={typed !== account.name || remove.isPending}>
              {remove.isPending ? "Deleting…" : `Delete ${account.name}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

// ---------------------------------------------------------------------------------------
// Roles

function RolesTab({ account, roles, access }: { account: ServiceAccount; roles: Role[]; access: PlaybookAccess[] }) {
  const owner = canManageUsers(useViewer());
  const qc = useQueryClient();
  const toast = useToast();
  const [picked, setPicked] = useState<string[]>(account.customRoleIds);
  const dirty =
    picked.length !== account.customRoleIds.length || picked.some((id) => !account.customRoleIds.includes(id));
  useLeaveWarning(dirty);
  const save = useMutation({
    mutationFn: () => users.setUserCustomRoles({ login: account.login, roleIds: picked }),
    onSuccess: async () => {
      toast(`${account.name}'s roles saved.`, "ok");
      await Promise.all([
        qc.invalidateQueries({ queryKey: serviceAccountsKey }),
        qc.invalidateQueries({ queryKey: ["roles"] }),
      ]);
    },
  });
  const together = accessSummary(
    union(roles.filter((r) => picked.includes(r.id)).map((r) => r.permissions)),
    grantedPlaybooks(picked, access),
    "It can't see, change or run anything.",
  );
  return (
    <Card
      labelId="sa-roles"
      title="Roles"
      hint={
        <>
          Unlike a person, it isn&rsquo;t a member: it may see, change or run only what these give it.
          {owner ? null : " Owners change them."}
        </>
      }
    >
      {roles.length === 0 ? (
        <Row>
          <p className="text-sm text-soft">
            There are no custom roles yet.{" "}
            <Link to="/org/settings/roles" className="font-semibold">
              Add one on Roles
            </Link>
            .
          </p>
        </Row>
      ) : (
        <>
          <ul className="m-0 list-none p-0">
            {roles.map((r) => {
              const id = `sa-role-${r.id}`;
              return (
                <li key={r.id} className="flex items-start gap-3 border-b border-hairline px-5 py-3">
                  <Checkbox
                    id={id}
                    className="mt-0.5"
                    checked={picked.includes(r.id)}
                    disabled={!owner || save.isPending}
                    onCheckedChange={(on) => setPicked(on ? [...picked, r.id] : picked.filter((x) => x !== r.id))}
                  />
                  <label htmlFor={id} className="min-w-0 text-sm">
                    <span className="block font-semibold text-fg">{r.name}</span>
                    <span className="block text-muted">{roleSummary(r, access)}</span>
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-3 bg-raised px-5 py-3">
            <p className="min-w-0 flex-1 basis-80 text-sm text-soft">
              <strong className="text-fg">Together: </strong>
              {together}
            </p>
            {owner ? (
              <span className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setPicked(account.customRoleIds)} disabled={!dirty || save.isPending}>
                  Discard
                </Button>
                <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
                  {save.isPending ? "Saving…" : "Save roles"}
                </Button>
              </span>
            ) : null}
          </div>
          {save.error ? (
            <div className="px-5 pb-4">
              <Alert variant="destructive" title="Its roles were not saved">
                {errorMessage(save.error)}
              </Alert>
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------
// Connections

function ConnectionsTab({ account }: { account: ServiceAccount }) {
  const returnTo: McpReturn = { path: serviceAccountPath(account.name, "connections"), label: account.name };
  return (
    <div className="flex flex-col gap-5">
      <GitHubCard account={account} returnTo={returnTo} />
      <McpCard account={account} returnTo={returnTo} />
    </div>
  );
}

function GitHubCard({ account, returnTo }: { account: ServiceAccount; returnTo: McpReturn }) {
  const qc = useQueryClient();
  const key = serviceGitHubKey(account.login);
  const [confirming, setConfirming] = useState(false);
  const query = useQuery({ queryKey: key, queryFn: () => agent.getGitHubAccount({ forLogin: account.login }) });
  const connect = useMutation({
    mutationFn: () => agent.startGitHubOAuth({ redirectUri: githubCallbackURL(), forLogin: account.login }),
    onSuccess: (res) => {
      rememberGitHubPending({ flowId: res.flowId, state: res.state, account: account.name, returnTo: returnTo.path });
      window.location.assign(res.authorizeUrl);
    },
  });
  const disconnect = useMutation({
    mutationFn: () => agent.disconnectGitHubAccount({ forLogin: account.login }),
    onSuccess: async () => {
      setConfirming(false);
      await qc.invalidateQueries({ queryKey: key });
    },
  });
  const gh = query.data?.account;
  const error = query.error ?? connect.error ?? disconnect.error;
  const action = !gh ? null : gh.connected ? (
    confirming ? (
      <>
        <Button size="sm" variant="outline" onClick={() => setConfirming(false)} disabled={disconnect.isPending}>
          Cancel
        </Button>
        <Button size="sm" variant="destructive" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
          Disconnect @{gh.githubLogin}
        </Button>
      </>
    ) : (
      <>
        {gh.needsReconnect ? (
          <Button size="sm" onClick={() => connect.mutate()} disabled={connect.isPending}>
            Connect again
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
          Disconnect
        </Button>
      </>
    )
  ) : gh.available ? (
    <Button onClick={() => connect.mutate()} disabled={connect.isPending}>
      {connect.isPending ? "Opening GitHub…" : "Connect GitHub"}
    </Button>
  ) : null;
  return (
    <Card
      labelId="sa-github"
      title="GitHub"
      hint={
        query.isPending
          ? "Reading…"
          : !gh
            ? undefined
            : gh.connected
              ? (
                  <>
                    Connected as <strong className="text-fg">@{gh.githubLogin}</strong>, so its pushes and pull requests are its own.
                    {gh.needsReconnect ? " GitHub stopped accepting its sign-in: connect it again." : ""}
                  </>
                )
              : gh.available
                ? "Not connected, so its pushes and pull requests use the GitHub App."
                : "The GitHub App has no client id and secret, so accounts can't be connected. Its pushes use the GitHub App."
      }
      action={action}
    >
      {gh && !gh.connected && gh.available ? (
        <Row className="bg-raised py-2.5">
          <p className="text-sm text-muted">
            GitHub connects whoever is signed in to github.com in this browser. Sign in there as {account.name}&rsquo;s own GitHub user first.
          </p>
        </Row>
      ) : null}
      {error ? (
        <Row>
          <Alert variant="destructive" title="GitHub" className="w-full">
            {errorMessage(error)}
          </Alert>
        </Row>
      ) : null}
    </Card>
  );
}

function McpCard({ account, returnTo }: { account: ServiceAccount; returnTo: McpReturn }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = serviceMcpKey(account.login);
  const query = useQuery({ queryKey: key, queryFn: () => agent.listMcpServers({ forLogin: account.login }) });
  const [connecting, setConnecting] = useState<{ seed?: McpSeed } | undefined>();
  const servers = query.data?.servers ?? [];
  const own = servers.filter((s) => s.owner === account.login);
  const org = servers.filter((s) => !s.owner);
  const ownNames = new Set(own.map((s) => s.name));
  const scope = { kind: "service" as const, login: account.login, name: account.name };

  return (
    <Card
      labelId="sa-mcp"
      title="MCP servers"
      hint={`A playbook running as ${account.name} uses its own server of a name first, then the organization's when that one is shared.`}
      action={
        <Button onClick={() => setConnecting({})} disabled={!query.isSuccess}>
          <Plus />
          Connect MCP
        </Button>
      }
    >
      {query.error ? (
        <Row>
          <Alert variant="destructive" title="Could not list its MCP servers" className="w-full">
            {errorMessage(query.error)}{" "}
            <button type="button" className="font-semibold underline" onClick={() => void query.refetch()}>
              Try again
            </button>
          </Alert>
        </Row>
      ) : query.isPending ? (
        <Row>
          <Skeleton className="h-4 w-72" />
        </Row>
      ) : (
        <>
          <GroupLabel>Its own · {own.length}</GroupLabel>
          {own.length === 0 ? (
            <Row>
              <p className="text-sm text-soft">None yet. Connect one, or give it its own credential for one of the organization&rsquo;s below.</p>
            </Row>
          ) : (
            <div className="border-b border-hairline">
              <McpServerList servers={own} queryKey={key} readOnly={false} returnTo={returnTo} />
            </div>
          )}
          <GroupLabel>The organization&rsquo;s · {org.length}</GroupLabel>
          {org.length === 0 ? (
            <Row>
              <p className="text-sm text-soft">The organization has no MCP servers.</p>
            </Row>
          ) : (
            org.map((s) => (
              <OrgServerRow
                key={s.name}
                account={account}
                server={s}
                shadowed={ownNames.has(s.name)}
                onConnect={() => setConnecting({ seed: { name: s.name, url: s.url, description: s.description, config: s.config } })}
              />
            ))
          )}
        </>
      )}
      <ConnectDialog
        key={connecting?.seed?.name ?? (connecting ? "new" : "closed")}
        scope={scope}
        seed={connecting?.seed}
        open={connecting !== undefined}
        taken={ownNames}
        shadows={new Set(org.map((s) => s.name))}
        returnTo={returnTo}
        onOpenChange={(o) => {
          if (!o) setConnecting(undefined);
        }}
        onDone={async (name, signInError) => {
          setConnecting(undefined);
          toast(`${name} added for ${account.name}. It applies to the next turn.`, "ok");
          if (signInError) toast(`Signing in to ${name} could not start: ${signInError} Sign in from its details.`);
          await qc.invalidateQueries({ queryKey: key });
        }}
      />
    </Card>
  );
}

function OrgServerRow({
  account,
  server,
  shadowed,
  onConnect,
}: {
  account: ServiceAccount;
  server: McpServer;
  shadowed: boolean;
  onConnect: () => void;
}) {
  const preset = presetFor(server);
  const status = shadowed
    ? { badge: <Badge variant="ok">It has its own</Badge>, text: `${account.name} uses its own ${server.name} instead.` }
    : !server.fallback
      ? {
          badge: <Badge>Not shared</Badge>,
          text: `Each person signs in with their own. A playbook running as ${account.name} gets no ${server.name} until it has its own.`,
        }
      : !server.enabled
        ? { badge: <Badge variant="warn">Turned off</Badge>, text: "Turned off for everyone." }
        : {
            badge: <Badge variant="ok">Shared</Badge>,
            text: `${account.name} uses the organization's credential, because it has none of its own.`,
          };
  return (
    <Row className="items-start py-4">
      <BrandTile name={preset?.name ?? "unknown"} size="row" />
      <span className="min-w-0 flex-1 basis-64">
        <span className="flex flex-wrap items-center gap-2">
          <strong className="text-base">{server.name}</strong>
          <Badge>Global</Badge>
          {status.badge}
        </span>
        <code className="mt-1 block font-mono text-sm break-all text-muted">{server.url}</code>
        <span className="mt-1 block text-sm text-soft">{status.text}</span>
      </span>
      {shadowed ? null : (
        <Button size="sm" variant="outline" onClick={onConnect}>
          <KeyRound />
          {server.fallback ? "Use its own credential" : "Connect its own"}
        </Button>
      )}
    </Row>
  );
}

// ---------------------------------------------------------------------------------------
// Secrets

type SecretForm = { name: string; fixed: boolean };

function SecretsTab({ account, readiness }: { account: ServiceAccount; readiness: Readiness }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = serviceSecretsKey(account.login);
  const [params, setParams] = useSearchParams();
  const asked = params.get("add") ?? undefined;
  const [form, setForm] = useState<SecretForm | undefined>(() => (asked ? { name: asked, fixed: true } : undefined));
  const [deleting, setDeleting] = useState<string>();
  const query = useQuery({ queryKey: key, queryFn: () => secrets.listSecrets({ owner: account.login }) });
  const rows = (query.data?.secrets ?? []).filter(
    (s) => s.scope === SecretScope.PERSONAL && s.owner === account.login && !connectionSecret(s.name),
  );
  const held = new Map(rows.map((s) => [s.name, s]));
  const needed = [...readiness.neededSecrets.entries()].sort(([a], [b]) => a.localeCompare(b));
  const others = rows.filter((s) => !readiness.neededSecrets.has(s.name)).sort((a, b) => a.name.localeCompare(b.name));
  const missing = needed.filter(([n]) => !held.has(n)).length;
  // A name asked for in the address that has no row (a link from before a playbook stopped
  // needing it) opens on its own, once both lists are in, rather than not at all.
  const orphan =
    Boolean(form?.fixed) &&
    query.isSuccess &&
    !readiness.loading &&
    !readiness.neededSecrets.has(form?.name ?? "") &&
    !held.has(form?.name ?? "");

  const close = () => {
    setForm(undefined);
    if (asked) {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete("add");
          return next;
        },
        { replace: true },
      );
    }
  };

  const remove = useMutation({
    mutationFn: (name: string) => secrets.deleteSecret({ name, scope: SecretScope.PERSONAL, owner: account.login }),
    onSuccess: async (_r, name) => {
      setDeleting(undefined);
      toast(`${name} deleted from ${account.name}.`, "ok");
      await qc.invalidateQueries({ queryKey: key });
    },
  });

  const secretRow = (name: string, secret: Secret | undefined, askedBy: string[] | undefined) => {
    const editing = form?.name === name && form.fixed;
    return (
      <div key={name}>
        <Row>
          <span className="flex min-w-0 flex-1 basis-64 items-start gap-4">
          <span className="w-4 shrink-0 pt-0.5">{askedBy ? <StateIcon ok={Boolean(secret)} /> : null}</span>
          <span className="min-w-0">
            <code className="block font-mono text-sm font-semibold break-all">{name}</code>
            <span className="block text-sm text-muted">
              {[
                askedBy ? `Asked for by ${askedBy.map((p) => `/${p}`).join(", ")}` : "",
                secret ? `version ${secret.version} · updated ${relative(secret.updatedAt)}` : "not set",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          </span>
          {editing ? null : secret ? (
            <span className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setForm({ name, fixed: true })}>
                Replace
              </Button>
              <Button size="sm" variant="outline" className="text-err" onClick={() => setDeleting(name)} aria-label={`Delete ${name}`}>
                Delete…
              </Button>
            </span>
          ) : (
            <Button size="sm" onClick={() => setForm({ name, fixed: true })}>
              Add value
            </Button>
          )}
        </Row>
        {editing ? <SecretEditor account={account} form={form} replacing={Boolean(secret)} onClose={close} /> : null}
      </div>
    );
  };

  return (
    <Card
      labelId="sa-secrets"
      title="Secrets"
      hint="Its own values for what a playbook asks of whoever it runs for (user_secrets). Nobody can read one back. MCP tokens and the GitHub sign-in stay with their connection."
      action={
        <Button onClick={() => setForm({ name: "", fixed: false })} disabled={form !== undefined && !form.fixed}>
          <Plus />
          Add a secret
        </Button>
      }
    >
      {form && (!form.fixed || orphan) ? (
        <SecretEditor account={account} form={form} replacing={false} onClose={close} taken={[...held.keys()]} />
      ) : null}
      {query.error ? (
        <Row>
          <Alert variant="destructive" title="Could not list its secrets" className="w-full">
            {errorMessage(query.error)}
          </Alert>
        </Row>
      ) : query.isPending ? (
        <Row>
          <Skeleton className="h-4 w-72" />
        </Row>
      ) : (
        <>
          {needed.length > 0 ? (
            <>
              <GroupLabel>Its playbooks need{missing ? ` · ${missing} missing` : ""}</GroupLabel>
              {needed.map(([name, by]) => secretRow(name, held.get(name), by))}
            </>
          ) : null}
          {others.length > 0 ? (
            <>
              <GroupLabel>{needed.length > 0 ? "No playbook it runs asks for these" : "Its secrets"}</GroupLabel>
              {others.map((s) => secretRow(s.name, s, undefined))}
            </>
          ) : null}
          {needed.length === 0 && others.length === 0 && !form ? (
            <Row>
              <p className="text-sm text-soft">No secrets yet, and no playbook that runs as {account.name} asks for one.</p>
            </Row>
          ) : null}
        </>
      )}
      <Dialog open={deleting !== undefined} onOpenChange={(o) => !o && !remove.isPending && setDeleting(undefined)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {deleting}?</DialogTitle>
            <DialogDescription>
              {deleting && readiness.neededSecrets.has(deleting)
                ? `${readiness.neededSecrets.get(deleting)!.map((p) => `/${p}`).join(", ")} asks for it, so its turns as ${account.name} will fail before they start.`
                : "No playbook that runs as it asks for this one."}{" "}
              There is no undo.
            </DialogDescription>
          </DialogHeader>
          {remove.error ? (
            <Alert variant="destructive" title="Not deleted">
              {errorMessage(remove.error)}
            </Alert>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(undefined)} disabled={remove.isPending}>
              Keep it
            </Button>
            <Button variant="destructive" onClick={() => deleting && remove.mutate(deleting)} disabled={remove.isPending}>
              {remove.isPending ? "Deleting…" : `Delete ${deleting}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function SecretEditor({
  account,
  form,
  replacing,
  taken = [],
  onClose,
}: {
  account: ServiceAccount;
  form: SecretForm;
  replacing: boolean;
  taken?: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(form.name);
  const [value, setValue] = useState("");
  const clash = !form.fixed && taken.includes(name.trim());
  const set = useMutation({
    mutationFn: () =>
      secrets.setSecret({
        name: name.trim(),
        value: new TextEncoder().encode(value),
        scope: SecretScope.PERSONAL,
        owner: account.login,
      }),
    onSuccess: async () => {
      toast(`${name.trim()} saved for ${account.name}.`, "ok");
      setValue("");
      onClose();
      await qc.invalidateQueries({ queryKey: serviceSecretsKey(account.login) });
    },
  });
  return (
    <form
      aria-label={replacing ? `Replace ${name}` : `Add a secret for ${account.name}`}
      className="flex flex-col gap-3 border-b border-hairline bg-run-bg/40 px-5 py-4"
      onSubmit={(e) => {
        e.preventDefault();
        set.mutate();
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1.5">
          <Label htmlFor="sa-secret-name">Name</Label>
          <Input
            id="sa-secret-name"
            value={name}
            disabled={form.fixed}
            onChange={(e) => setName(e.target.value)}
            placeholder="LINEAR_API_KEY"
            spellCheck={false}
            className="font-mono"
            aria-invalid={clash || undefined}
            aria-describedby={clash ? "sa-secret-clash" : undefined}
          />
        </div>
        <div className="flex min-w-0 flex-[2] basis-72 flex-col gap-1.5">
          <Label htmlFor="sa-secret-value">{replacing ? "New value" : "Value"}</Label>
          <Input
            id="sa-secret-value"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            autoFocus={form.fixed}
            onChange={(e) => setValue(e.target.value)}
            className="font-mono"
          />
        </div>
        <span className="flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose} disabled={set.isPending}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={name.trim() === "" || value === "" || clash || set.isPending}>
            {set.isPending ? "Saving…" : replacing ? "Replace value" : "Save secret"}
          </Button>
        </span>
      </div>
      {clash ? (
        <p id="sa-secret-clash" className="text-sm text-err">
          {account.name} already has {name.trim()}. Replace it from its row instead.
        </p>
      ) : null}
      {set.error ? (
        <Alert variant="destructive" title="Not saved">
          {errorMessage(set.error)}
        </Alert>
      ) : null}
    </form>
  );
}
