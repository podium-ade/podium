import { useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type { IdentityPolicy } from "../../gen/podium/agent/v1/agent_pb";
import { agent, errorMessage, isAgentUnreachable, users } from "../../lib/client";
import { useViewer } from "../../lib/identity";
import { serviceAccountPath } from "../../lib/mcp";
import { identityPolicyKey, playbookAccessKey, refusesOutsiders } from "../../lib/permissions";
import { can } from "../../lib/rbac";
import { serviceAccountsKey } from "../../lib/serviceAccounts";
import { useBrand } from "../../lib/brand";
import { withArticle } from "../../lib/article";
import { useToast } from "../Toast";
import { Button } from "../ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { useLeaveWarning } from "../../lib/unsaved";
import { ConductorDown } from "./ConductorDown";

const policyKey = identityPolicyKey;

/** Field is one setting of the policy: the proto field, what it is, and what it may be. */
type Field = {
  key: keyof Omit<IdentityPolicy, "$typeName" | "$unknown">;
  label: string;
  /** What the setting is about; a function of the deployment's name where it names it. */
  hint: string | ((brand: string) => string);
  options: (brand: string) => { value: string; label: string }[];
};

const personal = (brand: string, withApp: boolean) => [
  { value: "person_then_app", label: `Theirs, else ${brand}` },
  { value: "person_only", label: "Theirs only" },
  ...(withApp ? [{ value: "app", label: `Always ${brand}` }] : []),
];

/**
 * ACCOUNTS is whose account a turn uses when a person is behind it. A system routine's run
 * always uses the organization's, whatever these say.
 */
const ACCOUNTS: Field[] = [
  {
    key: "linear",
    label: "Linear",
    hint: "Reading and updating issues. Theirs is their own Linear MCP server; the organization's is the Linear app.",
    options: (b) => personal(b, true),
  },
  {
    key: "githubWrite",
    label: "GitHub pushes and pull requests",
    hint: "Theirs is the GitHub account they connected; the organization's is the GitHub App, which names them in every commit.",
    options: (b) => personal(b, true),
  },
  {
    key: "githubRead",
    label: "GitHub reads in routines",
    hint: "What a routine reads code and pull requests with. The GitHub App reads only repositories it is installed on, one at a time.",
    options: (b) => personal(b, false),
  },
  {
    key: "modelKey",
    label: "Model key in private chats",
    hint: "A chat only one person is in. Theirs is the API key or plan they saved under Models.",
    options: (b) => [
      { value: "person_then_app", label: `Theirs, else ${b}'s` },
      { value: "app", label: `Always ${b}'s` },
    ],
  },
  {
    key: "sharedModelKey",
    label: "Model key in shared conversations",
    hint: "A chat more than one person is in, a Slack thread, a Linear issue or a pull request. Theirs is the plan of whoever asked, never a personal API key.",
    options: (b) => [
      { value: "plan_then_app", label: `Theirs, else ${b}'s` },
      { value: "app", label: `Always ${b}'s` },
    ],
  },
];

/** OUTSIDERS is what somebody who is not a Podium person gets when they ask from elsewhere. */
const OUTSIDERS: Field[] = [
  {
    key: "slackOutsiders",
    label: "Slack members",
    hint: (b) => `Someone in your Slack workspace whose email isn't on ${withArticle(b)} account yet.`,
    options: (b) => [
      { value: "refuse", label: "Refuse" },
      { value: "answer", label: `Answer as ${b}` },
    ],
  },
  {
    key: "linearOutsiders",
    label: "Linear members",
    hint: (b) =>
      `Someone in your Linear workspace whose email isn't on ${withArticle(b)} account yet. With Delegated issues only, ${b} works an issue delegated to it but takes no instructions from them.`,
    options: (b) => [
      { value: "refuse", label: "Refuse" },
      { value: "fixed", label: "Delegated issues only" },
      { value: "answer", label: `Answer as ${b}` },
    ],
  },
];

type Values = Record<Field["key"], string>;

function valuesOf(p: IdentityPolicy): Values {
  return {
    linear: p.linear,
    githubWrite: p.githubWrite,
    githubRead: p.githubRead,
    modelKey: p.modelKey,
    sharedModelKey: p.sharedModelKey,
    slackOutsiders: p.slackOutsiders,
    linearOutsiders: p.linearOutsiders,
  };
}

/**
 * IdentityPolicyPanel is Settings → Identity, for admins and owners: whose account each kind of
 * work uses when a person is behind a turn, and what somebody without an account gets when they ask
 * from Slack or Linear. On GitHub, what a command from anybody runs is a routine's, and its
 * conditions say who may ask.
 */
export function IdentityPolicyPanel() {
  const policy = useQuery({
    queryKey: policyKey,
    queryFn: () => agent.getIdentityPolicy({}),
  });

  if (isAgentUnreachable(policy.error)) {
    return (
      <div className="p-4">
        <ConductorDown
          what="Identity settings could not be read"
          onRetry={() => void policy.refetch()}
          retrying={policy.isFetching}
        />
      </div>
    );
  }
  if (policy.isError) {
    return <p className="p-4 text-sm text-err">{errorMessage(policy.error)}</p>;
  }
  const loaded = policy.data?.policy;
  if (!loaded) return <p className="p-4 text-sm text-muted">Loading…</p>;
  // Keyed on what was loaded, so a save that lands starts the fields from the new values.
  return <PolicyForm key={JSON.stringify(valuesOf(loaded))} loaded={valuesOf(loaded)} />;
}

function PolicyForm({ loaded }: { loaded: Values }) {
  const brand = useBrand();
  const qc = useQueryClient();
  const toast = useToast();
  const [values, setValues] = useState<Values>(loaded);
  // Only what this admin changed is sent; the server keeps the rest as it is stored, so a page
  // loaded before somebody else's save does not put their settings back. The answer is the
  // whole policy as it now stands, which the form then shows.
  const changed = (Object.keys(loaded) as Field["key"][]).filter((k) => loaded[k] !== values[k]);
  useLeaveWarning(changed.length > 0);
  // A second click before the first save's state reaches the button would send it twice.
  const sending = useRef(false);
  const save = useMutation({
    mutationFn: (v: Partial<Values>) => agent.setIdentityPolicy({ policy: v }),
    onSuccess: (res) => {
      qc.setQueryData(policyKey, { policy: res.policy });
      toast("Identity settings saved.", "ok");
    },
    // A save that lands remounts the form on the new policy (its key), with a fresh guard; only
    // a failed one lets this form send again.
    onError: () => {
      sending.current = false;
    },
  });
  const set = (k: Field["key"], v: string) => setValues((cur) => ({ ...cur, [k]: v }));

  return (
    <form
      className="divide-y divide-border"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed.length === 0 || sending.current) return;
        sending.current = true;
        save.mutate(Object.fromEntries(changed.map((k) => [k, values[k]])));
      }}
    >
      <Group
        id="identity-accounts"
        title="Whose account a person's work uses"
        lead={`When somebody here asks for something, it runs as them. Where they have not connected an account, ${brand} can use the organization's. System routines always use the organization's.`}
        fields={ACCOUNTS}
        values={values}
        brand={brand}
        onChange={set}
        after={<PersonalPlaybooks />}
      />
      <Group
        id="identity-outsiders"
        title={`People without ${withArticle(brand)} account`}
        lead={
          <>
            Usually a colleague who hasn&apos;t signed in yet. If you answer them, {brand} uses the
            organization&apos;s accounts, never anyone&apos;s personal ones. They can use any playbook that
            isn&apos;t restricted; a restricted one runs for them only if its{" "}
            <strong className="font-semibold text-fg">Who can run it</strong> allows it.
            <span className="mt-2 block">
              On GitHub, who can start a command like <code>/review</code> is set on each{" "}
              <Link to="/agent/routines" className="underline underline-offset-2 hover:text-fg">
                routine
              </Link>
              .
            </span>
          </>
        }
        fields={OUTSIDERS}
        values={values}
        brand={brand}
        onChange={set}
        after={<OutsiderPlaybooks brand={brand} refused={refusesOutsiders(values)} />}
      />
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 bg-panel/95 px-4 py-3 backdrop-blur">
        {save.isError ? (
          <p role="alert" className="min-w-0 flex-1 basis-60 text-sm text-err">
            {errorMessage(save.error)}
          </p>
        ) : (
          <p className="min-w-0 flex-1 basis-60 text-sm text-muted">
            {changed.length > 0 ? "Unsaved changes. They apply from the next turn." : "Everything is saved."}
          </p>
        )}
        <span className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={changed.length === 0 || save.isPending}
            onClick={() => setValues(loaded)}
          >
            Discard
          </Button>
          <Button type="submit" disabled={changed.length === 0 || save.isPending} data-testid="identity-save">
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </span>
      </div>
    </form>
  );
}

