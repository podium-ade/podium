import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useToast } from "../Toast";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { errorMessage, users } from "../../lib/client";
import { useViewer } from "../../lib/identity";
import { playbookAccessKey } from "../../lib/permissions";
import { can, canManageInfra } from "../../lib/rbac";
import { cn } from "../../lib/utils";


/**
 * PlaybookAccessCard is a playbook's "who can run it": everybody signed in, or only some
 * roles, each to use it or to use and change it. Owners and admins always can, and only they
 * change this. A restricted playbook's chats, tasks and artifacts are its roles' alone.
 */
export function PlaybookAccessCard({ playbook }: { playbook: string }) {
  const viewer = useViewer();
  const manage = canManageInfra(viewer);
  const accessQuery = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}) });
  const rolesQuery = useQuery({
    queryKey: ["roles"],
    queryFn: () => users.listRoles({}),
    enabled: can(viewer, "members", "view"),
  });

  const saved = accessQuery.data?.access.find((a) => a.playbook === playbook);
  const custom = (rolesQuery.data?.roles ?? []).filter((r) => !r.builtin);

  return (
    <Card aria-labelledby="playbook-access-title">
      <CardHeader>
        <div>
          <CardTitle id="playbook-access-title">Who can run it</CardTitle>
          <CardDescription>
            Who may run this playbook from chat, a routine or the assistant, and see its chats, tasks and artifacts.
            Admins and owners always can.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {accessQuery.isError ? (
          <Alert variant="destructive" title="Could not read who can run it">
            {errorMessage(accessQuery.error)}
          </Alert>
        ) : accessQuery.isPending ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : (
          <AccessForm
            key={JSON.stringify(saved ?? null)}
            playbook={playbook}
            restricted={saved?.restricted ?? false}
            grants={saved?.grants ?? {}}
            roles={custom.map((r) => ({ id: r.id, name: r.name, count: r.memberCount }))}
            manage={manage}
            rolesReadable={rolesQuery.isSuccess}
          />
        )}
      </CardContent>
    </Card>
  );
}

type RoleRow = { id: string; name: string; count: number };

function AccessForm({
  playbook,
  restricted: savedRestricted,
  grants: savedGrants,
  roles,
  manage,
  rolesReadable,
}: {
  playbook: string;
  restricted: boolean;
  grants: Record<string, string>;
  roles: RoleRow[];
  manage: boolean;
  rolesReadable: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [restricted, setRestricted] = useState(savedRestricted);
  const [grants, setGrants] = useState<Record<string, string>>(savedGrants);
  const dirty =
    restricted !== savedRestricted || JSON.stringify(sorted(grants)) !== JSON.stringify(sorted(savedGrants));
  const granted = Object.entries(grants).filter(([, l]) => l === "use" || l === "edit");

  const save = useMutation({
    mutationFn: () => users.setPlaybookAccess({ access: { playbook, restricted, grants: sorted(grants) } }),
    onSuccess: async () => {
      toast(restricted ? `/${playbook} is kept to ${granted.length} ${granted.length === 1 ? "role" : "roles"}.` : `/${playbook} is open to everybody.`, "ok");
      await qc.invalidateQueries({ queryKey: playbookAccessKey });
      await qc.invalidateQueries({ queryKey: ["agent", "profile"] });
    },
    onError: (err) => toast(errorMessage(err)),
  });

  const options = [
    { value: false, title: "Everyone signed in", hint: "Any member can run it. New playbooks start here." },
    { value: true, title: "Only these roles", hint: "Everyone else doesn't see it, its chats or its tasks." },
  ];

  return (
    <div className="space-y-4">
      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={!manage}>
        <legend className="sr-only">Who can run /{playbook}</legend>
        {options.map((o) => (
          <label
            key={String(o.value)}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-md border bg-panel px-4 py-3.5 text-sm",
              restricted === o.value ? "border-accent" : "border-border",
              !manage && "cursor-default",
            )}
          >
            <input
              type="radio"
              name={`who-${playbook}`}
              className="mt-0.5 size-4 accent-accent"
              checked={restricted === o.value}
              onChange={() => setRestricted(o.value)}
            />
            <span>
              <strong className="block text-fg">{o.title}</strong>
              <span className="block text-xs text-muted">{o.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {restricted ? (
        !rolesReadable ? (
          <p className="text-sm text-muted">
            Kept to {granted.length} {granted.length === 1 ? "role" : "roles"}.
          </p>
        ) : roles.length === 0 ? (
          <Alert variant="warn" title="There are no custom roles yet">
            Only admins and owners will be able to run it. Add a role on{" "}
            <Link to="/org/settings/roles" className="underline underline-offset-2">
              Roles
            </Link>{" "}
            to open it to a group.
          </Alert>
        ) : (
          <Table containerClassName="rounded-md border border-border" className="min-w-[520px]">
            <caption className="sr-only">Roles that can run /{playbook}</caption>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-[45%] px-4 py-2.5 text-xs font-bold tracking-[0.08em] text-muted uppercase">Role</TableHead>
                <TableHead className="px-4 py-2.5 text-xs font-bold tracking-[0.08em] text-muted uppercase">Access</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {roles.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="px-4 py-3">
                    <span className="block text-sm font-semibold text-fg">{r.name}</span>
                    <span className="block text-xs text-muted">
                      {r.count} {r.count === 1 ? "person" : "people"}
                    </span>
                  </TableCell>
                  <TableCell className="px-4 py-3">
                    <ToggleGroup
                      type="single"
                      value={grants[r.id] ?? "none"}
                      disabled={!manage}
                      aria-label={`${r.name} access to /${playbook}`}
                      onValueChange={(v) => v && setGrants({ ...grants, [r.id]: v })}
                      className="rounded-md"
                    >
                      {[
                        ["none", "None"],
                        ["use", "Use"],
                        ["edit", "Use and edit"],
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
              ))}
            </TableBody>
          </Table>
        )
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-sm text-soft">
          {restricted ? (
            <Badge variant="warn">
              Restricted to {granted.length} {granted.length === 1 ? "role" : "roles"}
            </Badge>
          ) : (
            <Badge variant="idle">Open to everybody</Badge>
          )}
          {!manage ? <span className="ml-2 text-muted">Admins and owners change this.</span> : null}
        </span>
        {manage ? (
          <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending}>
            Save access
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** sorted drops "none" and orders the keys, so two equal sets compare equal. */
function sorted(grants: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(grants).sort()) {
    if (grants[k] === "use" || grants[k] === "edit") out[k] = grants[k];
  }
  return out;
}
