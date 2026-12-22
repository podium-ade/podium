import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useToast } from "../Toast";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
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
            // The roles' part of the rule alone: saving the outsiders' part must not reset unsaved edits here.
            key={JSON.stringify([saved?.restricted ?? false, sorted(saved?.grants ?? {})])}
            playbook={playbook}
            restricted={saved?.restricted ?? false}
            grants={saved?.grants ?? {}}
            roles={custom.map((r) => ({ id: r.id, name: r.name, count: r.memberCount }))}
            manage={manage}
            rolesReadable={rolesQuery.isSuccess}
          />
        )}
        {accessQuery.isSuccess ? (
          <OutsidersForm
            key={`${saved?.outsiders ?? ""}|${saved?.runAs ?? ""}`}
            playbook={playbook}
            outsiders={saved?.outsiders ?? ""}
            runAs={saved?.runAs ?? ""}
            manage={manage}
          />
        ) : null}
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

const OUTSIDER_CHOICES = [
  {
    value: "",
    title: "As your identity settings say",
    hint: "While it's open, it runs for them as the organization. While it's restricted, it doesn't run for them.",
  },
  { value: "refuse", title: "Never", hint: "Even where your identity settings answer people outside Podium." },
  {
    value: "podium",
    title: "Yes, as the organization",
    hint: "Its GitHub App, Linear app and model key, even while it's restricted.",
  },
  {
    value: "service",
    title: "Yes, as a service account",
    hint: "That account's connected accounts and secrets, even while it's restricted.",
  },
] as const;

/**
 * OutsidersForm is what the playbook does for somebody outside Podium: a Slack or Linear
 * speaker who isn't a member, whom Settings → Identity answers. It never runs as a person: as
 * the organization, or as a service account an admin chose.
 */
function OutsidersForm({
  playbook,
  outsiders: savedOutsiders,
  runAs: savedRunAs,
  manage,
}: {
  playbook: string;
  outsiders: string;
  runAs: string;
  manage: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const viewer = useViewer();
  const [outsiders, setOutsiders] = useState(savedOutsiders);
  const [runAs, setRunAs] = useState(savedRunAs);
  const accounts = useQuery({
    queryKey: ["service-accounts"],
    queryFn: () => users.listServiceAccounts({}),
    enabled: can(viewer, "members", "view"),
  });
  const list = accounts.data?.accounts ?? [];
  const effectiveRunAs = outsiders === "service" ? runAs : "";
  const dirty = outsiders !== savedOutsiders || effectiveRunAs !== savedRunAs;
  const ready = outsiders !== "service" || runAs !== "";
  const nameOf = (login: string) => list.find((a) => a.login === login)?.name ?? login.replace(/^service:/, "");

  const save = useMutation({
    mutationFn: () => users.setPlaybookOutsiders({ playbook, outsiders, runAs: effectiveRunAs }),
    onSuccess: async () => {
      toast(`Saved what /${playbook} does for people outside Podium.`, "ok");
      await qc.invalidateQueries({ queryKey: playbookAccessKey });
    },
    onError: (err) => toast(errorMessage(err)),
  });

  return (
    <div className="space-y-3 border-t border-hairline pt-4">
      <div>
        <h3 className="text-sm font-bold text-fg">People outside Podium</h3>
        <p className="text-xs text-muted">
          Someone on Slack or Linear who isn't a member, where{" "}
          <Link to="/org/settings/identity" className="underline underline-offset-2">
            Identity
          </Link>{" "}
          answers them. It never runs as a person.
        </p>
      </div>
      <fieldset className="grid gap-2" disabled={!manage}>
        <legend className="sr-only">What /{playbook} does for people outside Podium</legend>
        {OUTSIDER_CHOICES.map((o) => (
          <label
            key={o.value}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-md border bg-panel px-4 py-3 text-sm",
              outsiders === o.value ? "border-accent" : "border-border",
              !manage && "cursor-default",
            )}
          >
            <input
              type="radio"
              name={`outsiders-${playbook}`}
              className="mt-0.5 size-4 accent-accent"
              checked={outsiders === o.value}
              onChange={() => setOutsiders(o.value)}
            />
            <span>
              <strong className="block text-fg">{o.title}</strong>
              <span className="block text-xs text-muted">{o.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {outsiders === "service" && savedOutsiders === "service" && savedRunAs === "" ? (
        <Alert variant="warn" title="The service account it ran as was deleted">
          It doesn't run for people outside Podium until {manage ? "you pick" : "an admin picks"} another account or
          another choice.
        </Alert>
      ) : null}
      {outsiders === "service" ? (
        manage && accounts.isSuccess ? (
          list.length === 0 ? (
            <Alert variant="warn" title="There are no service accounts yet">
              Add one on{" "}
              <Link to="/org/settings/service-accounts" className="underline underline-offset-2">
                Service accounts
              </Link>
              , then pick it here.
            </Alert>
          ) : (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`run-as-${playbook}`} className="text-sm font-semibold text-fg">
                Runs as
              </label>
              <Select value={runAs} onValueChange={setRunAs}>
                <SelectTrigger id={`run-as-${playbook}`} className="max-w-sm" aria-label="Service account it runs as">
                  <SelectValue placeholder="Pick a service account" />
                </SelectTrigger>
                <SelectContent>
                  {list.map((a) => (
                    <SelectItem key={a.login} value={a.login}>
                      {a.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )
        ) : savedRunAs ? (
          <p className="text-sm text-soft">Runs as {nameOf(savedRunAs)}.</p>
        ) : null
      ) : null}
      {manage ? (
        <div className="flex justify-end">
          <Button variant="outline" onClick={() => save.mutate()} disabled={!dirty || !ready || save.isPending}>
            Save for people outside Podium
          </Button>
        </div>
      ) : null}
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
