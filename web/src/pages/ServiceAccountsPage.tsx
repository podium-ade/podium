import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Check, ChevronRight, Info, Plus } from "lucide-react";
import { Empty } from "../components/Empty";
import { TableSkeleton } from "../components/Skeleton";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Textarea } from "../components/ui/textarea";
import type { PlaybookAccess, Role, ServiceAccount } from "../gen/podium/v1/user_pb";
import { agent, errorMessage, users } from "../lib/client";
import { useViewer } from "../lib/identity";
import { serviceAccountPath } from "../lib/mcp";
import { playbookAccessKey } from "../lib/permissions";
import { canManageInfra, canManageUsers } from "../lib/rbac";
import {
  SERVICE_DESCRIPTION_MAX,
  nameProblem,
  roleSummary,
  runsForOf,
  serviceAccountsKey,
  serviceGitHubKey,
  serviceMcpKey,
  useServiceAccountReadiness,
} from "../lib/serviceAccounts";

const headCell =
  "px-4 py-3 text-xs font-[750] leading-[normal] tracking-[0.08em] text-muted uppercase";

/**
 * ServiceAccountsPage is Organization settings → Service accounts: identities that are not
 * people. Each holds custom roles, connected accounts and secrets of its own, and cannot sign
 * in. It is the organization's: admins and owners manage it, and only owners change which
 * roles it holds, as for a person. /org/settings/service-accounts/<name>[/<tab>] opens one, as
 * a page of its own (OrgSettingsPage).
 */
export function ServiceAccountsPage() {
  const viewer = useViewer();
  const admin = canManageInfra(viewer);
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);

  const query = useQuery({ queryKey: serviceAccountsKey, queryFn: () => users.listServiceAccounts({}) });
  const rolesQuery = useQuery({ queryKey: ["roles"], queryFn: () => users.listRoles({}) });
  const accessQuery = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });

  const accounts = useMemo(() => query.data?.accounts ?? [], [query.data]);
  const roles = useMemo(() => (rolesQuery.data?.roles ?? []).filter((r) => !r.builtin), [rolesQuery.data]);
  const access = accessQuery.data?.access ?? [];

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 p-4">
        <span className="inline-flex min-h-7 items-center rounded-sm border border-border bg-raised px-2 text-xs font-bold">
          {accounts.length} {accounts.length === 1 ? "service account" : "service accounts"}
        </span>
        {admin ? (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus /> Add a service account
          </Button>
        ) : null}
      </div>

      {query.isPending ? (
        <TableSkeleton cols={5} />
      ) : query.error ? (
        <div className="border-t border-border p-4">
          <Alert variant="destructive" title="Could not list service accounts">
            {errorMessage(query.error)}
          </Alert>
        </div>
      ) : accounts.length === 0 ? (
        <Empty
          icon={Bot}
          title="No service accounts yet"
          hint={
            admin
              ? "Add one for work that should not run as any one person: it gets its own roles, connected accounts and secrets."
              : "An admin can add one for work that should not run as any one person."
          }
        />
      ) : (
        <Table containerClassName="rounded-none border-0 bg-transparent" className="min-w-[760px]" stack>
          <caption className="sr-only">Service accounts</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={headCell}>Name</TableHead>
              <TableHead className={headCell}>Roles</TableHead>
              <TableHead className={headCell}>Connected accounts</TableHead>
              <TableHead className={headCell}>Runs for people without an account on</TableHead>
              <TableHead className={headCell}>Setup</TableHead>
              <TableHead className="w-10" aria-label="Open" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {accounts.map((a) => (
              <AccountRow key={a.login} account={a} roles={roles} access={access} />
            ))}
          </TableBody>
        </Table>
      )}

      <p className="border-t border-border px-4 py-3 text-xs text-muted">
        Open one to set it up. A service account cannot sign in. A playbook runs as one for people
        without a Podium account when its &ldquo;Who can run it&rdquo; says so. Every run as one, and every
        change to one, is in the audit log.
      </p>

      {creating ? (
        <CreateDialog
          roles={roles}
          access={access}
          taken={accounts.map((a) => a.name)}
          onClose={() => setCreating(false)}
          onCreated={(name) => navigate(serviceAccountPath(name))}
        />
      ) : null}
    </div>
  );
}

