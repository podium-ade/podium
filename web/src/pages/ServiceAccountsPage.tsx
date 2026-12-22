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
import type { Role, ServiceAccount } from "../gen/podium/v1/user_pb";
import { agent, errorMessage, secrets, users } from "../lib/client";
import { githubCallbackURL, rememberGitHubPending } from "../lib/github";
import { useViewer } from "../lib/identity";
import { callbackURL, rememberPending } from "../lib/mcp";
import { playbookAccessKey } from "../lib/permissions";
import { canManageInfra, canManageUsers } from "../lib/rbac";

const accountsKey = ["service-accounts"];
const NAME_RE = /^[a-z][a-z0-9-]{1,39}$/;
const MCP_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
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
 * in. It is the organization's: admins and owners manage it, and only owners change which
 * roles it holds, as for a person.
 */
export function ServiceAccountsPage() {
  const viewer = useViewer();
  const admin = canManageInfra(viewer);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string>();

  const query = useQuery({ queryKey: accountsKey, queryFn: () => users.listServiceAccounts({}) });
  const rolesQuery = useQuery({ queryKey: ["roles"], queryFn: () => users.listRoles({}) });
  const accessQuery = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const runsFor = (login: string) =>
    (accessQuery.data?.access ?? []).filter((a) => a.outsiders === "service" && a.runAs === login).map((a) => a.playbook);

  const accounts = useMemo(() => query.data?.accounts ?? [], [query.data]);
  const roles = useMemo(() => (rolesQuery.data?.roles ?? []).filter((r) => !r.builtin), [rolesQuery.data]);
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
              <TableHead className={headCell}>Runs for outsiders on</TableHead>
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
                  {a.description ? <span className="mt-1 block text-xs text-soft">{a.description}</span> : null}
                </TableCell>
                <TableCell data-label="Roles" className="px-4 py-4">
                  <RoleBadges ids={a.customRoleIds} roles={roles} />
                </TableCell>
                <TableCell data-label="Connected accounts" className="px-4 py-4 text-sm text-soft">
                  {a.manageable && viewer?.agentEnabled ? (
                    <ConnectedSummary login={a.login} />
                  ) : (
                    <span className="text-muted">Shown to admins</span>
                  )}
                </TableCell>
                <TableCell data-label="Runs for outsiders on" className="px-4 py-4 text-sm text-soft">
                  {runsFor(a.login).length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {runsFor(a.login).map((p) => (
                        <code key={p} className="rounded-sm bg-raised px-1.5 py-0.5 text-xs">
                          {p}
                        </code>
                      ))}
                    </div>
                  ) : (
                    <span className="text-muted">No playbook</span>
                  )}
                </TableCell>
                <TableCell className="px-4 py-4 text-right">
                  {a.manageable ? (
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
        A service account cannot sign in. A playbook runs as one for people outside Podium when its
        "Who can run it" says so. Every run as one, and every change to one, is in the audit log.
      </p>

      {creating ? <CreateDialog onClose={() => setCreating(false)} onCreated={(login) => setOpen(login)} /> : null}
      {opened ? (
        <ManageDialog
          key={opened.login}
          account={opened}
          roles={roles}
          runsFor={runsFor(opened.login)}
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

function CreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (login: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const validName = NAME_RE.test(name);

  const create = useMutation({
    mutationFn: () => users.createServiceAccount({ name, description }),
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
          <Field id="sa-name" label="Name" hint="Lowercase letters, digits and dashes. It is how the audit log names it, and it can't change.">
            <Input
              id="sa-name"
              value={name}
              onChange={(e) => setName(e.target.value.trim().toLowerCase())}
              placeholder="ops-bot"
              aria-invalid={name !== "" && !validName}
            />
          </Field>
          <Field id="sa-description" label="What it is for">
            <Textarea
              id="sa-description"
              value={description}
              maxLength={200}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => create.mutate()} disabled={!validName || create.isPending}>
            Add service account
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <span className="text-xs text-muted">{hint}</span> : null}
    </div>
  );
}

/**
 * Section is one part of the manage dialog: its title and what it is for on the left, its one
 * section-wide action on the right, and its body below. Every button in the dialog sits on the
 * section's right edge, so they line up down the whole dialog.
 */
function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3 border-t border-hairline pt-5 first:border-t-0 first:pt-0">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-fg">{title}</h3>
          {hint ? <p className="mt-0.5 text-xs text-muted">{hint}</p> : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** Actions is a row of buttons on the right edge. */
function Actions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>;
}

/** Row is a list item: what it is on the left, what can be done with it on the right. */
function Row({ title, detail, children }: { title: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold text-fg">{title}</div>
        {detail ? <div className="truncate text-xs text-muted">{detail}</div> : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </li>
  );
}

/**
 * ManageDialog is one service account: its details, its roles, its connected accounts and its
 * secrets, each part editable by whoever the server lets change it.
 */
function ManageDialog({
  account,
  roles,
  runsFor,
  onClose,
}: {
  account: ServiceAccount;
  roles: Role[];
  runsFor: string[];
  onClose: () => void;
}) {
  const viewer = useViewer();
  const admin = canManageInfra(viewer);
  const owner = canManageUsers(viewer);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{account.name}</DialogTitle>
          <DialogDescription>
            {account.login}. It can't sign in. What it may do comes from its roles alone.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-5">
          <DetailsSection account={account} editable={admin} />
          <RolesSection account={account} roles={roles} editable={owner} />
          {account.manageable && viewer?.agentEnabled ? (
            <>
              <GitHubSection account={account} />
              <McpSection account={account} />
            </>
          ) : null}
          {account.manageable ? <SecretsSection account={account} /> : null}
          {admin ? <DeleteSection account={account} runsFor={runsFor} onDeleted={onClose} /> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DetailsSection({ account, editable }: { account: ServiceAccount; editable: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [description, setDescription] = useState(account.description);
  const save = useMutation({
    mutationFn: () => users.updateServiceAccount({ login: account.login, description }),
    onSuccess: async () => {
      toast(`${account.name} saved.`, "ok");
      await qc.invalidateQueries({ queryKey: accountsKey });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  return (
    <Section title="Details" hint={editable ? undefined : "Admins and owners change these."}>
      <Field id="sa-edit-description" label="What it is for">
        <Textarea
          id="sa-edit-description"
          value={description}
          maxLength={200}
          disabled={!editable}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      {editable ? (
        <Actions>
          <Button size="sm" onClick={() => save.mutate()} disabled={description === account.description || save.isPending}>
            Save details
          </Button>
        </Actions>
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
        <>
          <ul className="divide-y divide-hairline rounded-md border border-border px-3">
            {roles.map((r) => {
              const id = `sa-role-${r.id}`;
              return (
                <li key={r.id} className="flex items-start gap-3 py-2.5">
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
          <Actions>
            <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
              Save roles
            </Button>
          </Actions>
        </>
      )}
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
  const action = gh?.connected ? (
    <Button size="sm" variant="outline" onClick={() => disconnect.mutate()} disabled={disconnect.isPending}>
      Disconnect
    </Button>
  ) : gh?.available ? (
    <Button size="sm" onClick={() => connect.mutate()} disabled={connect.isPending}>
      Connect GitHub
    </Button>
  ) : null;
  return (
    <Section
      title="GitHub"
      hint="Sign in to GitHub as the account's own GitHub user first: whoever GitHub has signed in is who it connects."
      action={action}
    >
      {query.error ? (
        <Alert variant="destructive" title="Could not read its GitHub account">
          {errorMessage(query.error)}
        </Alert>
      ) : gh?.connected ? (
        <p className="text-sm text-soft">
          Connected as <strong className="text-fg">@{gh.githubLogin}</strong>
          {gh.needsReconnect ? " (needs reconnecting)" : ""}.
        </p>
      ) : gh && !gh.available ? (
        <p className="text-sm text-muted">The GitHub App has no client id and secret, so accounts can't be connected.</p>
      ) : (
        <p className="text-sm text-soft">Not connected, so its pushes use the GitHub App.</p>
      )}
    </Section>
  );
}

type McpDraft = { name: string; url: string; description: string; config: string };

/**
 * McpSection is the account's own MCP connections: to one of the organization's servers, with
 * a token or a sign-in of its own, or to any other server an admin adds for it by name and
 * address, the way a person adds their own.
 */
function McpSection({ account }: { account: ServiceAccount }) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["agent", "mcp", account.login];
  const query = useQuery({ queryKey: key, queryFn: () => agent.listMcpServers({ forLogin: account.login }) });
  const [adding, setAdding] = useState(false);
  const servers = query.data?.servers ?? [];
  const shared = servers.filter((s) => !s.owner);
  const own = servers.filter((s) => s.owner === account.login);
  const names = [...new Set([...shared.map((s) => s.name), ...own.map((s) => s.name)])].sort();
  const refresh = () => qc.invalidateQueries({ queryKey: key });

  // A sign-in registers the account's own server first when it has none, then sends the
  // browser to the server's authorization page; the callback brings it back here.
  const signIn = useMutation({
    mutationFn: async (v: { draft: McpDraft; registered: boolean }) => {
      if (!v.registered) {
        await agent.createMcpServer({ server: { ...v.draft, enabled: true }, forLogin: account.login });
      }
      return agent.startMcpOAuth({ name: v.draft.name, redirectUri: callbackURL(), forLogin: account.login });
    },
    onSuccess: (res, v) => {
      rememberPending({
        flowId: res.flowId,
        state: res.state,
        name: v.draft.name,
        issuer: res.issuer,
        returnTo: RETURN_TO,
        returnLabel: "Service accounts",
      });
      window.location.assign(res.authorizeUrl);
    },
    onError: async (err) => {
      toast(errorMessage(err));
      await refresh();
    },
  });

  return (
    <Section
      title="MCP servers"
      hint="Its own token or sign-in for a server. A playbook it runs uses these instead of the organization's."
      action={
        adding ? null : (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <Plus /> Add a server
          </Button>
        )
      }
    >
      {adding ? (
        <AddMcpServer
          account={account}
          taken={names}
          onDone={async () => {
            setAdding(false);
            await refresh();
          }}
          onSignIn={(draft) => signIn.mutate({ draft, registered: false })}
        />
      ) : null}
      {query.error ? (
        <Alert variant="destructive" title="Could not list MCP servers">
          {errorMessage(query.error)}
        </Alert>
      ) : names.length === 0 ? (
        adding ? null : <p className="text-sm text-muted">No MCP servers yet. Add one, or add one for the organization.</p>
      ) : (
        <ul className="divide-y divide-hairline rounded-md border border-border px-3">
          {names.map((name) => (
            <McpRow
              key={name}
              account={account}
              shared={shared.find((s) => s.name === name)}
              own={own.find((s) => s.name === name)}
              onChanged={refresh}
              onSignIn={(draft, registered) => signIn.mutate({ draft, registered })}
              busy={signIn.isPending}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

function draftOf(s: McpServer): McpDraft {
  return { name: s.name, url: s.url, description: s.description, config: s.config };
}

function McpRow({
  account,
  shared,
  own,
  onChanged,
  onSignIn,
  busy,
}: {
  account: ServiceAccount;
  shared?: McpServer;
  own?: McpServer;
  onChanged: () => Promise<unknown>;
  onSignIn: (draft: McpDraft, registered: boolean) => void;
  busy: boolean;
}) {
  const toast = useToast();
  const [tokenOpen, setTokenOpen] = useState(false);
  const [token, setToken] = useState("");
  const server = (own ?? shared)!;
  const name = server.name;

  const saveToken = useMutation({
    mutationFn: async () => {
      if (own) {
        await agent.setMcpServerToken({ name, token: token.trim(), forLogin: account.login });
        return;
      }
      await agent.createMcpServer({
        server: { ...draftOf(shared!), enabled: true },
        token: token.trim(),
        forLogin: account.login,
      });
    },
    onSuccess: async () => {
      setToken("");
      setTokenOpen(false);
      toast(`${account.name} is connected to ${name}.`, "ok");
      await onChanged();
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: () => agent.deleteMcpServer({ name, forLogin: account.login }),
    onSuccess: async () => {
      await onChanged();
    },
    onError: (err) => toast(errorMessage(err)),
  });

  const status = own
    ? own.authKind === "oauth"
      ? "Signed in"
      : own.tokenSet
        ? `Connected${own.tokenHint ? ` (…${own.tokenHint})` : ""}`
        : "Added, no token or sign-in yet"
    : "The organization's · not connected";
  const where = own && !shared ? `Its own · ${own.url}` : server.url;
  const inputId = `sa-mcp-${name}`;

  return (
    <li className="py-2.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-fg">{name}</div>
          <div className="truncate text-xs text-muted">
            {status} · {where}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!tokenOpen ? (
            <>
              <Button size="sm" variant="outline" onClick={() => onSignIn(draftOf(server), Boolean(own))} disabled={busy}>
                Sign in
              </Button>
              <Button size="sm" variant="outline" onClick={() => setTokenOpen(true)}>
                {own?.tokenSet ? "Replace token" : "Use a token"}
              </Button>
            </>
          ) : null}
          {own ? (
            <Button size="sm" variant="outline" className="text-err" onClick={() => remove.mutate()} disabled={remove.isPending}>
              Remove
            </Button>
          ) : null}
        </div>
      </div>
      {tokenOpen ? (
        <div className="mt-3 flex flex-col gap-2">
          <label htmlFor={inputId} className="sr-only">
            {name} token for {account.name}
          </label>
          <Input
            id={inputId}
            type="password"
            autoComplete="off"
            placeholder="Its token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <Actions>
            <Button size="sm" variant="outline" onClick={() => setTokenOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" onClick={() => saveToken.mutate()} disabled={token.trim() === "" || saveToken.isPending}>
              Save token
            </Button>
          </Actions>
        </div>
      ) : null}
    </li>
  );
}

/** AddMcpServer is any MCP server, by name and address, added as the account's own. */
function AddMcpServer({
  account,
  taken,
  onDone,
  onSignIn,
}: {
  account: ServiceAccount;
  taken: string[];
  onDone: () => Promise<unknown>;
  onSignIn: (draft: McpDraft) => void;
}) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const nameOk = MCP_NAME_RE.test(name) && !taken.includes(name);
  const urlOk = /^https?:\/\/\S+$/.test(url.trim());
  const draft: McpDraft = { name, url: url.trim(), description: "", config: "" };

  const add = useMutation({
    mutationFn: () =>
      agent.createMcpServer({ server: { ...draft, enabled: true }, token: token.trim(), forLogin: account.login }),
    onSuccess: async () => {
      toast(`${name} added for ${account.name}.`, "ok");
      await onDone();
    },
    onError: (err) => toast(errorMessage(err)),
  });

  return (
    <div
      role="group"
      aria-label={`Add a server for ${account.name}`}
      className="flex flex-col gap-3 rounded-md border border-border bg-raised p-3"
    >
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <Field id="sa-mcp-new-name" label="Name" hint={taken.includes(name) ? "That name is already in the list." : "What a playbook names it."}>
          <Input
            id="sa-mcp-new-name"
            value={name}
            placeholder="sentry"
            onChange={(e) => setName(e.target.value.trim().toLowerCase())}
            aria-invalid={name !== "" && !nameOk}
          />
        </Field>
        <Field id="sa-mcp-new-url" label="Address">
          <Input
            id="sa-mcp-new-url"
            value={url}
            placeholder="https://mcp.example.com/mcp"
            onChange={(e) => setUrl(e.target.value)}
            aria-invalid={url !== "" && !urlOk}
          />
        </Field>
      </div>
      <Field id="sa-mcp-new-token" label="Token" hint="Leave it empty to sign in instead.">
        <Input
          id="sa-mcp-new-token"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
      </Field>
      <Actions>
        <Button size="sm" variant="outline" onClick={() => void onDone()}>
          Cancel
        </Button>
        {token.trim() === "" ? (
          <Button size="sm" onClick={() => onSignIn(draft)} disabled={!nameOk || !urlOk}>
            Add and sign in
          </Button>
        ) : (
          <Button size="sm" onClick={() => add.mutate()} disabled={!nameOk || !urlOk || add.isPending}>
            Add server
          </Button>
        )}
      </Actions>
    </div>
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
      hint="Its own values for what a playbook asks of whoever it runs for (user_secrets). Nobody can read one back."
    >
      {query.error ? (
        <Alert variant="destructive" title="Could not list its secrets">
          {errorMessage(query.error)}
        </Alert>
      ) : rows.length > 0 ? (
        <ul className="divide-y divide-hairline rounded-md border border-border px-3">
          {rows.map((s) => (
            <Row key={s.name} title={<code>{s.name}</code>} detail={`Version ${s.version}`}>
              <Button
                size="sm"
                variant="outline"
                className="text-err"
                onClick={() => remove.mutate(s.name)}
                disabled={remove.isPending}
                aria-label={`Delete ${s.name}`}
              >
                Delete
              </Button>
            </Row>
          ))}
        </ul>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="sa-secret-name" label="Name">
          <Input id="sa-secret-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="LINEAR_API_KEY" />
        </Field>
        <Field id="sa-secret-value" label="Value">
          <Input
            id="sa-secret-value"
            type="password"
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </Field>
      </div>
      <Actions>
        <Button size="sm" onClick={() => set.mutate()} disabled={name.trim() === "" || value === "" || set.isPending}>
          Save secret
        </Button>
      </Actions>
    </Section>
  );
}

/**
 * DeleteSection removes the account's connections at the conductor first, then the account,
 * which takes its roles and secrets with it. A connection that can't be removed stops the
 * delete, so nothing is left behind under a name somebody could later reuse.
 */
function DeleteSection({
  account,
  runsFor,
  onDeleted,
}: {
  account: ServiceAccount;
  runsFor: string[];
  onDeleted: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const viewer = useViewer();
  const [confirming, setConfirming] = useState(false);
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
      await qc.invalidateQueries({ queryKey: playbookAccessKey });
      await qc.invalidateQueries({ queryKey: ["roles"] });
      onDeleted();
    },
    onError: (err) => toast(errorMessage(err)),
  });
  return (
    <Section
      title="Delete"
      hint="Its roles, secrets and connected accounts go with it. What it already did stays in the audit log."
      action={
        confirming ? (
          <>
            <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" onClick={() => remove.mutate()} disabled={remove.isPending}>
              Delete {account.name}
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" className="text-err" onClick={() => setConfirming(true)}>
            Delete…
          </Button>
        )
      }
    >
      {confirming && runsFor.length > 0 ? (
        <Alert variant="warn" title={`${runsFor.join(", ")} ${runsFor.length === 1 ? "runs" : "run"} as it`}>
          For people outside Podium. {runsFor.length === 1 ? "It" : "They"} will refuse them until you change who can run{" "}
          {runsFor.length === 1 ? "it" : "them"}.
        </Alert>
      ) : null}
    </Section>
  );
}
