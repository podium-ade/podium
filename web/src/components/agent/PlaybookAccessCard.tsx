import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { History, Info } from "lucide-react";
import { Link } from "react-router";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Tooltip } from "../ui/tooltip";
import { LevelRow, LevelTable } from "../access/LevelTable";
import { NotEnforced } from "../access/NotEnforced";
import { LevelToggle } from "../access/LevelToggle";
import { auditLogPath } from "../../lib/audit";
import { agent, errorMessage, users } from "../../lib/client";
import { useViewer } from "../../lib/identity";
import { serviceAccountPath } from "../../lib/mcp";
import { PLAYBOOK_LEVELS, identityPolicyKey, refusesOutsiders } from "../../lib/permissions";
import type { PlaybookAccessState } from "../../lib/playbookAccess";
import { can, canManageInfra } from "../../lib/rbac";
import { useAccountNeeds } from "../../lib/serviceAccounts";
import { cn } from "../../lib/utils";

/** OwnAccounts is the playbook's personal_accounts, which lives in its definition. */
export type OwnAccounts = {
  value: boolean;
  onChange: (on: boolean) => void;
  /** Why it can't be changed here, or "" when it can. */
  lockedReason: string;
};

/**
 * PlaybookAccessCard is a playbook's "who can run it" and "as whom": everybody signed in or
 * only some roles, whether it uses only the asker's own accounts, and what it does for people
 * outside Podium. It holds no save of its own: the playbook editor's Save playbook saves it
 * with the rest (usePlaybookAccess). Admins and owners change who may run it; whoever may
 * edit the playbook changes whose accounts it uses.
 */
