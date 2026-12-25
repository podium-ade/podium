import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Copy, History, Plus, User, Users, X } from "lucide-react";
import { HolderPicker, type Holder } from "../components/access/HolderPicker";
import { LevelRow, LevelTable } from "../components/access/LevelTable";
import { LevelToggle } from "../components/access/LevelToggle";
import { TableSkeleton } from "../components/Skeleton";
import { useToast } from "../components/Toast";
import { Alert } from "../components/ui/alert";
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
import type { PlaybookAccess, Role, ServiceAccount, User as Person } from "../gen/podium/v1/user_pb";
import { auditLogPath } from "../lib/audit";
import { agent, errorMessage, users } from "../lib/client";
import { useViewer } from "../lib/identity";
import { serviceAccountPath } from "../lib/mcp";
import {
  AREA_GROUPS,
  PLAYBOOK_LEVELS,
  areaLabel,
  levelLabel,
  levelRank,
  playbookAccessKey,
  type AreaGroup,
} from "../lib/permissions";
import { canManageInfra, canManageUsers, RoleAdmin, RoleMember, RoleOwner } from "../lib/rbac";
import { serviceAccountsKey } from "../lib/serviceAccounts";
import { useLeaveWarning } from "../lib/unsaved";
import { cn } from "../lib/utils";

const rolesKey = ["roles"];
const NEW = "new";

/** Open is the role the editor shows: a stored one, or a new one, perhaps copied from another. */
type Open = { id: string; from?: undefined } | { id: typeof NEW; from?: Role };

/**
 * RolesPage is Settings → Roles: every role, and for the one open, what it allows, which
 * restricted playbooks it runs and who holds it. Owner and admin hold everything and are shown,
 * not edited. Member is what everybody signed in gets, and an owner may narrow or widen it. A
 * custom role adds to Member. An owner changes a role and who holds it; an admin, which
 * playbooks it runs. Everybody who may see Members may read it.
 */
