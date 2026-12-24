import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, Shield, Users } from "lucide-react";
import { Empty } from "../components/Empty";
import { TableSkeleton } from "../components/Skeleton";
import { useToast } from "../components/Toast";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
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
import { Tooltip } from "../components/ui/tooltip";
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
import type { Role, User } from "../gen/podium/v1/user_pb";
import { Input } from "../components/ui/input";
import { AREA_GROUPS, levelRank, playbookAccessKey, union } from "../lib/permissions";
import { grantedPlaybooks, roleSummary } from "../lib/serviceAccounts";
import { errorMessage, users } from "../lib/client";
import { absolute, relative } from "../lib/format";
import { useLeaveWarning } from "../lib/unsaved";
import { useViewer } from "../lib/identity";
import {
  RoleAdmin,
  RoleMember,
  RoleOwner,
  canManageUsers,
  canonicalRole,
  roleLabel,
} from "../lib/rbac";
import { cn } from "../lib/utils";

const ROLES = [RoleMember, RoleAdmin, RoleOwner] as const;
const ALL = "__all";
const NO_CUSTOM = "__none";

/**
 * UsersPage is who has signed in, and what each role may do.
 *
 * After a Google Workspace claim the tables are the whole of RBAC a human sees. The local
 * token and every node still do everything; Slack and Linear are not on this screen.
 */
export function UsersPage() {
  const viewer = useViewer();
  const toast = useToast();
  const qc = useQueryClient();
  const manage = canManageUsers(viewer);

  const query = useQuery({
    queryKey: ["users"],
    queryFn: () => users.listUsers({}),
    placeholderData: (prev) => prev,
  });

  useEffect(() => {
    if (query.error) toast(`ListUsers: ${errorMessage(query.error)}`);
  }, [query.error, toast]);

  const rows = useMemo(() => query.data?.users ?? [], [query.data]);
  const owners = useMemo(
    () => rows.filter((u) => canonicalRole(u.roles) === RoleOwner).length,
    [rows],
  );

  const rolesQuery = useQuery({ queryKey: ["roles"], queryFn: () => users.listRoles({}) });
  const roles = useMemo(() => rolesQuery.data?.roles ?? [], [rolesQuery.data]);
  const [editing, setEditing] = useState<User>();
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState(ALL);
  const custom = roles.filter((r) => !r.builtin);
  const q = search.trim().toLowerCase();
  const shown = rows.filter((u) => {
    if (q && !`${u.displayName} ${u.login}`.toLowerCase().includes(q)) return false;
    if (roleFilter === ALL) return true;
    if (roleFilter === NO_CUSTOM) return (u.customRoleIds ?? []).length === 0;
    if (ROLES.includes(roleFilter as (typeof ROLES)[number])) return canonicalRole(u.roles) === roleFilter;
    return (u.customRoleIds ?? []).includes(roleFilter);
  });
  const filtered = q !== "" || roleFilter !== ALL;

  const setRole = useMutation({
    mutationFn: (v: { login: string; role: string }) => users.setUserRole(v),
    onSuccess: async (res) => {
      toast(`${res.user?.login}: ${roleLabel(canonicalRole(res.user?.roles))}.`, "ok");
      await qc.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (err) => toast(errorMessage(err)),
  });

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 p-4">
        <p className="text-sm text-soft">
          What each role allows is on <Link to="/org/settings/roles" className="underline underline-offset-2">Roles</Link>.
        </p>
        {rows.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex min-h-7 items-center rounded-sm border border-border bg-raised px-2 text-xs font-bold">
              {filtered ? `${shown.length} of ${rows.length}` : rows.length} {rows.length === 1 ? "person" : "people"}
            </span>
            <span className="inline-flex min-h-7 items-center rounded-sm border border-border bg-raised px-2 text-xs font-bold">
              {owners} {owners === 1 ? "owner" : "owners"}
            </span>
          </div>
        ) : null}
      </div>

      {!manage ? (
        <div className="border-t border-border p-4">
          <Alert variant="info" title="You can see who is here">
            Changing a role takes the owner role. Ask an owner if you need more than your roles
            give you.
          </Alert>
        </div>
      ) : null}

      {rows.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3">
          <div className="relative min-w-0 flex-1 basis-64">
            <label htmlFor="members-search" className="sr-only">
              Search people
            </label>
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
            <Input
              id="members-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name or email"
              className="pl-9"
            />
          </div>
          <Select value={roleFilter} onValueChange={setRoleFilter}>
            <SelectTrigger className="w-full sm:w-56" aria-label="Show people with a role">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Everybody</SelectItem>
              {[RoleOwner, RoleAdmin].map((r) => (
                <SelectItem key={r} value={r}>
                  {roleLabel(r)}s
                </SelectItem>
              ))}
              {custom.map((r) => (
                <SelectItem key={r.id} value={r.id}>
                  In {r.name}
                </SelectItem>
              ))}
              <SelectItem value={NO_CUSTOM}>No custom role</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : null}

      {query.isPending ? (
        <TableSkeleton cols={4} />
      ) : rows.length === 0 ? (
        query.error ? (
          <Alert variant="destructive" title="Could not list users">
            {errorMessage(query.error)}
          </Alert>
        ) : (
          <Empty
            icon={Users}
            title="No one has signed in yet"
            hint="A login appears here the first time Tailscale or Google Workspace names them."
          />
        )
      ) : (
        <Table containerClassName="rounded-none border-0 bg-transparent" className="min-w-[640px]" stack>
          <caption className="sr-only">People</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={headCell}>Person</TableHead>
              <TableHead className={headCell}>Login</TableHead>
              <TableHead className={headCell}>Role</TableHead>
              <TableHead className={headCell}>Custom roles</TableHead>
              <TableHead className={headCell}>Last seen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="px-4 py-8 text-center text-sm text-muted">
                  Nobody matches.{" "}
                  <button
                    type="button"
                    className="font-semibold text-accent hover:text-accent-hover"
                    onClick={() => {
                      setSearch("");
                      setRoleFilter(ALL);
                    }}
                  >
                    Show everybody
                  </button>
                </TableCell>
              </TableRow>
            ) : null}
            {shown.map((u) => (
              <UserRow
                key={u.login}
                user={u}
                manage={manage}
                lastOwner={canonicalRole(u.roles) === RoleOwner && owners === 1}
                busy={setRole.isPending && setRole.variables?.login === u.login}
                onRole={(role) => setRole.mutate({ login: u.login, role })}
                roles={roles}
                onEditCustom={() => setEditing(u)}
              />
            ))}
          </TableBody>
        </Table>
      )}
      {editing ? (
        <CustomRolesDialog
          key={editing.login}
          user={editing}
          roles={roles}
          onClose={() => setEditing(undefined)}
        />
      ) : null}
    </div>
  );
}

