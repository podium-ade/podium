import { useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Plus } from "lucide-react";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Textarea } from "../components/ui/textarea";
import type { McpServer } from "../gen/podium/agent/v1/agent_pb";
import { SecretScope } from "../gen/podium/v1/secret_pb";
import type { Role, ServiceAccount, User } from "../gen/podium/v1/user_pb";
import { agent, errorMessage, secrets, users } from "../lib/client";
import { githubCallbackURL, rememberGitHubPending } from "../lib/github";
import { useViewer } from "../lib/identity";
import { canManageInfra, canManageUsers } from "../lib/rbac";

const accountsKey = ["service-accounts"];
const NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;
const RETURN_TO = "/org/settings/service-accounts";

const headCell =
  "px-4 py-3 text-xs font-[750] leading-[normal] tracking-[0.08em] text-muted uppercase";

/** The credentials a connection keeps for itself: shown under its connection, not as secrets. */
function connectionSecret(name: string): boolean {
  return name === "github.token" || name.startsWith("mcp.") || name.startsWith("model.");
}

/**
 * ServiceAccountsPage is Organization settings → Service accounts: identities that are not
 * people. Each holds custom roles, connected accounts and secrets of its own, and cannot sign
 * in. Admins add and remove them; the person who owns one manages its connections and secrets
 * along with admins; only owners change which roles it holds, as for a person.
 */