export function RolesPage() {
  const viewer = useViewer();
  const owner = canManageUsers(viewer);
  const rolesQuery = useQuery({ queryKey: rolesKey, queryFn: () => users.listRoles({}) });
  const usersQuery = useQuery({ queryKey: ["users"], queryFn: () => users.listUsers({}) });
  const accountsQuery = useQuery({ queryKey: serviceAccountsKey, queryFn: () => users.listServiceAccounts({}) });
  const accessQuery = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const [open, setOpen] = useState<Open>({ id: RoleMember });
  // The open role's form has edits not saved yet: switching asks first rather than drop them.
  const [unsaved, setUnsaved] = useState(false);
  const [pending, setPending] = useState<Open>();
  const listRef = useRef<HTMLElement>(null);
  const editorRef = useRef<HTMLElement>(null);
  const picked = useRef(false);
  // On a narrow screen the editor sits under the list, so a tapped role would open out of
  // sight: bring it into view. Not on first load, and not where the two sit side by side.
  useEffect(() => {
    if (!picked.current) return;
    picked.current = false;
    const list = listRef.current?.getBoundingClientRect();
    const editor = editorRef.current;
    if (list && editor && editor.getBoundingClientRect().top >= list.bottom - 1) {
      editor.scrollIntoView?.({ block: "start", behavior: "smooth" });
    }
  }, [open]);
  const show = (next: Open) => {
    picked.current = true;
    setOpen(next);
  };
  const go = (next: Open) => {
    if (unsaved && (next.id !== open.id || next.id === NEW)) setPending(next);
    else show(next);
  };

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
  const role = open.id === NEW ? undefined : (roles.find((r) => r.id === open.id) ?? member);
  const selected = open.id === NEW ? NEW : role?.id;

  return (
    <div className="flex flex-wrap items-start gap-6 p-4 sm:p-6">
      <aside ref={listRef} className="flex min-w-0 flex-[1_1_240px] flex-col gap-2" aria-label="Roles">
        <RoleList title="Built in" roles={builtin} selected={selected} onSelect={(id) => go({ id })} />
        <RoleList
          title="Custom"
          roles={custom}
          selected={selected}
          onSelect={(id) => go({ id })}
          empty="No custom roles yet. Add one to give a group of people more than Member."
        />
        {owner ? (
          <Button variant="outline" className="mt-2" onClick={() => go({ id: NEW })}>
            <Plus /> Add a role
          </Button>
        ) : null}
      </aside>
      <section ref={editorRef} className="min-w-0 flex-[999_1_600px] scroll-mt-4 rounded-md border border-border bg-panel">
        <RoleEditor
          // Keyed so switching roles starts the form from what is stored.
          key={open.id === NEW ? `${NEW}:${open.from?.id ?? ""}` : (role?.id ?? "")}
          role={role}
          template={open.id === NEW ? open.from : undefined}
          member={member}
          offered={offered}
          people={usersQuery.data?.users ?? []}
          accounts={accountsQuery.data?.accounts ?? []}
          access={accessQuery.data?.access ?? []}
          accessError={accessQuery.error ?? undefined}
          roleNames={new Map(roles.map((r) => [r.id, r.name]))}
          takenNames={roles.map((r) => r.name.toLowerCase())}
          onCreated={(id) => setOpen({ id })}
          onDeleted={() => setOpen({ id: RoleMember })}
          onDuplicate={(from) => go({ id: NEW, from })}
          onUnsaved={setUnsaved}
        />
      </section>
      <Dialog open={pending !== undefined} onOpenChange={(o) => !o && setPending(undefined)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Discard your changes?</DialogTitle>
            <DialogDescription>
              {role ? `What you changed in ${role.name}` : "The role you were adding"} isn&rsquo;t saved. Leaving it
              drops those changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPending(undefined)}>
              Keep editing
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (pending) show(pending);
                setPending(undefined);
                setUnsaved(false);
              }}
            >
              Discard changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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
                  <HeadCount role={r} />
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