function AccountRow({ account, roles, access }: { account: ServiceAccount; roles: Role[]; access: PlaybookAccess[] }) {
  const viewer = useViewer();
  const navigate = useNavigate();
  const runsFor = runsForOf(access, account.login);
  const to = serviceAccountPath(account.name);
  return (
    // The whole row opens the account, as a task's row does. The name stays a real link, for
    // the keyboard and for a new tab; anything that is already a control keeps its own click.
    <TableRow
      className="group/row cursor-pointer"
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("a,button")) return;
        if (window.getSelection()?.toString()) return;
        void navigate(to);
      }}
    >
      <TableCell className="px-4 py-4">
        <Link to={to} className="block text-sm font-bold text-fg group-hover/row:text-accent">
          {account.name}
        </Link>
        {account.description ? <span className="mt-1 block text-xs text-soft">{account.description}</span> : null}
      </TableCell>
      <TableCell data-label="Roles" className="px-4 py-4">
        <RoleBadges ids={account.customRoleIds} roles={roles} />
      </TableCell>
      <TableCell data-label="Connected accounts" className="px-4 py-4 text-sm text-soft">
        {account.manageable && viewer?.agentEnabled ? (
          <ConnectedSummary login={account.login} />
        ) : (
          <span className="text-muted">Shown to admins</span>
        )}
      </TableCell>
      <TableCell data-label="Runs for people without an account on" className="px-4 py-4 text-sm text-soft">
        {runsFor.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {runsFor.map((p) => (
              <code key={p} className="rounded-sm bg-raised px-1.5 py-0.5 text-xs">
                {p}
              </code>
            ))}
          </div>
        ) : (
          <span className="text-muted">No playbook</span>
        )}
      </TableCell>
      <TableCell data-label="Setup" className="px-4 py-4">
        <SetupCell account={account} />
      </TableCell>
      <TableCell className="w-10 px-2 py-4 text-right">
        <ChevronRight aria-hidden className="ml-auto size-4 text-muted group-hover/row:text-fg" />
      </TableCell>
    </TableRow>
  );
}

function SetupCell({ account }: { account: ServiceAccount }) {
  const readiness = useServiceAccountReadiness(account);
  const to = serviceAccountPath(account.name);
  if (readiness.runsFor.length === 0) {
    return account.customRoleIds.length === 0 ? (
      <Link to={to}>
        <Badge variant="warn">No roles</Badge>
      </Link>
    ) : (
      <span className="text-sm text-muted">Nothing runs as it</span>
    );
  }
  if (!readiness.checked) return <span className="text-sm text-muted">{readiness.loading ? "Checking…" : "Shown to admins"}</span>;
  return (
    <Link to={to} aria-label={`${account.name}: ${readiness.missing ? `${readiness.missing} missing` : "ready"}`}>
      {readiness.missing ? <Badge variant="warn">{readiness.missing} missing</Badge> : <Badge variant="ok">Ready</Badge>}
    </Link>
  );
}

function RoleBadges({ ids, roles }: { ids: string[]; roles: Role[] }) {
  if (ids.length === 0) return <span className="text-sm text-muted">No roles</span>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {ids.map((id) => (
        <Badge key={id} variant="run">
          {roles.find((r) => r.id === id)?.name ?? id}
        </Badge>
      ))}
    </div>
  );
}

/** ConnectedSummary is the account's GitHub user and its own MCP connections, in one line each. */
function ConnectedSummary({ login }: { login: string }) {
  const gh = useQuery({
    queryKey: serviceGitHubKey(login),
    queryFn: () => agent.getGitHubAccount({ forLogin: login }),
  });
  const mcp = useQuery({
    queryKey: serviceMcpKey(login),
    queryFn: () => agent.listMcpServers({ forLogin: login }),
  });
  const own = (mcp.data?.servers ?? []).filter((s) => s.owner === login);
  const account = gh.data?.account;
  return (
    <div className="flex flex-col gap-0.5">
      <span>
        {account?.connected ? `GitHub: @${account.githubLogin}` : "GitHub not connected, so pushes use the GitHub App"}
      </span>
      <span>{own.length > 0 ? own.map((s) => s.name).join(", ") : "No MCP servers of its own"}</span>
    </div>
  );
}

/**
 * CreateDialog makes a service account in one step: its name, what it is for and, for an
 * owner, its roles. The account is made first; roles that can't be saved after it leave the
 * account made and say so on its page.
 */
