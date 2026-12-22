import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Users, X } from "lucide-react";
import { Empty } from "../components/Empty";
import { TableSkeleton } from "../components/Skeleton";
import { useToast } from "../components/Toast";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "../components/ui/toggle-group";
import type { Role } from "../gen/podium/v1/user_pb";
import { agent, errorMessage, users } from "../lib/client";
import { useViewer } from "../lib/identity";
import {
  AREA_GROUPS,
  areaLabel,
  levelLabel,
  levelRank,
  playbookAccessKey,
  type AreaGroup,
} from "../lib/permissions";
import { canManageInfra, canManageUsers, RoleAdmin, RoleMember, RoleOwner } from "../lib/rbac";
import { cn } from "../lib/utils";

const rolesKey = ["roles"];
const NEW = "new";

/**
 * RolesPage is Settings → Roles: every role, and for the one open, what it allows and who
 * holds it. Owner and admin hold everything and are shown, not edited. Member is what
 * everybody signed in gets, and an owner may narrow or widen it. A custom role adds to Member.
 * Only an owner changes any of it; everybody who may see Members may read it.
 */
export function RolesPage() {
  const viewer = useViewer();
  const manage = canManageUsers(viewer);
  const rolesQuery = useQuery({ queryKey: rolesKey, queryFn: () => users.listRoles({}) });
  const usersQuery = useQuery({ queryKey: ["users"], queryFn: () => users.listUsers({}) });
  const [selected, setSelected] = useState<string>(RoleMember);

  const roles = useMemo(() => rolesQuery.data?.roles ?? [], [rolesQuery.data]);
  const offered = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const a of rolesQuery.data?.areas ?? []) out.set(a.area, a.levels);
    return out;
  }, [rolesQuery.data]);

  if (rolesQuery.isPending) return <TableSkeleton cols={2} />;
  if (rolesQuery.isError) {
    return (
      <div className="p-4">
        <Alert variant="destructive" title="Could not list roles">
          {errorMessage(rolesQuery.error)}
        </Alert>
      </div>
    );
  }

  const builtin = roles.filter((r) => r.builtin);
  const custom = roles.filter((r) => !r.builtin);
  const member = roles.find((r) => r.id === RoleMember);
  const open = selected === NEW ? undefined : (roles.find((r) => r.id === selected) ?? member);

  return (
    <div className="flex flex-wrap items-start gap-6 p-6">
      <aside className="flex min-w-0 flex-[1_1_240px] flex-col gap-2" aria-label="Roles">
        <RoleList title="Built in" roles={builtin} selected={open?.id} onSelect={setSelected} />
        <RoleList
          title="Custom"
          roles={custom}
          selected={selected === NEW ? NEW : open?.id}
          onSelect={setSelected}
          empty="No custom roles yet. Add one to give a group of people more than Member."
        />
        {manage ? (
          <Button variant="outline" className="mt-2" onClick={() => setSelected(NEW)}>
            <Plus /> Add a role
          </Button>
        ) : null}
      </aside>
      <section className="min-w-0 flex-[999_1_600px] rounded-md border border-border bg-panel">
        <RoleEditor
          // Keyed so switching roles, or a save landing, starts the form from what is stored.
          key={open ? `${open.id}:${open.updatedAt?.seconds ?? ""}` : NEW}
          role={open}
          member={member}
          offered={offered}
          people={usersQuery.data?.users ?? []}
          manage={manage}
          onCreated={(id) => setSelected(id)}
          onDeleted={() => setSelected(RoleMember)}
          roleNames={new Map(roles.map((r) => [r.id, r.name]))}
        />
      </section>
    </div>
  );
}