/** HeadCount is how many people hold a role, and beside it how many service accounts, if any. */
function HeadCount({ role }: { role: Role }) {
  const people = role.memberCount;
  const services = role.serviceAccountCount;
  const label = [
    `${people} ${people === 1 ? "person" : "people"}`,
    services ? `${services} service ${services === 1 ? "account" : "accounts"}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <span className="inline-flex shrink-0 items-center gap-2.5 text-xs text-muted tabular-nums" aria-label={label}>
      <span className="inline-flex items-center gap-1">
        <Users aria-hidden className="size-3.5 translate-y-[2px]" />
        {people}
      </span>
      {services ? (
        <span className="inline-flex items-center gap-1">
          <Bot aria-hidden className="size-3.5 translate-y-[2px]" />
          {services}
        </span>
      ) : null}
    </span>
  );
}

/** roleSummary is the line under a role's name: what it is, without its head count. */
function roleSummary(r: Role): string {
  if (r.id === RoleOwner) return "Everything, including people and roles";
  if (r.id === RoleAdmin) return "Everything except people and roles";
  if (r.id === RoleMember) return "Everybody signed in";
  return r.description;
}

/**
 * Edits are what the open role's form changes and has not saved. Each part is kept as a change
 * over what is stored, so a list that refreshes underneath (somebody else's save) shows through
 * wherever this form changed nothing.
 */
type Edits = {
  name?: string;
  description?: string;
  permissions?: Record<string, string>;
  /** grants is a level per restricted playbook. */
  grants: Record<string, string>;
  added: string[];
  removed: string[];
};

const NO_EDITS: Edits = { grants: {}, added: [], removed: [] };

function RoleEditor({
  role,
  template,
  member,
  offered,
  people,
  accounts,
  access,
  accessError,
  roleNames,
  takenNames,
  onCreated,
  onDeleted,
  onDuplicate,
  onUnsaved,
}: {
  role?: Role;
  template?: Role;
  member?: Role;
  offered: Map<string, string[]>;
  people: Person[];
  accounts: ServiceAccount[];
  access: PlaybookAccess[];
  accessError?: Error;
  roleNames: Map<string, string>;
  takenNames: string[];
  onCreated: (id: string) => void;
  onDeleted: () => void;
  onDuplicate: (from: Role) => void;
  onUnsaved: (unsaved: boolean) => void;
}) {
  const viewer = useViewer();
  const owner = canManageUsers(viewer);
  const admin = canManageInfra(viewer);
  const qc = useQueryClient();
  const toast = useToast();
  const creating = !role;
  const fixed = role?.id === RoleOwner || role?.id === RoleAdmin;
  const isMember = role?.id === RoleMember;
  const custom = creating || !role.builtin;
  // An owner changes a role and who holds it; an admin, which playbooks it runs.
  const editFields = owner && !fixed;
  const editGrants = admin && custom;
  const editHolders = owner && custom;

  const [edits, setEdits] = useState<Edits>(() =>
    template
      ? {
          ...NO_EDITS,
          name: `${template.name} copy`,
          description: template.description,
          permissions: { ...template.permissions },
          grants: Object.fromEntries(
            access.filter((a) => a.restricted && a.grants[template.id]).map((a) => [a.playbook, a.grants[template.id]]),
          ),
        }
      : NO_EDITS,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [failure, setFailure] = useState<string>();

  const savedFields = {
    name: role?.name ?? "",
    description: role?.description ?? "",
    permissions: role?.permissions ?? {},
  };
  const name = edits.name ?? savedFields.name;
  const description = edits.description ?? savedFields.description;
  const permissions = edits.permissions ?? savedFields.permissions;
  const restricted = access.filter((a) => a.restricted);
  const savedGrant = (a: PlaybookAccess) => (role ? (a.grants[role.id] ?? "none") : "none");
  const grantOf = (a: PlaybookAccess) => edits.grants[a.playbook] ?? savedGrant(a);
  const changedGrants = restricted.filter((a) => grantOf(a) !== savedGrant(a));

  const everyone: Holder[] = [
    ...people.map((p) => ({ login: p.login, name: p.displayName || p.login, kind: "person" as const, detail: p.login })),
    ...accounts.map((a) => ({
      login: a.login,
      name: a.name,
      kind: "service" as const,
      detail: a.description || "Service account",
    })),
  ];
  const rolesOf = (login: string) =>
    people.find((p) => p.login === login)?.customRoleIds ?? accounts.find((a) => a.login === login)?.customRoleIds ?? [];
  const savedHolders = role ? everyone.filter((h) => rolesOf(h.login).includes(role.id)) : [];
  const holders = [
    ...savedHolders.filter((h) => !edits.removed.includes(h.login)),
    ...everyone.filter((h) => edits.added.includes(h.login)),
  ];
  const candidates = everyone.filter((h) => !holders.some((x) => x.login === h.login));

  const fieldsDirty =
    name.trim() !== savedFields.name ||
    description.trim() !== savedFields.description ||
    JSON.stringify(normalized(permissions)) !== JSON.stringify(normalized(savedFields.permissions));
  const dirty = creating || fieldsDirty || changedGrants.length > 0 || edits.added.length > 0 || edits.removed.length > 0;
  // A new role counts as unsaved once anything was typed or picked; an untouched one doesn't.
  const unsaved = creating
    ? Boolean(
        edits.name?.trim() ||
          edits.description?.trim() ||
          edits.permissions ||
          Object.keys(edits.grants).length ||
          edits.added.length,
      )
    : dirty;
  useLeaveWarning(unsaved);
  useEffect(() => {
    onUnsaved(unsaved);
  }, [unsaved, onUnsaved]);
  useEffect(() => () => onUnsaved(false), [onUnsaved]);
  const nameTaken = name.trim() !== "" && name.trim().toLowerCase() !== savedFields.name.toLowerCase() && takenNames.includes(name.trim().toLowerCase());
  const nameProblem = !isMember && !fixed && name.trim() === "" ? "Give it a name." : nameTaken ? "Another role has this name." : undefined;

  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: rolesKey }),
      qc.invalidateQueries({ queryKey: ["users"] }),
      qc.invalidateQueries({ queryKey: serviceAccountsKey }),
      qc.invalidateQueries({ queryKey: playbookAccessKey }),
    ]);

  // A save is the role, then each playbook, then each holder, in that order. What lands is
  // taken out of the edits as it lands, so a step that fails leaves only what didn't save.
  const save = useMutation({
    mutationFn: async () => {
      let id = role?.id ?? "";
      const body = { name: name.trim(), description: description.trim(), permissions };
      if (creating) {
        const created = (await users.createRole(body)).role;
        if (!created) throw new Error("The server did not return the new role.");
        id = created.id;
      } else if (fieldsDirty) {
        await users.updateRole({ id, ...body });
      }
      setEdits((e) => ({ ...e, name: undefined, description: undefined, permissions: undefined }));
      for (const a of changedGrants) {
        const grants = { ...a.grants };
        const level = grantOf(a);
        if (level === "none") delete grants[id];
        else grants[id] = level;
        try {
          await users.setPlaybookAccess({ access: { playbook: a.playbook, restricted: true, grants } });
        } catch (err) {
          throw new Error(`/${a.playbook}: ${errorMessage(err)}`, { cause: err });
        }
        setEdits((e) => {
          const next = { ...e.grants };
          delete next[a.playbook];
          return { ...e, grants: next };
        });
      }
      for (const login of [...edits.added, ...edits.removed]) {
        const now = rolesOf(login);
        const roleIds = edits.added.includes(login) ? [...new Set([...now, id])] : now.filter((r) => r !== id);
        try {
          await users.setUserCustomRoles({ login, roleIds });
        } catch (err) {
          throw new Error(`${everyone.find((h) => h.login === login)?.name ?? login}: ${errorMessage(err)}`, { cause: err });
        }
        setEdits((e) => ({ ...e, added: e.added.filter((x) => x !== login), removed: e.removed.filter((x) => x !== login) }));
      }
      return { id, name: body.name };
    },
    onMutate: () => setFailure(undefined),
    onSuccess: async ({ id, name: saved }) => {
      await refresh();
      toast(creating ? `${saved} added.` : `${saved || role?.name} saved.`, "ok");
      setEdits(NO_EDITS);
      if (creating) onCreated(id);
    },
    onError: async (err) => {
      setFailure(errorMessage(err));
      await refresh();
    },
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
  const shownName = name.trim() || (creating ? "this role" : title);
  const groups = groupsFor(offered);
  // A custom role adds to Member, so where Member already gives as much the setting does
  // nothing; say so rather than let an owner think they took something away.
  const floor = custom ? member?.permissions : undefined;
  const editable = editFields || editGrants || editHolders;
  const affected = savedHolders.length;

  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-8 p-4 sm:p-6">
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-lg font-bold break-words text-fg">{title}</h2>
              <p className="text-sm text-soft">
                {fixed
                  ? roleSummary(role)
                  : isMember
                    ? "What everybody signed in gets. Custom roles add to it."
                    : creating
                      ? template
                        ? `A copy of ${template.name}: its access and playbooks, but nobody in it yet.`
                        : "What a group of people may see and change, on top of Member."
                      : `Adds to Member for the ${affected === 1 ? "one holder" : `${affected} holders`} below.`}
              </p>
            </div>
            {!creating && custom && (owner || admin) ? (
              <div className="flex shrink-0 flex-wrap gap-2">
                {admin ? (
                  <Button asChild variant="outline" size="sm">
                    <Link to={auditLogPath({ subject: role.id })}>
                      <History /> History
                    </Link>
                  </Button>
                ) : null}
                {owner ? (
                  <Button variant="outline" size="sm" onClick={() => onDuplicate(role)}>
                    <Copy /> Duplicate
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
          {custom ? (
            <div className="flex flex-wrap gap-4">
              <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1.5">
                <Label htmlFor="role-name">Role name</Label>
                <Input
                  id="role-name"
                  value={name}
                  maxLength={40}
                  disabled={!editFields}
                  placeholder="Ops"
                  aria-invalid={nameTaken || undefined}
                  aria-describedby={nameTaken ? "role-name-problem" : undefined}
                  onChange={(e) => setEdits({ ...edits, name: e.target.value })}
                />
                {nameTaken ? (
                  <p id="role-name-problem" className="text-sm text-err">
                    Another role has this name.
                  </p>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-[2_1_320px] flex-col gap-1.5">
                <Label htmlFor="role-description">Description</Label>
                <Input
                  id="role-description"
                  value={description}
                  maxLength={200}
                  disabled={!editFields}
                  placeholder="What this group works on"
                  onChange={(e) => setEdits({ ...edits, description: e.target.value })}
                />
              </div>
            </div>
          ) : null}
          {fixed ? (
            <Alert variant="info" title={`${title} holds everything`}>
              {role.id === RoleOwner
                ? "Owners can do everything, including changing people and roles. Give someone this role on Members."
                : "Admins can do everything except change people and roles, and can run every playbook."}
            </Alert>
          ) : null}
        </div>

        <Section
          title={`What ${shownName} can see and change`}
          hint="View shows a page and what is on it. Edit also lets them change it. None hides it."
        >
          {groups.map((g) => (
            <AreaTable
              key={g.label}
              group={g}
              offered={offered}
              value={fixed ? fullOf(offered) : permissions}
              floor={floor}
              disabled={!editFields}
              onChange={(area, level) => setEdits({ ...edits, permissions: { ...permissions, [area]: level } })}
            />
          ))}
        </Section>

        {custom ? (
          <RolePlaybooks
            shownName={shownName}
            roleId={role?.id}
            restricted={restricted}
            levelOf={grantOf}
            editable={editGrants}
            error={accessError}
            roleNames={roleNames}
            onChange={(playbook, level) => setEdits({ ...edits, grants: { ...edits.grants, [playbook]: level } })}
          />
        ) : null}

        {custom ? (
          <Section
            title={`Who holds ${shownName}`}
            hint="Roles add up: someone in two roles gets both. A service account gets nothing but its roles."
            action={
              editHolders ? (
                <HolderPicker
                  label={`Add people to ${shownName}`}
                  candidates={candidates}
                  onPick={(h) =>
                    setEdits({
                      ...edits,
                      added: savedHolders.some((x) => x.login === h.login) ? edits.added : [...edits.added, h.login],
                      removed: edits.removed.filter((x) => x !== h.login),
                    })
                  }
                />
              ) : null
            }
          >
            {holders.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-4 py-5 text-sm text-muted">
                Nobody holds it yet.{editHolders ? " Add people here, or on Members." : ""}
              </p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {holders.map((h) => {
                  const pending = edits.added.includes(h.login);
                  const others = rolesOf(h.login).filter((id) => id !== role?.id).length;
                  return (
                    <li
                      key={h.login}
                      className={cn(
                        "inline-flex min-h-9 items-center gap-2 rounded-sm border py-1 pr-1 pl-2.5 text-sm",
                        pending ? "border-accent border-dashed bg-run-bg/40" : "border-border",
                      )}
                    >
                      {h.kind === "service" ? (
                        <Bot aria-label="Service account" className="size-4 shrink-0 text-muted" />
                      ) : (
                        <User aria-hidden className="size-4 shrink-0 text-muted" />
                      )}
                      {h.kind === "service" ? (
                        <Link to={serviceAccountPath(h.name)} className="truncate text-fg">
                          {h.name}
                        </Link>
                      ) : (
                        <span className="truncate">{h.name}</span>
                      )}
                      {others > 0 ? <span className="text-xs text-muted">+{others} more</span> : null}
                      {pending ? <span className="text-xs font-semibold text-run">New</span> : null}
                      {editHolders ? (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Remove ${h.name} from ${shownName}`}
                          onClick={() =>
                            setEdits({
                              ...edits,
                              added: edits.added.filter((x) => x !== h.login),
                              removed: pending ? edits.removed : [...edits.removed, h.login],
                            })
                          }
                        >
                          <X />
                        </Button>
                      ) : (
                        <span className="w-1" />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {edits.removed.length > 0 ? (
              <p className="text-sm text-muted">
                Taken out when you save: {edits.removed.map((l) => everyone.find((h) => h.login === l)?.name ?? l).join(", ")}.
              </p>
            ) : null}
          </Section>
        ) : null}

        {!creating && custom && owner ? (
          <section
            aria-labelledby="role-delete"
            className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-err px-4 py-4"
          >
            <div className="min-w-0 flex-1 basis-72">
              <h3 id="role-delete" className="text-base font-bold">
                Delete {role.name}
              </h3>
              <p className="text-sm text-muted">
                Everybody who holds it loses what it gave them, and keeps their other roles.
              </p>
            </div>
            <Button variant="outline" className="text-err" onClick={() => setConfirmDelete(true)}>
              Delete…
            </Button>
          </section>
        ) : null}
      </div>

      {editable ? (
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-b-md border-t border-border bg-panel/95 px-4 py-3 backdrop-blur sm:px-6">
          <p className="min-w-0 flex-1 basis-60 text-sm text-muted">
            {failure ? (
              <span className="text-err">Not everything was saved. {failure} What&rsquo;s left is still unsaved.</span>
            ) : nameProblem && dirty ? (
              <span className="text-err">{nameProblem}</span>
            ) : creating ? (
              "Nothing is added until you add the role."
            ) : dirty ? (
              "Unsaved changes."
            ) : (
              "Everything is saved."
            )}
          </p>
          <span className="flex gap-2">
            {creating ? null : (
              <Button variant="outline" onClick={() => setEdits(NO_EDITS)} disabled={!dirty || save.isPending}>
                Discard
              </Button>
            )}
            <Button onClick={() => save.mutate()} disabled={!dirty || Boolean(nameProblem) || save.isPending}>
              {save.isPending ? "Saving…" : creating ? "Add role" : "Save changes"}
            </Button>
          </span>
        </div>
      ) : null}

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {title}?</DialogTitle>
            <DialogDescription>
              {affected > 0
                ? `${affected === 1 ? "Its one holder loses" : `Its ${affected} holders lose`} what it gave them, and keep their other roles.`
                : "Nobody holds it."}{" "}
              {restricted.some((a) => role && a.grants[role.id])
                ? "The restricted playbooks it opened stay restricted to the roles left on them."
                : ""}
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