function CreateDialog({
  roles,
  access,
  taken,
  onClose,
  onCreated,
}: {
  roles: Role[];
  access: PlaybookAccess[];
  taken: string[];
  onClose: () => void;
  onCreated: (name: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const owner = canManageUsers(useViewer());
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const problem = nameProblem(name, taken);
  const ready = name !== "" && problem === undefined;

  const create = useMutation({
    mutationFn: async () => {
      const res = await users.createServiceAccount({ name, description: description.trim() });
      const account = res.account;
      if (!account) throw new Error("The server did not return the new account.");
      if (picked.length === 0) return { account, rolesError: undefined };
      try {
        await users.setUserCustomRoles({ login: account.login, roleIds: picked });
        return { account, rolesError: undefined };
      } catch (err) {
        return { account, rolesError: errorMessage(err) };
      }
    },
    onSuccess: async ({ account, rolesError }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: serviceAccountsKey }),
        qc.invalidateQueries({ queryKey: ["roles"] }),
      ]);
      toast(`${account.name} added.`, "ok");
      if (rolesError) toast(`${account.name} was added, but its roles were not saved: ${rolesError} Give them on its Roles tab.`);
      onClose();
      onCreated(account.name);
    },
  });

  return (
    <Dialog open onOpenChange={(o) => !o && !create.isPending && onClose()}>
      <DialogContent className="max-h-[calc(100vh-2rem)] gap-0 overflow-y-auto p-0 sm:max-w-[640px]">
        <DialogHeader className="px-6 pt-6 pb-1">
          <DialogTitle>Add a service account</DialogTitle>
          <DialogDescription>
            An identity for work that shouldn&rsquo;t run as any one person. It can&rsquo;t sign in, and it can do only what its roles allow.
          </DialogDescription>
        </DialogHeader>
        <form
          id="sa-create"
          className="flex flex-col gap-5 px-6 py-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) create.mutate();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="sa-name">Name</Label>
            <Input
              id="sa-name"
              value={name}
              autoFocus
              spellCheck={false}
              autoComplete="off"
              maxLength={40}
              onChange={(e) => setName(e.target.value.trim().toLowerCase())}
              placeholder="ops-bot"
              className="font-mono"
              aria-invalid={problem ? true : undefined}
              aria-describedby="sa-name-hint"
            />
            <p id="sa-name-hint" className={problem ? "text-sm text-err" : "flex items-center gap-1.5 text-sm text-muted"}>
              {problem ? (
                problem
              ) : ready ? (
                <>
                  <Check aria-hidden className="size-4 shrink-0 text-ok" />
                  <span>
                    Its login is <code className="font-mono text-fg">service:{name}</code>. The name can&rsquo;t change later.
                  </span>
                </>
              ) : (
                "Lowercase letters, digits and dashes. It is how the audit log names it, and it can't change."
              )}
            </p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="sa-create-description">What it&rsquo;s for</Label>
            <Textarea
              id="sa-create-description"
              value={description}
              rows={2}
              maxLength={SERVICE_DESCRIPTION_MAX}
              onChange={(e) => setDescription(e.target.value)}
              aria-describedby="sa-create-description-hint"
            />
            <p id="sa-create-description-hint" className="flex justify-between gap-3 text-sm text-muted">
              <span>Shown in the list and on its page.</span>
              <span className="tabular-nums">
                {description.length} / {SERVICE_DESCRIPTION_MAX}
              </span>
            </p>
          </div>
          <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
            <legend className="mb-1 p-0 text-sm font-semibold">Roles</legend>
            <p className="text-sm text-muted">
              {owner
                ? "Unlike a person, it gets nothing from Member. Pick what it may see and run."
                : "Unlike a person, it gets nothing from Member. Owners give it roles, on its page."}
            </p>
            {owner ? (
              roles.length === 0 ? (
                <p className="text-sm text-soft">
                  There are no custom roles yet. Add one on <Link to="/org/settings/roles">Roles</Link>, then give it to the account.
                </p>
              ) : (
                <ul className="m-0 list-none divide-y divide-hairline rounded-md border border-border p-0">
                  {roles.map((r) => {
                    const id = `sa-create-role-${r.id}`;
                    return (
                      <li key={r.id} className="flex items-start gap-3 px-3.5 py-2.5">
                        <Checkbox
                          id={id}
                          className="mt-0.5"
                          checked={picked.includes(r.id)}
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
              )
            ) : null}
          </fieldset>
          {create.error ? (
            <Alert variant="destructive" title="Not added">
              {errorMessage(create.error)}
            </Alert>
          ) : null}
        </form>
        <DialogFooter className="flex-wrap items-center justify-between gap-3 border-t border-hairline bg-raised px-6 py-3.5 sm:justify-between">
          <span className="flex items-center gap-1.5 text-sm text-muted">
            <Info aria-hidden className="size-4 shrink-0" />
            Next, its page asks for its connections and secrets.
          </span>
          <span className="flex gap-2">
            <Button variant="outline" onClick={onClose} disabled={create.isPending}>
              Cancel
            </Button>
            <Button type="submit" form="sa-create" disabled={!ready || create.isPending}>
              {create.isPending ? "Adding…" : name && ready ? `Create ${name}` : "Create"}
            </Button>
          </span>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