function Group({
  id,
  title,
  lead,
  fields,
  values,
  brand,
  onChange,
  after,
}: {
  id: string;
  title: string;
  lead: ReactNode;
  fields: Field[];
  values: Values;
  brand: string;
  onChange: (k: Field["key"], v: string) => void;
  /** Shown under the fields. */
  after?: ReactNode;
}) {
  return (
    <section aria-labelledby={`${id}-heading`} className="grid gap-3 p-4">
      <div className="grid max-w-2xl gap-1">
        <h2 id={`${id}-heading`} className="text-sm font-semibold text-fg">
          {title}
        </h2>
        <p className="text-sm text-muted">{lead}</p>
      </div>
      <div className="grid divide-y divide-border rounded-md border border-border">
        {fields.map((f) => (
          <div key={f.key} className="grid items-center gap-x-6 gap-y-2 px-3 py-3 sm:grid-cols-[minmax(0,1fr)_14rem]">
            {/* Named by aria-labelledby, not a <label>: a label forwards its clicks and its hover
                to the dropdown, and as a grid item it spans half the row. */}
            <div className="grid gap-0.5">
              <span id={`identity-${f.key}-label`} className="text-sm font-medium text-fg">
                {f.label}
              </span>
              <p id={`identity-${f.key}-hint`} className="text-xs text-faint">
                {typeof f.hint === "function" ? f.hint(brand) : f.hint}
              </p>
            </div>
            <Select value={values[f.key]} onValueChange={(v) => onChange(f.key, v)}>
              <SelectTrigger
                id={`identity-${f.key}`}
                size="sm"
                aria-labelledby={`identity-${f.key}-label`}
                aria-describedby={`identity-${f.key}-hint`}
                data-testid={`identity-${f.key}`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {f.options(brand).map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
      </div>
      {after}
    </section>
  );
}

/**
 * PersonalPlaybooks names the playbooks that use only the person's own accounts, whatever the
 * settings above allow: the exceptions to them, so the whole of who work runs as is on this page.
 * Each playbook sets it under Who can run it, on its page. Nothing is shown while none does, or while
 * the playbooks cannot be read: the settings stand on their own.
 */
function PersonalPlaybooks() {
  const profile = useQuery({ queryKey: ["agent", "profile"], queryFn: () => agent.getProfile({}) });
  const names = (profile.data?.playbooks ?? [])
    // A shadowed playbook never runs, so it is no exception to anything.
    .filter((p) => p.personalAccounts && !p.shadowed)
    .map((p) => p.name)
    .sort();
  if (names.length === 0) return null;
  return (
    <p data-testid="identity-personal-playbooks" className="max-w-2xl text-xs text-muted">
      {names.length === 1 ? "One playbook uses" : `${names.length} playbooks use`} only the person&apos;s own Linear
      and GitHub, whatever you pick above:{" "}
      {names.map((n, i) => (
        <span key={n}>
          {i > 0 ? ", " : null}
          <Link
            to={`/agent/playbooks/${encodeURIComponent(n)}`}
            className="font-mono text-fg underline underline-offset-2 hover:text-accent"
          >
            {n}
          </Link>
        </span>
      ))}
      .
    </p>
  );
}

const OUTSIDER_RULES: Record<string, string> = {
  refuse: "never runs for them",
  podium: "runs for them as the organization, even while restricted",
};

/**
 * OutsiderPlaybooks names the playbooks with their own rule for people without an account: the
 * exceptions to the settings above, so the whole of what outsiders get is on this page. Nothing
 * is shown while none has one, or while the rules cannot be read.
 */
function OutsiderPlaybooks({ brand, refused }: { brand: string; refused: boolean }) {
  const viewer = useViewer();
  const readable = can(viewer, "members", "view");
  const access = useQuery({ queryKey: playbookAccessKey, queryFn: () => users.listPlaybookAccess({}), enabled: readable });
  const accounts = useQuery({ queryKey: serviceAccountsKey, queryFn: () => users.listServiceAccounts({}), enabled: readable });
  const rules = (access.data?.access ?? []).filter((a) => a.outsiders !== "").sort((a, b) => a.playbook.localeCompare(b.playbook));
  if (rules.length === 0) return null;
  const nameOf = (login: string) =>
    accounts.data?.accounts.find((a) => a.login === login)?.name ?? login.replace(/^service:/, "");
  return (
    <div data-testid="identity-outsider-playbooks" className="grid max-w-2xl gap-1.5 text-xs text-muted">
      <p>
        {rules.length === 1 ? "One playbook has its own rule" : `${rules.length} playbooks have their own rule`},
        whatever you pick above:
      </p>
      <ul className="m-0 grid list-none gap-1 p-0">
        {rules.map((a) => (
          <li key={a.playbook}>
            <Link
              to={`/agent/playbooks/${encodeURIComponent(a.playbook)}`}
              className="font-mono text-fg underline underline-offset-2 hover:text-accent"
            >
              {a.playbook}
            </Link>{" "}
            {a.outsiders === "service" ? (
              a.runAs ? (
                <>
                  runs for them as{" "}
                  <Link to={serviceAccountPath(nameOf(a.runAs))} className="text-fg underline underline-offset-2">
                    {nameOf(a.runAs)}
                  </Link>
                  , even while restricted
                </>
              ) : (
                <span className="text-warn">refuses them: the service account it ran as was deleted</span>
              )
            ) : (
              (OUTSIDER_RULES[a.outsiders] ?? a.outsiders).replace("the organization", brand)
            )}
          </li>
        ))}
      </ul>
      {refused ? (
        <p className="text-warn">
          Both Slack and Linear are set to refuse, so these rules don&apos;t apply until one of them answers.
        </p>
      ) : null}
    </div>
  );
}