const headCell =
  "px-4 py-3 text-xs font-[750] leading-[normal] tracking-[0.08em] text-muted uppercase";

function UserRow({
  user,
  manage,
  lastOwner,
  busy,
  onRole,
  roles,
  onEditCustom,
}: {
  user: User;
  manage: boolean;
  lastOwner: boolean;
  busy: boolean;
  onRole: (role: string) => void;
  roles: Role[];
  onEditCustom: () => void;
}) {
  const role = canonicalRole(user.roles);
  const name = user.displayName || user.login;
  return (
    <TableRow>
      <TableCell className="px-4 py-4">
        <div className="min-w-0">
          <strong className="block truncate text-sm">{name}</strong>
          {user.hostedDomain ? (
            <span className="block truncate text-xs text-muted">{user.hostedDomain}</span>
          ) : null}
        </div>
      </TableCell>
      <TableCell data-stack="full" className="px-4 py-4 text-sm break-all text-soft">
        {user.login}
      </TableCell>
      <TableCell data-stack="side" className="px-4 py-4">
        {manage ? (
          <Tooltip
            label={lastOwner ? "An instance with no owner cannot recover from the UI." : undefined}
          >
            <span className="inline-flex">
              <Select
                value={role}
                onValueChange={onRole}
                disabled={busy || lastOwner}
              >
                <SelectTrigger size="sm" className="w-32" aria-label={`Role for ${user.login}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ROLES.map((r) => (
                    <SelectItem key={r} value={r}>
                      {roleLabel(r)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </span>
          </Tooltip>
        ) : (
          <RoleBadge role={role} />
        )}
      </TableCell>
      <TableCell data-label="Custom roles" className="px-4 py-4">
        {/* Edit keeps the cell's right edge, so it sits in the same place on every row. */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {(user.customRoleIds ?? []).map((id) => (
              <Badge key={id} variant="run">
                {roles.find((r) => r.id === id)?.name ?? id}
              </Badge>
            ))}
            {(user.customRoleIds ?? []).length === 0 ? <span className="text-sm text-muted">None</span> : null}
          </div>
          {manage ? (
            <Button
              variant="outline"
              size="xs"
              className="shrink-0"
              onClick={onEditCustom}
              aria-label={`Edit custom roles for ${user.login}`}
            >
              Edit
            </Button>
          ) : null}
        </div>
      </TableCell>
      <TableCell
        data-label="Last seen"
        className="px-4 py-4 text-sm whitespace-nowrap text-soft"
        title={absolute(user.lastSeenAt)}
      >
        {relative(user.lastSeenAt)}
      </TableCell>
    </TableRow>
  );
}

function RoleBadge({ role }: { role: string }) {
  const variant = role === RoleOwner ? "ok" : role === RoleAdmin ? "run" : "idle";
  return (
    <Badge variant={variant} className={cn(role === RoleOwner && "gap-1")}>
      {role === RoleOwner ? <Shield /> : null}
      {roleLabel(role)}
    </Badge>
  );
}

/**
 * CustomRolesDialog is an owner ticking which custom roles one person holds, with what that
 * gives them added up: their built-in role, Member and every role ticked.
 */
function CustomRolesDialog({ user, roles, onClose }: { user: User; roles: Role[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [picked, setPicked] = useState<string[]>(user.customRoleIds ?? []);
  const custom = roles.filter((r) => !r.builtin);
  const accessQuery = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const access = accessQuery.data?.access ?? [];
  const saved = user.customRoleIds ?? [];
  const dirty = picked.length !== saved.length || picked.some((id) => !saved.includes(id));
  useLeaveWarning(dirty);
  const builtin = canonicalRole(user.roles);
  const name = user.displayName || user.login;

  const save = useMutation({
    mutationFn: () => users.setUserCustomRoles({ login: user.login, roleIds: picked }),
    onSuccess: async () => {
      toast(`${name}'s roles saved.`, "ok");
      await qc.invalidateQueries({ queryKey: ["users"] });
      await qc.invalidateQueries({ queryKey: ["roles"] });
      onClose();
    },
  });

  const everything = builtin === RoleOwner || builtin === RoleAdmin;
  const member = roles.find((r) => r.id === RoleMember)?.permissions ?? {};
  const gets = union([member, ...custom.filter((r) => picked.includes(r.id)).map((r) => r.permissions)]);
  const all = AREA_GROUPS.flatMap((g) => g.areas);
  const edits = all.filter((a) => levelRank(gets[a.area]) >= 2).map((a) => a.label);
  const views = all.filter((a) => levelRank(gets[a.area]) === 1).map((a) => a.label);
  const runs = grantedPlaybooks(picked, access);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{name}'s roles</DialogTitle>
          <DialogDescription>
            {roleLabel(builtin)} is set in the table. What they may do adds up across every role ticked here.
          </DialogDescription>
        </DialogHeader>
        {custom.length === 0 ? (
          <p className="text-sm text-muted">
            There are no custom roles yet. Add one on <Link to="/org/settings/roles" className="underline">Roles</Link>.
          </p>
        ) : (
          <ul className="flex flex-col">
            {custom.map((r) => {
              const id = `custom-role-${r.id}`;
              return (
                <li key={r.id} className="flex items-start gap-3 border-b border-hairline py-3 last:border-b-0">
                  <Checkbox
                    id={id}
                    checked={picked.includes(r.id)}
                    onCheckedChange={(on) =>
                      setPicked(on ? [...picked, r.id] : picked.filter((x) => x !== r.id))
                    }
                  />
                  <label htmlFor={id} className="min-w-0 text-sm">
                    <span className="block font-semibold text-fg">{r.name}</span>
                    <span className="block text-xs text-muted">{roleSummary(r, access)}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex flex-col gap-1 bg-raised px-3.5 py-3 text-sm text-soft">
          <strong className="text-fg">What {name} gets</strong>
          {everything ? (
            <span>Everything: {roleLabel(builtin)} holds every permission, whatever is ticked.</span>
          ) : (
            <>
              <span>Edits: {edits.length > 0 ? edits.join(", ") : "nothing"}.</span>
              <span>Views: {views.length > 0 ? views.join(", ") : "nothing else"}.</span>
              <span>
                Restricted playbooks: {runs.length > 0 ? runs.map((p) => `/${p}`).join(", ") : "none"}.
              </span>
            </>
          )}
        </div>
        {save.error ? (
          <Alert variant="destructive" title="Not saved">
            {errorMessage(save.error)}
          </Alert>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
            {save.isPending ? "Saving…" : "Save roles"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