export function ServiceAccountsPage() {
  const viewer = useViewer();
  const admin = canManageInfra(viewer);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string>();

  const query = useQuery({ queryKey: accountsKey, queryFn: () => users.listServiceAccounts({}) });
  const people = useQuery({ queryKey: ["users"], queryFn: () => users.listUsers({}) });
  const rolesQuery = useQuery({ queryKey: ["roles"], queryFn: () => users.listRoles({}) });

  const accounts = useMemo(() => query.data?.accounts ?? [], [query.data]);
  const persons = useMemo(() => people.data?.users ?? [], [people.data]);
  const roles = useMemo(() => (rolesQuery.data?.roles ?? []).filter((r) => !r.builtin), [rolesQuery.data]);
  const nameOf = (login: string) => persons.find((p) => p.login === login)?.displayName || login;
  const opened = accounts.find((a) => a.login === open);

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
        <TableSkeleton cols={4} />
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
        <Table containerClassName="rounded-none border-0 bg-transparent" className="min-w-[640px]" stack>
          <caption className="sr-only">Service accounts</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={headCell}>Name</TableHead>
              <TableHead className={headCell}>Roles</TableHead>
              <TableHead className={headCell}>Connected accounts</TableHead>
              <TableHead className={headCell}>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {accounts.map((a) => (
              <TableRow key={a.login}>
                <TableCell className="px-4 py-4">
                  <strong className="block text-sm">{a.name}</strong>
                  <span className="block text-xs text-muted">Owned by {nameOf(a.owner)}</span>
                  {a.description ? <span className="mt-1 block text-xs text-soft">{a.description}</span> : null}
                </TableCell>
                <TableCell data-label="Roles" className="px-4 py-4">
                  <RoleBadges ids={a.customRoleIds} roles={roles} />
                </TableCell>
                <TableCell data-label="Connected accounts" className="px-4 py-4 text-sm text-soft">
                  {a.manageable && viewer?.agentEnabled ? (
                    <ConnectedSummary login={a.login} />
                  ) : (
                    <span className="text-muted">Shown to its owner and admins</span>
                  )}
                </TableCell>
                <TableCell className="px-4 py-4 text-right">
                  {a.manageable || canManageUsers(viewer) ? (
                    <Button size="sm" variant="outline" onClick={() => setOpen(a.login)} aria-label={`Manage ${a.name}`}>
                      Manage
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <p className="border-t border-border px-4 py-3 text-xs text-muted">
        A service account cannot sign in. Every change to one is in the audit log.
      </p>

      {creating ? (
        <CreateDialog persons={persons} onClose={() => setCreating(false)} onCreated={(login) => setOpen(login)} />
      ) : null}
      {opened ? (
        <ManageDialog
          key={opened.login}
          account={opened}
          persons={persons}
          roles={roles}
          onClose={() => setOpen(undefined)}
        />
      ) : null}
    </div>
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
    queryKey: ["agent", "github-account", login],
    queryFn: () => agent.getGitHubAccount({ forLogin: login }),
  });
  const mcp = useQuery({
    queryKey: ["agent", "mcp", login],
    queryFn: () => agent.listMcpServers({ forLogin: login }),
  });
  const own = (mcp.data?.servers ?? []).filter((s) => s.owner === login);
  const account = gh.data?.account;
  return (
    <div className="flex flex-col gap-0.5">
      <span>
        {account?.connected ? `GitHub: @${account.githubLogin}` : "GitHub not connected, so pushes use the GitHub App"}
      </span>
      <span>{own.length > 0 ? own.map((s) => s.name).join(", ") : "No MCP connections"}</span>
    </div>
  );
}

function CreateDialog({
  persons,
  onClose,
  onCreated,
}: {
  persons: User[];
  onClose: () => void;
  onCreated: (login: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const viewer = useViewer();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [owner, setOwner] = useState(viewer?.login ?? "");
  const validName = NAME_RE.test(name);

  const create = useMutation({
    mutationFn: () => users.createServiceAccount({ name, description, owner }),
    onSuccess: async (res) => {
      toast(`${res.account?.name} added.`, "ok");
      await qc.invalidateQueries({ queryKey: accountsKey });
      onClose();
      if (res.account) onCreated(res.account.login);
    },
    onError: (err) => toast(errorMessage(err)),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a service account</DialogTitle>
          <DialogDescription>
            It starts with no roles and nothing connected. Give it both once it exists.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="sa-name">Name</Label>
            <Input
              id="sa-name"
              value={name}
              onChange={(e) => setName(e.target.value.trim().toLowerCase())}
              placeholder="ops-bot"
              aria-invalid={name !== "" && !validName}
            />
            <span className="text-xs text-muted">
              Lowercase letters, digits and dashes. It is how the audit log names it, and it can't change.
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="sa-description">What it is for</Label>
            <Textarea
              id="sa-description"
              value={description}
              maxLength={200}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <OwnerSelect id="sa-owner" persons={persons} value={owner} onChange={setOwner} />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => create.mutate()} disabled={!validName || owner === "" || create.isPending}>
            Add service account
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OwnerSelect({
  id,
  persons,
  value,
  onChange,
  disabled,
}: {
  id: string;
  persons: User[];
  value: string;
  onChange: (login: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>Owner</Label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} aria-label="Owner">
          <SelectValue placeholder="Pick a person" />
        </SelectTrigger>
        <SelectContent>
          {persons.map((p) => (
            <SelectItem key={p.login} value={p.login}>
              {p.displayName ? `${p.displayName} (${p.login})` : p.login}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className="text-xs text-muted">
        The person answerable for it. They can manage its connected accounts and secrets.
      </span>
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-hairline pt-4 first:border-t-0 first:pt-0">
      <div>
        <h3 className="text-sm font-bold text-fg">{title}</h3>
        {hint ? <p className="text-xs text-muted">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * ManageDialog is one service account: its details, its roles, its connected accounts and its
 * secrets, each part editable by whoever the server lets change it.
 */
function ManageDialog({
  account,
  persons,
  roles,
  onClose,
}: {
  account: ServiceAccount;
  persons: User[];
  roles: Role[];
  onClose: () => void;
}) {
  const viewer = useViewer();
  const admin = canManageInfra(viewer);
  const owner = canManageUsers(viewer);
  const [confirmDelete, setConfirmDelete] = useState(false);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{account.name}</DialogTitle>
          <DialogDescription>
            {account.login}. It can't sign in. What it may do comes from its roles alone.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-5">
          <DetailsSection account={account} persons={persons} editable={admin} />
          <RolesSection account={account} roles={roles} editable={owner} />
          {account.manageable && viewer?.agentEnabled ? (
            <>
              <GitHubSection account={account} />
              <McpSection account={account} />
            </>
          ) : null}
          {account.manageable ? <SecretsSection account={account} /> : null}
          {admin ? (
            <Section title="Delete">
              {confirmDelete ? (
                <DeleteConfirm account={account} onCancel={() => setConfirmDelete(false)} onDeleted={onClose} />
              ) : (
                <div>
                  <Button variant="outline" className="text-err" onClick={() => setConfirmDelete(true)}>
                    Delete {account.name}
                  </Button>
                </div>
              )}
            </Section>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DetailsSection({
  account,
  persons,
  editable,
}: {
  account: ServiceAccount;
  persons: User[];
  editable: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [description, setDescription] = useState(account.description);
  const [owner, setOwner] = useState(account.owner);
  const dirty = description !== account.description || owner !== account.owner;
  const save = useMutation({
    mutationFn: () => users.updateServiceAccount({ login: account.login, description, owner }),
    onSuccess: async () => {
      toast(`${account.name} saved.`, "ok");
      await qc.invalidateQueries({ queryKey: accountsKey });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  return (
    <Section title="Details" hint={editable ? undefined : "Admins and owners change these."}>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="sa-edit-description">What it is for</Label>
        <Textarea
          id="sa-edit-description"
          value={description}
          maxLength={200}
          disabled={!editable}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <OwnerSelect id="sa-edit-owner" persons={persons} value={owner} onChange={setOwner} disabled={!editable} />
      {editable ? (
        <div>
          <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
            Save details
          </Button>
        </div>
      ) : null}
    </Section>
  );
}

function RolesSection({ account, roles, editable }: { account: ServiceAccount; roles: Role[]; editable: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [picked, setPicked] = useState<string[]>(account.customRoleIds);
  const dirty = picked.length !== account.customRoleIds.length || picked.some((id) => !account.customRoleIds.includes(id));
  const save = useMutation({
    mutationFn: () => users.setUserCustomRoles({ login: account.login, roleIds: picked }),
    onSuccess: async () => {
      toast(`${account.name}'s roles saved.`, "ok");
      await qc.invalidateQueries({ queryKey: accountsKey });
      await qc.invalidateQueries({ queryKey: ["roles"] });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const hint =
    "Unlike a person, it isn't a member: it may run a restricted playbook, or do anything else, only through these.";
  if (!editable) {
    return (
      <Section title="Roles" hint={`${hint} Owners change them.`}>
        <RoleBadges ids={account.customRoleIds} roles={roles} />
      </Section>
    );
  }
  return (
    <Section title="Roles" hint={hint}>
      {roles.length === 0 ? (
        <p className="text-sm text-muted">There are no custom roles yet. Add one on Roles.</p>
      ) : (
        <ul className="flex flex-col">
          {roles.map((r) => {
            const id = `sa-role-${r.id}`;
            return (
              <li key={r.id} className="flex items-start gap-3 border-b border-hairline py-2 last:border-b-0">
                <Checkbox
                  id={id}
                  checked={picked.includes(r.id)}
                  onCheckedChange={(on) => setPicked(on ? [...picked, r.id] : picked.filter((x) => x !== r.id))}
                />
                <label htmlFor={id} className="min-w-0 text-sm">
                  <span className="block font-semibold text-fg">{r.name}</span>
                  {r.description ? <span className="block text-xs text-muted">{r.description}</span> : null}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <div>
        <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
          Save roles
        </Button>
      </div>
    </Section>
  );
}

function GitHubSection({ account }: { account: ServiceAccount }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["agent", "github-account", account.login];
  const query = useQuery({ queryKey: key, queryFn: () => agent.getGitHubAccount({ forLogin: account.login }) });
  const connect = useMutation({
    mutationFn: () => agent.startGitHubOAuth({ redirectUri: githubCallbackURL(), forLogin: account.login }),
    onSuccess: (res) => {
      rememberGitHubPending({ flowId: res.flowId, state: res.state, account: account.name, returnTo: RETURN_TO });
      window.location.assign(res.authorizeUrl);
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const disconnect = useMutation({
    mutationFn: () => agent.disconnectGitHubAccount({ forLogin: account.login }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: key });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const gh = query.data?.account;
  return (
    <Section
      title="GitHub"
      hint="Sign in to GitHub as the account's own GitHub user before you connect: whoever GitHub has signed in is who it connects."
    >
      {query.error ? (
        <Alert variant="destructive" title="Could not read its GitHub account">
          {errorMessage(query.error)}
        </Alert>
      ) : gh?.connected ? (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>
            Connected as <strong>@{gh.githubLogin}</strong>
            {gh.needsReconnect ? " (needs reconnecting)" : ""}
          </span>
          <Button size="sm" variant="outline" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
            Disconnect
          </Button>
        </div>
      ) : gh && !gh.available ? (
        <p className="text-sm text-muted">The GitHub App has no client id and secret, so accounts can't be connected.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="text-soft">Not connected, so its pushes use the GitHub App.</span>
          <Button size="sm" onClick={() => connect.mutate()} disabled={connect.isPending || !gh}>
            Connect GitHub
          </Button>
        </div>
      )}
    </Section>
  );
}

/**
 * McpSection is the account's own connection to each MCP server the organization has: a token
 * it holds for that server, kept like a person's own.
 */
function McpSection({ account }: { account: ServiceAccount }) {
  const query = useQuery({
    queryKey: ["agent", "mcp", account.login],
    queryFn: () => agent.listMcpServers({ forLogin: account.login }),
  });
  const servers = query.data?.servers ?? [];
  const shared = servers.filter((s) => !s.owner);
  const own = servers.filter((s) => s.owner === account.login);
  return (
    <Section title="MCP servers" hint="Its own token for a server, used instead of the organization's when it runs.">
      {query.error ? (
        <Alert variant="destructive" title="Could not list MCP servers">
          {errorMessage(query.error)}
        </Alert>
      ) : shared.length === 0 && own.length === 0 ? (
        <p className="text-sm text-muted">The organization has no MCP servers yet.</p>
      ) : (
        <ul className="flex flex-col">
          {shared.map((s) => (
            <McpRow key={s.name} account={account} shared={s} own={own.find((o) => o.name === s.name)} />
          ))}
          {own
            .filter((o) => !shared.some((s) => s.name === o.name))
            .map((o) => (
              <McpRow key={o.name} account={account} own={o} />
            ))}
        </ul>
      )}
    </Section>
  );
}

function McpRow({ account, shared, own }: { account: ServiceAccount; shared?: McpServer; own?: McpServer }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [token, setToken] = useState("");
  const name = (own ?? shared)?.name ?? "";
  const refresh = () => qc.invalidateQueries({ queryKey: ["agent", "mcp", account.login] });
  const add = useMutation({
    mutationFn: () =>
      agent.createMcpServer({
        server: {
          name,
          url: shared?.url ?? "",
          description: shared?.description ?? "",
          config: shared?.config ?? "",
          enabled: true,
        },
        token: token.trim(),
        forLogin: account.login,
      }),
    onSuccess: async () => {
      setToken("");
      toast(`${account.name} is connected to ${name}.`, "ok");
      await refresh();
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: () => agent.deleteMcpServer({ name, forLogin: account.login }),
    onSuccess: async () => {
      await refresh();
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const inputId = `sa-mcp-${name}`;
  return (
    <li className="flex flex-wrap items-center gap-3 border-b border-hairline py-2 text-sm last:border-b-0">
      <strong className="min-w-24">{name}</strong>
      {own ? (
        <>
          <span className="text-soft">
            {own.tokenSet ? `Connected${own.tokenHint ? ` (…${own.tokenHint})` : ""}` : "Registered, no token"}
          </span>
          <Button size="sm" variant="outline" onClick={() => remove.mutate()} disabled={remove.isPending}>
            Remove
          </Button>
        </>
      ) : (
        <>
          <label htmlFor={inputId} className="sr-only">
            {name} token for {account.name}
          </label>
          <Input
            id={inputId}
            type="password"
            autoComplete="off"
            className="max-w-64"
            placeholder="Its token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <Button size="sm" onClick={() => add.mutate()} disabled={token.trim() === "" || add.isPending}>
            Connect
          </Button>
        </>
      )}
    </li>
  );
}

/** SecretsSection is the account's personal secrets: what a playbook's user_secrets resolve to when it runs. */
function SecretsSection({ account }: { account: ServiceAccount }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["secrets", account.login];
  const query = useQuery({ queryKey: key, queryFn: () => secrets.listSecrets({ owner: account.login }) });
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const rows = (query.data?.secrets ?? []).filter(
    (s) => s.scope === SecretScope.PERSONAL && s.owner === account.login && !connectionSecret(s.name),
  );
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
      setName("");
      setValue("");
      await qc.invalidateQueries({ queryKey: key });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: (secret: string) =>
      secrets.deleteSecret({ name: secret, scope: SecretScope.PERSONAL, owner: account.login }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: key });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  return (
    <Section
      title="Secrets"
      hint="Its own values for what a playbook asks of the person it runs for (user_secrets). Nobody can read one back."
    >
      {query.error ? (
        <Alert variant="destructive" title="Could not list its secrets">
          {errorMessage(query.error)}
        </Alert>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted">None yet.</p>
      ) : (
        <ul className="flex flex-col">
          {rows.map((s) => (
            <li key={s.name} className="flex items-center gap-3 border-b border-hairline py-2 text-sm last:border-b-0">
              <code className="min-w-0 flex-1 truncate">{s.name}</code>
              <span className="text-xs text-muted">version {s.version}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => remove.mutate(s.name)}
                disabled={remove.isPending}
                aria-label={`Delete ${s.name}`}
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="sa-secret-name">Name</Label>
          <Input id="sa-secret-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="LINEAR_API_KEY" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="sa-secret-value">Value</Label>
          <Input
            id="sa-secret-value"
            type="password"
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </div>
        <Button size="sm" onClick={() => set.mutate()} disabled={name.trim() === "" || value === "" || set.isPending}>
          Save secret
        </Button>
      </div>
    </Section>
  );
}

/**
 * DeleteConfirm removes the account's connections at the conductor first, then the account,
 * which takes its roles and secrets with it. A connection that can't be removed stops the
 * delete, so nothing is left behind under a name somebody could later reuse.
 */
function DeleteConfirm({
  account,
  onCancel,
  onDeleted,
}: {
  account: ServiceAccount;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const viewer = useViewer();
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
      await qc.invalidateQueries({ queryKey: accountsKey });
      await qc.invalidateQueries({ queryKey: ["roles"] });
      onDeleted();
    },
    onError: (err) => toast(errorMessage(err)),
  });
  return (
    <Alert variant="destructive" title={`Delete ${account.name}?`}>
      <p>
        Its roles, secrets and connected accounts go with it. What it already did stays in the audit log.
      </p>
      <div className="mt-3 flex gap-2">
        <Button variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="destructive" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
          Delete
        </Button>
      </div>
    </Alert>
  );
}