export function PlaybookAccessCard({
  playbook,
  access,
  own,
}: {
  /** The playbook's name; empty while it is being created. */
  playbook: string;
  access: PlaybookAccessState;
  own: OwnAccounts;
}) {
  const viewer = useViewer();
  const manage = canManageInfra(viewer);
  const rolesQuery = useQuery({
    queryKey: ["roles"],
    queryFn: () => users.listRoles({}),
    enabled: can(viewer, "members", "view"),
  });
  const roles = (rolesQuery.data?.roles ?? []).filter((r) => !r.builtin);
  const id = playbook || "new";

  return (
    <Card aria-labelledby={`playbook-access-${id}`}>
      <CardHeader>
        <div>
          <CardTitle id={`playbook-access-${id}`}>Who can run it</CardTitle>
          <CardDescription>
            Who may run this playbook from chat, a routine or the assistant, see its chats, tasks and artifacts, and
            whose accounts it uses. Admins and owners always can. Saved with the playbook.
          </CardDescription>
        </div>
        {manage && playbook ? (
          <Link
            to={auditLogPath({ subject: playbook, category: "playbooks" })}
            className="inline-flex shrink-0 items-center gap-1.5 text-sm font-semibold text-accent hover:text-accent-hover"
          >
            <History className="size-4" aria-hidden /> History
          </Link>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-6">
        <NotEnforced />
        {access.query.isError ? (
          <Alert variant="destructive" title="Could not read who can run it">
            {errorMessage(access.query.error)}
          </Alert>
        ) : access.query.isPending ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : (
          <>
            <WhoForm id={id} access={access} manage={manage} rolesReadable={rolesQuery.isSuccess} roles={roles} />
            <OwnAccountsRow id={id} own={own} />
            <OutsidersForm id={id} access={access} manage={manage} />
          </>
        )}
      </CardContent>
    </Card>
  );
}

function Part({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-3 border-t border-hairline pt-5 first:border-t-0 first:pt-0">
      <div>
        <h3 className="text-sm font-bold text-fg">{title}</h3>
        {hint ? <p className="text-xs text-muted">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

function Choice({
  name,
  checked,
  onSelect,
  title,
  hint,
  disabled,
}: {
  name: string;
  checked: boolean;
  onSelect: () => void;
  title: string;
  hint: string;
  disabled: boolean;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-md border bg-panel px-4 py-3 text-sm",
        checked ? "border-accent" : "border-border",
        disabled && "cursor-default",
      )}
    >
      <input
        type="radio"
        name={name}
        className="mt-0.5 size-4 accent-accent"
        checked={checked}
        disabled={disabled}
        onChange={onSelect}
      />
      <span>
        <strong className="block text-fg">{title}</strong>
        <span className="block text-xs text-muted">{hint}</span>
      </span>
    </label>
  );
}

function WhoForm({
  id,
  access,
  manage,
  rolesReadable,
  roles,
}: {
  id: string;
  access: PlaybookAccessState;
  manage: boolean;
  rolesReadable: boolean;
  roles: { id: string; name: string; memberCount: number; serviceAccountCount: number }[];
}) {
  const { restricted, grants } = access.draft;
  const granted = Object.values(grants).filter((l) => l === "use" || l === "edit").length;
  return (
    <Part title="People in Podium">
      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={!manage}>
        <legend className="sr-only">Who can run it</legend>
        <Choice
          name={`who-${id}`}
          checked={!restricted}
          onSelect={() => access.update({ restricted: false })}
          title="Everyone signed in"
          hint="Any member can run it. New playbooks start here."
          disabled={!manage}
        />
        <Choice
          name={`who-${id}`}
          checked={restricted}
          onSelect={() => access.update({ restricted: true })}
          title="Only these roles"
          hint="Everyone else doesn't see it, its chats or its tasks."
          disabled={!manage}
        />
      </fieldset>

      {restricted ? (
        !rolesReadable ? (
          <p className="text-sm text-muted">
            Kept to {granted} {granted === 1 ? "role" : "roles"}.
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
          <LevelTable caption="Roles that can run it" head="Role">
            {roles.map((r) => (
              <LevelRow
                key={r.id}
                toggle={
                  <LevelToggle
                    value={grants[r.id] ?? "none"}
                    disabled={!manage}
                    label={`${r.name} access`}
                    onChange={(v) => access.update({ grants: { ...grants, [r.id]: v } })}
                    options={PLAYBOOK_LEVELS}
                  />
                }
              >
                <span className="block text-sm font-semibold text-fg">{r.name}</span>
                <span className="block text-xs text-muted">{holdersLine(r.memberCount, r.serviceAccountCount)}</span>
              </LevelRow>
            ))}
          </LevelTable>
        )
      ) : null}

      <div className="flex flex-wrap items-center gap-2 text-sm text-soft">
        {restricted ? (
          <Badge variant="warn">
            Restricted to {granted} {granted === 1 ? "role" : "roles"}
          </Badge>
        ) : (
          <Badge variant="idle">Open to everybody</Badge>
        )}
        {!manage ? <span className="text-muted">Admins and owners change who can run it.</span> : null}
      </div>
    </Part>
  );
}

/** holdersLine is "2 people, 1 service account". */
function holdersLine(people: number, services: number): string {
  return [
    `${people} ${people === 1 ? "person" : "people"}`,
    services ? `${services} service ${services === 1 ? "account" : "accounts"}` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

const OWN_ACCOUNTS_DETAIL =
  "Linear and GitHub pushes run as the person who asked, never as the Linear app or the GitHub App standing in " +
  "for them, whatever Settings → Identity allows. Somebody who hasn't connected an account is told to connect it. " +
  "A system routine, an automatic review and somebody without a Podium account are refused. The model key is not affected.";

/** OwnAccountsRow is the playbook's personal_accounts: one line, and the rest behind an info icon. */
function OwnAccountsRow({ id, own }: { id: string; own: OwnAccounts }) {
  const switchId = `own-accounts-${id}`;
  return (
    <Part title="Whose accounts it uses">
      <div className="flex items-start gap-3 rounded-md border border-border bg-panel px-4 py-3">
        <Switch
          id={switchId}
          aria-label="Only the asker's own accounts"
          checked={own.value}
          onCheckedChange={own.onChange}
          disabled={own.lockedReason !== ""}
          className="mt-0.5"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <label htmlFor={switchId} className="text-sm font-semibold text-fg">
              Only the asker&rsquo;s own accounts
            </label>
            <Tooltip label={<span className="block max-w-xs">{OWN_ACCOUNTS_DETAIL}</span>}>
              <button
                type="button"
                aria-label="What only the asker's own accounts does"
                className="inline-flex size-5 items-center justify-center rounded-sm text-muted hover:text-fg focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <Info aria-hidden className="size-3.5" />
              </button>
            </Tooltip>
          </div>
          <p className="text-xs text-muted">
            {own.lockedReason || "Uses the asking person's own GitHub and Linear, never the apps."}
          </p>
        </div>
      </div>
    </Part>
  );
}

const OUTSIDER_CHOICES = [
  {
    value: "",
    title: "Follow Identity setting",
    hint: "While it's open, it runs for them as the organization. While it's restricted, it doesn't run for them.",
  },
  { value: "refuse", title: "Never", hint: "Even where Identity answers people without a Podium account." },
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
 * OutsidersForm is what the playbook does for somebody without a Podium account: a Slack or Linear
 * speaker who isn't a member, whom Settings → Identity answers. It never runs as a person: as
 * the organization, or as a service account an admin chose.
 */
function OutsidersForm({ id, access, manage }: { id: string; access: PlaybookAccessState; manage: boolean }) {
  const viewer = useViewer();
  const { outsiders, runAs } = access.draft;
  const accounts = useQuery({
    queryKey: ["service-accounts"],
    queryFn: () => users.listServiceAccounts({}),
    enabled: can(viewer, "members", "view"),
  });
  const policy = useQuery({
    queryKey: identityPolicyKey,
    queryFn: () => agent.getIdentityPolicy({}),
    enabled: viewer?.agentEnabled === true,
  });
  const list = accounts.data?.accounts ?? [];
  const nameOf = (login: string) => list.find((a) => a.login === login)?.name ?? login.replace(/^service:/, "");

  return (
    <Part
      title="People without a Podium account"
      hint={
        <>
          Someone on Slack or Linear who isn&rsquo;t a member, where{" "}
          <Link to="/org/settings/identity" className="underline underline-offset-2">
            Identity
          </Link>{" "}
          answers them. It never runs as a person.
        </>
      }
    >
      <fieldset className="grid gap-2 sm:grid-cols-2" disabled={!manage}>
        <legend className="sr-only">What it does for people without a Podium account</legend>
        {OUTSIDER_CHOICES.map((o) => (
          <Choice
            key={o.value}
            name={`outsiders-${id}`}
            checked={outsiders === o.value}
            onSelect={() => access.update({ outsiders: o.value })}
            title={o.title}
            hint={o.hint}
            disabled={!manage}
          />
        ))}
      </fieldset>
      {(outsiders === "podium" || outsiders === "service") && refusesOutsiders(policy.data?.policy) ? (
        <Alert variant="warn" title="Identity refuses everybody without a Podium account">
          Slack and Linear members are both refused on{" "}
          <Link to="/org/settings/identity" className="underline underline-offset-2">
            Identity
          </Link>
          , so this doesn&rsquo;t run for anybody without an account until one of them is answered.
        </Alert>
      ) : null}
      {outsiders === "service" && access.saved.outsiders === "service" && access.saved.runAs === "" && runAs === "" ? (
        <Alert variant="warn" title="The service account it ran as was deleted">
          It doesn&rsquo;t run for people without a Podium account until {manage ? "you pick" : "an admin picks"} another account
          or another choice.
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
              <label htmlFor={`run-as-${id}`} className="text-sm font-semibold text-fg">
                Runs as
              </label>
              <Select value={runAs} onValueChange={(v) => access.update({ runAs: v })}>
                <SelectTrigger id={`run-as-${id}`} className="max-w-sm" aria-label="Service account it runs as">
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
              {runAs ? (
                <RunsAsCheck
                  login={runAs}
                  name={nameOf(runAs)}
                  playbook={id === "new" ? "" : id}
                />
              ) : null}
            </div>
          )
        ) : runAs ? (
          <p className="text-sm text-soft">Runs as {nameOf(runAs)}.</p>
        ) : null
      ) : null}
    </Part>
  );
}

/**
 * RunsAsCheck says whether the account a playbook runs as for outsiders holds what the saved
 * playbook asks of it: its MCP servers and user_secrets. A gap fails or weakens every such turn,
 * so it is said here, with a way to the account's page, and not only there.
 */
function RunsAsCheck({ login, name, playbook }: { login: string; name: string; playbook: string }) {
  const check = useAccountNeeds(login, playbook);
  const link = (
    <Link to={serviceAccountPath(name)} className="font-semibold underline underline-offset-2">
      Set up {name}
    </Link>
  );
  if (!check.on || check.loading) return null;
  if (check.error) {
    return <p className="text-sm text-muted">What {name} holds can&rsquo;t be read: {errorMessage(check.error)}</p>;
  }
  if (!check.known) {
    return (
      <p className="text-sm text-muted">
        Save the playbook to check {name} against it. {link}
      </p>
    );
  }
  if (check.missing.length === 0) {
    return (
      <p className="text-sm text-soft">
        {name} holds every MCP server and secret this playbook asks for.{" "}
        <Link to={serviceAccountPath(name)} className="underline underline-offset-2">
          Its page
        </Link>
      </p>
    );
  }
  return (
    <Alert variant="warn" title={`${name} is missing ${check.missing.length === 1 ? "something" : `${check.missing.length} things`} this playbook asks for`}>
      <ul className="m-0 list-disc pl-5">
        {check.missing.map((n) => (
          <li key={`${n.kind}:${n.name}`}>
            {n.kind === "mcp" ? "MCP server" : "Secret"} <code className="font-mono">{n.name}</code>: {n.detail}
          </li>
        ))}
      </ul>
      <p className="mt-1">{link}</p>
    </Alert>
  );
}