/** normalized drops "none", so a role that never set an area and one set to none compare equal. */
function normalized(p: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(p).filter(([, l]) => l !== "none").sort(([a], [b]) => a.localeCompare(b)));
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="text-lg font-bold text-fg">{title}</h3>
          {hint ? <p className="text-sm text-muted">{hint}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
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
    <LevelTable caption={group.label} head={group.label}>
      {group.areas.map((a) => {
        const levels = offered.get(a.area) ?? [];
        const current = value[a.area] ?? "none";
        const through = floor?.[a.area] ?? "none";
        const covered = levelRank(through) > 0 && levelRank(through) >= levelRank(current);
        return (
          <LevelRow
            key={a.area}
            toggle={
              <LevelToggle
                value={current}
                disabled={disabled}
                label={`${a.label} access`}
                onChange={(v) => onChange(a.area, v)}
                options={["none", "view", "edit"].map((l) => ({
                  value: l,
                  label: levelLabel(l),
                  disabled: l !== "none" && !levels.includes(l),
                }))}
              />
            }
          >
            <span className="block text-sm font-semibold text-fg">{a.label}</span>
            {a.hint ? <span className="block text-xs text-muted">{a.hint}</span> : null}
            {covered ? (
              <span className="mt-1 block text-xs text-soft">Everybody has {levelLabel(through).toLowerCase()} through Member.</span>
            ) : null}
          </LevelRow>
        );
      })}
    </LevelTable>
  );
}