function RoleList({
  title,
  roles,
  selected,
  onSelect,
  empty,
}: {
  title: string;
  roles: Role[];
  selected?: string;
  onSelect: (id: string) => void;
  empty?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <h2 className="text-2xs font-bold tracking-[0.08em] text-faint uppercase">{title}</h2>
      {roles.length === 0 && empty ? (
        <p className="text-xs text-muted">{empty}</p>
      ) : (
        <ul className="overflow-hidden rounded-md border border-border bg-panel">
          {roles.map((r) => (
            <li key={r.id} className="border-b border-hairline last:border-b-0">
              <button
                type="button"
                aria-current={selected === r.id ? "true" : undefined}
                onClick={() => onSelect(r.id)}
                className={cn(
                  "block w-full px-3.5 py-3 text-left transition-colors duration-150 hover:bg-raised",
                  selected === r.id && "bg-raised",
                )}
              >
                <span className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate text-sm font-semibold text-fg">{r.name}</span>
                  <span
                    className="inline-flex shrink-0 items-center gap-1 text-xs text-muted tabular-nums"
                    aria-label={`${r.memberCount} ${r.memberCount === 1 ? "person" : "people"}`}
                  >
                    <Users aria-hidden className="size-3.5 translate-y-[2px]" />
                    {r.memberCount}
                  </span>
                </span>
                {roleSummary(r) ? <span className="mt-0.5 block text-xs text-muted">{roleSummary(r)}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** roleSummary is the line under a role's name: what it is, without its head count. */
function roleSummary(r: Role): string {
  if (r.id === RoleOwner) return "Everything, including people and roles";
  if (r.id === RoleAdmin) return "Everything except people and roles";
  if (r.id === RoleMember) return "Everybody signed in";
  return r.description;
}

type Draft = { name: string; description: string; permissions: Record<string, string> };

function RoleEditor({
  role,
  member,
  offered,
  people,
  manage,
  onCreated,
  onDeleted,
  roleNames,
}: {
  roleNames: Map<string, string>;
  role?: Role;
  member?: Role;
  offered: Map<string, string[]>;
  people: { login: string; displayName: string; customRoleIds: string[] }[];
  manage: boolean;
  onCreated: (id: string) => void;
  onDeleted: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const creating = !role;
  const fixed = role?.id === RoleOwner || role?.id === RoleAdmin;
  const isMember = role?.id === RoleMember;
  const editable = manage && !fixed;
  const initial: Draft = {
    name: role?.name ?? "",
    description: role?.description ?? "",
    permissions: { ...(role?.permissions ?? {}) },
  };
  const [draft, setDraft] = useState<Draft>(initial);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: rolesKey });
    await qc.invalidateQueries({ queryKey: ["users"] });
  };
  const save = useMutation({
    mutationFn: async () => {
      const body = { name: draft.name.trim(), description: draft.description.trim(), permissions: draft.permissions };
      if (creating) return (await users.createRole(body)).role;
      return (await users.updateRole({ id: role.id, ...body })).role;
    },
    onSuccess: async (saved) => {
      toast(creating ? `${saved?.name} added.` : `${saved?.name} saved.`, "ok");
      await refresh();
      if (creating && saved) onCreated(saved.id);
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: () => users.deleteRole({ id: role?.id ?? "" }),
    onSuccess: async () => {
      toast(`${role?.name} deleted.`, "ok");
      setConfirmDelete(false);
      await refresh();
      onDeleted();
    },
    onError: (err) => toast(errorMessage(err)),
  });

  const title = creating ? "New role" : role.name;
  const groups = groupsFor(offered);
  // A custom role adds to Member, so where Member already gives as much the setting does
  // nothing; say so rather than let an owner think they took something away.
  const floor = role?.builtin ? undefined : member?.permissions;

  return (
    <div className="flex flex-col gap-7 p-6">
      <div className="flex flex-wrap items-end gap-4">
        {isMember || fixed ? (
          <div className="min-w-0 flex-[1_1_320px]">
            <h2 className="text-lg font-bold text-fg">{title}</h2>
            <p className="text-sm text-soft">{role?.description}</p>
          </div>
        ) : (
          <>
            <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1.5">
              <Label htmlFor="role-name">Role name</Label>
              <Input
                id="role-name"
                value={draft.name}
                maxLength={40}
                disabled={!editable}
                placeholder="Ops"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </div>
            <div className="flex min-w-0 flex-[2_1_320px] flex-col gap-1.5">
              <Label htmlFor="role-description">Description</Label>
              <Input
                id="role-description"
                value={draft.description}
                maxLength={200}
                disabled={!editable}
                placeholder="What this group works on"
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </div>
          </>
        )}
        {editable ? (
          <div className="flex gap-2">
            {!creating && !isMember ? (
              <Button variant="outline" className="text-err" onClick={() => setConfirmDelete(true)}>
                Delete role
              </Button>
            ) : null}
            <Button
              onClick={() => save.mutate()}
              disabled={!dirty || save.isPending || (!isMember && draft.name.trim() === "")}
            >
              {creating ? "Add role" : "Save changes"}
            </Button>
          </div>
        ) : null}
      </div>

      {fixed ? (
        <Alert variant="info" title={`${title} holds everything`}>
          {role.id === RoleOwner
            ? "Owners can do everything, including changing people and roles. Give someone this role on Members."
            : "Admins can do everything except change people and roles, and can run every playbook."}
        </Alert>
      ) : null}

      <div className="flex flex-col gap-3">
        <div>
          <h3 className="text-lg font-bold text-fg">What {creating ? "this role" : title} can see and change</h3>
          <p className="text-sm text-muted">
            View shows a page and what is on it. Edit also lets them change it. None hides it.
          </p>
        </div>
        {groups.map((g) => (
          <AreaTable
            key={g.label}
            group={g}
            offered={offered}
            value={fixed ? fullOf(offered) : draft.permissions}
            floor={floor}
            disabled={!editable}
            onChange={(area, level) =>
              setDraft({ ...draft, permissions: { ...draft.permissions, [area]: level } })
            }
          />
        ))}
      </div>

      {!creating && !role.builtin ? <RolePlaybooks role={role} roleNames={roleNames} /> : null}

      {!creating && !role.builtin ? <RolePeople role={role} people={people} manage={manage} /> : null}

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {title}?</DialogTitle>
            <DialogDescription>
              Everybody who holds it loses what it gave them, and keeps their other roles.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDelete(false)}>
              Keep it
            </Button>
            <Button variant="destructive" onClick={() => remove.mutate()} disabled={remove.isPending}>
              Delete role
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** groupsFor is AREA_GROUPS with any area the server offers that this build cannot name. */
function groupsFor(offered: Map<string, string[]>): AreaGroup[] {
  const known = new Set(AREA_GROUPS.flatMap((g) => g.areas.map((a) => a.area)));
  const extra = [...offered.keys()].filter((a) => !known.has(a));
  const groups = AREA_GROUPS.map((g) => ({ ...g, areas: g.areas.filter((a) => offered.has(a.area)) }));
  if (extra.length > 0) {
    groups.push({ label: "Other", areas: extra.map((a) => ({ area: a, label: areaLabel(a), hint: "" })) });
  }
  return groups.filter((g) => g.areas.length > 0);
}

function fullOf(offered: Map<string, string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [area, levels] of offered) out[area] = levels.includes("edit") ? "edit" : (levels[0] ?? "none");
  return out;
}

function AreaTable({
  group,
  offered,
  value,
  floor,
  disabled,
  onChange,
}: {
  group: AreaGroup;
  offered: Map<string, string[]>;
  value: Record<string, string>;
  floor?: Record<string, string>;
  disabled: boolean;
  onChange: (area: string, level: string) => void;
}) {
  return (
    <Table containerClassName="rounded-md border border-border" className="min-w-[560px]">
      <caption className="sr-only">{group.label}</caption>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="px-4 py-2.5 text-xs font-bold tracking-[0.08em] text-muted uppercase">
            {group.label}
          </TableHead>
          {/* As wide as its toggle and no wider, so every toggle ends on the table's right edge. */}
          <TableHead className="w-px px-4 py-2.5 text-xs font-bold tracking-[0.08em] whitespace-nowrap text-muted uppercase">
            Access
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {group.areas.map((a) => {
          const levels = offered.get(a.area) ?? [];
          const current = value[a.area] ?? "none";
          const through = floor?.[a.area] ?? "none";
          const covered = levelRank(through) > 0 && levelRank(through) >= levelRank(current);
          return (
            <TableRow key={a.area}>
              <TableCell className="px-4 py-3 align-top">
                <span className="block text-sm font-semibold text-fg">{a.label}</span>
                {a.hint ? <span className="block text-xs text-muted">{a.hint}</span> : null}
                {covered ? (
                  <span className="mt-1 block text-xs text-soft">
                    Everybody has {levelLabel(through).toLowerCase()} through Member.
                  </span>
                ) : null}
              </TableCell>
              <TableCell className="px-4 py-3 align-middle">
                <ToggleGroup
                  type="single"
                  value={current}
                  disabled={disabled}
                  aria-label={`${a.label} access`}
                  onValueChange={(v) => v && onChange(a.area, v)}
                  className="rounded-md"
                >
                  {["none", "view", "edit"].map((l) => (
                    <ToggleGroupItem
                      key={l}
                      value={l}
                      disabled={disabled || (l !== "none" && !levels.includes(l))}
                      // Equal widths: None, View and Edit fall in the same place on every row.
                      className="h-8 w-16 justify-center px-0 text-sm data-[state=on]:bg-accent data-[state=on]:text-accent-ink"
                    >
                      {levelLabel(l)}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function RolePeople({
  role,
  people,
  manage,
}: {
  role: Role;
  people: { login: string; displayName: string; customRoleIds: string[] }[];
  manage: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const holders = people.filter((p) => (p.customRoleIds ?? []).includes(role.id));
  const others = people.filter((p) => !(p.customRoleIds ?? []).includes(role.id));
  const set = useMutation({
    mutationFn: (v: { login: string; roleIds: string[] }) => users.setUserCustomRoles(v),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["users"] });
      await qc.invalidateQueries({ queryKey: rolesKey });
    },
    onError: (err) => toast(errorMessage(err)),
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold text-fg">People in {role.name}</h3>
          <p className="text-sm text-muted">Roles add up. Someone in two roles gets both.</p>
        </div>
        {manage && others.length > 0 ? (
          <Select
            value=""
            onValueChange={(login) => {
              const p = others.find((o) => o.login === login);
              if (p) set.mutate({ login, roleIds: [...p.customRoleIds, role.id] });
            }}
          >
            <SelectTrigger className="w-56" aria-label={`Add someone to ${role.name}`}>
              <SelectValue placeholder="Add people" />
            </SelectTrigger>
            <SelectContent>
              {others.map((p) => (
                <SelectItem key={p.login} value={p.login}>
                  {p.displayName || p.login}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>
      {holders.length === 0 ? (
        <Empty title="Nobody holds this role yet" hint="Add people here, or on Members." />
      ) : (
        <ul className="flex flex-wrap gap-2">
          {holders.map((p) => (
            <li
              key={p.login}
              className="inline-flex items-center gap-2 rounded-sm border border-border py-1 pr-1 pl-2.5 text-sm"
            >
              <span className="truncate">{p.displayName || p.login}</span>
              {p.customRoleIds.length > 1 ? <Badge variant="idle">{p.customRoleIds.length} roles</Badge> : null}
              {manage ? (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Remove ${p.displayName || p.login} from ${role.name}`}
                  disabled={set.isPending}
                  onClick={() =>
                    set.mutate({ login: p.login, roleIds: p.customRoleIds.filter((id) => id !== role.id) })
                  }
                >
                  <X />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * RolePlaybooks is which restricted playbooks a custom role may run. Open playbooks are
 * everybody's and are named in a line, not given a row: a grant on one would do nothing until
 * it is restricted, which is decided on the playbook. Admins and owners change it.
 */
function RolePlaybooks({ role, roleNames }: { role: Role; roleNames: Map<string, string> }) {
  const viewer = useViewer();
  const manage = canManageInfra(viewer);
  const qc = useQueryClient();
  const toast = useToast();
  const accessQuery = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const playbooksQuery = useQuery({
    queryKey: ["agent", "playbooks"],
    queryFn: () => agent.listPlaybooks({}),
    enabled: viewer?.agentEnabled === true,
  });
  const set = useMutation({
    mutationFn: (v: { playbook: string; grants: Record<string, string> }) =>
      users.setPlaybookAccess({ access: { playbook: v.playbook, restricted: true, grants: v.grants } }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: playbookAccessKey });
    },
    onError: (err) => toast(errorMessage(err)),
  });

  const restricted = (accessQuery.data?.access ?? []).filter((a) => a.restricted);
  const restrictedNames = new Set(restricted.map((a) => a.playbook));
  const open = (playbooksQuery.data?.playbooks ?? []).map((p) => p.name).filter((n) => !restrictedNames.has(n));

  return (
    <div className="flex flex-col gap-3">
      <div>
        <h3 className="text-lg font-bold text-fg">Playbooks {role.name} can run</h3>
        <p className="text-sm text-muted">
          Use runs the playbook and shows its chats, tasks and artifacts. Edit also changes it. Admins and owners can
          always run every playbook.
        </p>
      </div>
      {accessQuery.isError ? (
        <Alert variant="destructive" title="Could not read playbook access">
          {errorMessage(accessQuery.error)}
        </Alert>
      ) : restricted.length === 0 ? (
        <Empty
          title="No playbook is restricted"
          hint="Every playbook is open to everybody. Keep one to some roles from its page under Playbooks."
        />
      ) : (
        <Table containerClassName="rounded-md border border-border" className="min-w-[600px]">
          <caption className="sr-only">Playbooks {role.name} can run</caption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {["Playbook", "Also open to", "Access"].map((h, i) => (
                <TableHead
                  key={h}
                  className={cn(
                    "px-4 py-2.5 text-xs font-bold tracking-[0.08em] text-muted uppercase",
                    i === 0 && "w-[38%]",
                    i === 1 && "w-[28%]",
                  )}
                >
                  {h}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {restricted.map((a) => {
              const others = Object.entries(a.grants)
                .filter(([id, l]) => id !== role.id && (l === "use" || l === "edit"))
                .map(([id]) => roleNames.get(id) ?? id);
              return (
                <TableRow key={a.playbook}>
                  <TableCell className="px-4 py-3 font-mono text-[13px] text-fg">{a.playbook}</TableCell>
                  <TableCell className="px-4 py-3 text-sm text-soft">
                    {others.length > 0 ? others.join(", ") : "No other role"}
                  </TableCell>
                  <TableCell className="px-4 py-3">
                    <ToggleGroup
                      type="single"
                      value={a.grants[role.id] ?? "none"}
                      disabled={!manage || set.isPending}
                      aria-label={`${role.name} access to ${a.playbook}`}
                      onValueChange={(v) => {
                        if (!v) return;
                        const grants = { ...a.grants };
                        if (v === "none") delete grants[role.id];
                        else grants[role.id] = v;
                        set.mutate({ playbook: a.playbook, grants });
                      }}
                      className="rounded-md"
                    >
                      {[
                        ["none", "None"],
                        ["use", "Use"],
                        ["edit", "Edit"],
                      ].map(([v, label]) => (
                        <ToggleGroupItem
                          key={v}
                          value={v}
                          className="h-8 px-3 text-sm data-[state=on]:bg-accent data-[state=on]:text-accent-ink"
                        >
                          {label}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {open.length > 0 ? (
        <p className="text-sm text-soft">
          Open to everybody, so not listed: <span className="font-mono text-[13px]">{open.join(", ")}</span>.
        </p>
      ) : null}
    </div>
  );
}