/**
 * RolePlaybooks is which restricted playbooks a custom role may run. Open playbooks are
 * everybody's and are named in a line, not given a row: a grant on one would do nothing until
 * it is restricted, which is decided on the playbook. Admins and owners change it.
 */
function RolePlaybooks({
  shownName,
  roleId,
  restricted,
  levelOf,
  editable,
  error,
  roleNames,
  onChange,
}: {
  shownName: string;
  roleId?: string;
  restricted: PlaybookAccess[];
  levelOf: (a: PlaybookAccess) => string;
  editable: boolean;
  error?: Error;
  roleNames: Map<string, string>;
  onChange: (playbook: string, level: string) => void;
}) {
  const viewer = useViewer();
  const playbooksQuery = useQuery({
    queryKey: ["agent", "playbooks"],
    queryFn: () => agent.listPlaybooks({}),
    enabled: viewer?.agentEnabled === true,
  });
  const restrictedNames = new Set(restricted.map((a) => a.playbook));
  const open = (playbooksQuery.data?.playbooks ?? []).map((p) => p.name).filter((n) => !restrictedNames.has(n));

  return (
    <Section
      title={`Playbooks ${shownName} can run`}
      hint={`Use runs the playbook and shows its chats, tasks and artifacts; Use and edit also changes it. Admins and owners can always run every playbook.${editable ? "" : " Admins and owners change these."}`}
    >
      {error ? (
        <Alert variant="destructive" title="Could not read playbook access">
          {errorMessage(error)}
        </Alert>
      ) : restricted.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-4 py-5 text-sm text-muted">
          No playbook is restricted, so everybody can run every one. Keep one to some roles under{" "}
          <strong className="text-fg">Who can run it</strong> on its page in Playbooks.
        </p>
      ) : (
        <LevelTable caption={`Playbooks ${shownName} can run`} head="Playbook">
          {restricted.map((a) => {
            const others = Object.entries(a.grants)
              .filter(([id, l]) => id !== roleId && (l === "use" || l === "edit"))
              .map(([id]) => roleNames.get(id) ?? id);
            return (
              <LevelRow
                key={a.playbook}
                toggle={
                  <LevelToggle
                    value={levelOf(a)}
                    disabled={!editable}
                    label={`${shownName} access to ${a.playbook}`}
                    onChange={(v) => onChange(a.playbook, v)}
                    options={PLAYBOOK_LEVELS}
                  />
                }
              >
                <Link
                  to={`/agent/playbooks/${encodeURIComponent(a.playbook)}`}
                  className="block font-mono text-[13px] font-semibold text-fg"
                >
                  /{a.playbook}
                </Link>
                <span className="block text-xs text-muted">
                  {others.length > 0 ? `Also open to ${others.join(", ")}` : "No other role"}
                </span>
              </LevelRow>
            );
          })}
        </LevelTable>
      )}
      {open.length > 0 ? (
        <p className="text-sm text-soft">
          Open to everybody, so not listed: <span className="font-mono text-[13px]">{open.join(", ")}</span>.
        </p>
      ) : null}
    </Section>
  );
}
