import { useEffect, useId, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import {
  Bot,
  ChevronLeft,
  ChevronRight,
  Globe,
  Info,
  KeyRound,
  LogIn,
  Pencil,
  Plug,
  Plus,
  Search,
  Trash2,
  User,
} from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { McpServer } from "../../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { agent, errorMessage, isAgentUnreachable } from "../../lib/client";
import {
  CUSTOM_MCP_DESCRIPTION,
  MCP_ADD_PARAM,
  MCP_PRESETS,
  callbackURL,
  hostnameOf,
  presetFor,
  presetNamed,
  rememberPending,
  scopeOwnerLabel,
  scopeTarget,
  serverScope,
  serverTarget,
  tokenHelp,
  type McpPreset,
  type McpReturn,
  type McpScope,
} from "../../lib/mcp";
import { absolute, relative } from "../../lib/format";
import { cn } from "../../lib/utils";
import { Empty } from "../Empty";
import { PageFrame } from "../PageHeader";
import { Field } from "../submit/Field";
import { Skeleton } from "../Skeleton";
import { useToast } from "../Toast";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { Textarea } from "../ui/textarea";
import { Tooltip } from "../ui/tooltip";
import { ConductorDown } from "./ConductorDown";
import { BrandTile } from "./BrandIcon";
import { useViewer } from "../../lib/identity";
import { can } from "../../lib/rbac";
import { useBrand } from "../../lib/brand";

/**
 * McpPanel is the MCP server registry: the tools this bot can reach that are not built into
 * the harness — Linear, Notion, an internal service somebody wrapped.
 *
 * Registering a server here is NOT granting it. A playbook's own list is what decides which
 * turns get which server, and the screen says so twice: in the header, and on every row that
 * no playbook names. The distinction is the whole security model — a token registered here
 * and named by a playbook a public Slack channel can reach is a token that channel can spend.
 */
/**
 * definitionOf is the half of a row a client owns: an update is a replace, and everything
 * else on the message — the token metadata, the provenance, the playbook list — belongs to
 * the conductor and is ignored there. Sending it back would be a claim this screen has no
 * business making.
 */
// parseEntry reads the Advanced JSON as the harness entry it stands for, or undefined while it
// is not (yet) a JSON object.
function parseEntry(raw: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function entryJSON(entry: Record<string, unknown>) {
  return JSON.stringify(entry, null, 2);
}

function serverKey(server: McpServer) {
  return `${server.owner}\n${server.name}`;
}

const mcpServersKey = ["agent", "mcp"] as const;

/** Same registration: the name is unique within a scope, and an empty owner is the company list. */
function sameServer(a: McpServer, b: McpServer) {
  return a.name === b.name && (a.owner ?? "") === (b.owner ?? "");
}

function patchMcpList<T extends { servers: McpServer[] }>(
  current: T | undefined,
  v: { server: McpServer; enabled: boolean; fallback?: boolean },
): T | undefined {
  if (!current) return current;
  return {
    ...current,
    servers: current.servers.map((s) =>
      sameServer(s, v.server)
        ? { ...s, enabled: v.enabled, fallback: v.fallback ?? s.fallback }
        : s,
    ),
  };
}

function definitionOf(server: McpServer, patch: { enabled?: boolean; fallback?: boolean } = {}) {
  return {
    name: server.name,
    url: server.url,
    description: server.description,
    enabled: patch.enabled ?? server.enabled,
    config: server.config,
    fallback: patch.fallback ?? server.fallback,
  };
}

export function McpPanel() {
  const viewer = useViewer();
  const manage = can(viewer, "mcp", "edit");
  const personal = viewer?.kind === IdentityKind.USER;
  const qc = useQueryClient();
  const toast = useToast();
  // ?add=<preset> opens "add a personal server" on that product: where a hint elsewhere ("Connect
  // your Linear MCP server") sends a person. Read once and dropped from the URL, so closing the
  // dialog and reloading does not open it again. Only a person has servers of their own.
  const [params, setParams] = useSearchParams();
  const [startPreset, setStartPreset] = useState<McpPreset | undefined>(() =>
    personal ? presetNamed(params.get(MCP_ADD_PARAM)) : undefined,
  );
  const [creating, setCreating] = useState<"new" | "new-bot" | undefined>(() =>
    startPreset ? "new" : undefined,
  );
  const hasAddParam = params.has(MCP_ADD_PARAM);
  useEffect(() => {
    if (!hasAddParam) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete(MCP_ADD_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [hasAddParam, setParams]);
  // A person opens on their own list. The local token has no personal registry,
  // so it opens on Global and the Yours tab stays read-only.
  const [tab, setTab] = useState<"yours" | "global">(personal ? "yours" : "global");

  const list = useQuery({ queryKey: mcpServersKey, queryFn: () => agent.listMcpServers({}) });
  const reload = () => qc.invalidateQueries({ queryKey: mcpServersKey });

  const servers = list.data?.servers ?? [];
  const yours = servers.filter((s) => Boolean(s.owner));
  const global = servers.filter((s) => !s.owner);
  // Admins, owners, and the local token can switch between the two lists. A member
  // never sees Global. Someone who is not a person cannot write a personal server.
  const showTabs = manage;
  const creatingGlobal = showTabs ? tab === "global" : !personal;
  const loaded = !list.isPending && !(list.isError && isAgentUnreachable(list.error));
  const singleList = personal ? yours : global;

  const startCreate = (personalScope: boolean) => setCreating(personalScope ? "new" : "new-bot");

  const renderList = (testId: string, rows: McpServer[], readOnly: boolean, personalScope: boolean) => (
    <div data-testid={testId}>
      {rows.length === 0 ? (
        <McpEmpty personal={personalScope} canAdd={!readOnly && (personalScope ? personal : manage)} />
      ) : (
        <McpServerList servers={rows} queryKey={mcpServersKey} readOnly={readOnly} />
      )}
    </div>
  );

  if (list.isError && !isAgentUnreachable(list.error)) {
    return (
      <Empty icon={Plug} title="Could not read the MCP servers" hint={errorMessage(list.error)} />
    );
  }

  const scopePersonal = showTabs ? tab === "yours" : personal;
  // Personal rows belong to a signed-in account. The company list belongs to an admin.
  const canWriteScope = scopePersonal ? personal : manage;

  return (
    <PageFrame
      title="MCP servers"
      bodyClassName="space-y-5 p-6"
      lead="Outside tools your assistants can use. An assistant can only use a server that its playbook names."
    >
      {list.isError && isAgentUnreachable(list.error) ? (
        <ConductorDown
          what="The MCP servers could not be read"
          onRetry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      ) : null}

      {list.isPending ? <McpSkeleton /> : null}

      {loaded ? (
        <section
          className="min-w-0 overflow-hidden rounded-lg border border-border bg-panel"
          aria-label="MCP server management"
        >

          {showTabs ? (
            <Tabs value={tab} onValueChange={(value) => setTab(value as "yours" | "global")}>
              <TabsList className="px-4" aria-label="MCP server ownership">
                <TabsTrigger
                  value="yours"
                  className="gap-2 py-2.5 text-base leading-[1.55]"
                  aria-label={`Yours, ${yours.length} ${yours.length === 1 ? "server" : "servers"}`}
                >
                  Yours
                  <TabCount count={yours.length} />
                </TabsTrigger>
                <TabsTrigger
                  value="global"
                  className="gap-2 py-2.5 text-base leading-[1.55]"
                  aria-label={`Global, ${global.length} ${global.length === 1 ? "server" : "servers"}`}
                >
                  Global
                  <TabCount count={global.length} />
                </TabsTrigger>
              </TabsList>
              <ScopeBar
                personal={scopePersonal}
                onConnect={canWriteScope ? () => startCreate(!creatingGlobal) : undefined}
                connectTestId={creatingGlobal ? "mcp-new" : "mcp-new-yours"}
              />
              <TabsContent value="yours" className="pt-0">
                {renderList("mcp-yours", yours, !personal, true)}
              </TabsContent>
              <TabsContent value="global" className="pt-0">
                {renderList("mcp-global", global, !manage, false)}
              </TabsContent>
            </Tabs>
          ) : (
            <>
              <ScopeBar
                personal={personal}
                onConnect={canWriteScope ? () => startCreate(!creatingGlobal) : undefined}
                connectTestId={creatingGlobal ? "mcp-new" : "mcp-new-yours"}
              />
              {renderList(personal ? "mcp-yours" : "mcp-global", singleList, false, personal)}
            </>
          )}
        </section>
      ) : null}

      <ConnectDialog
        key={`${creating}:${startPreset?.name ?? ""}`}
        scope={creating === "new-bot" ? { kind: "global" } : { kind: "personal" }}
        preset={creating === "new" ? startPreset : undefined}
        open={creating !== undefined}
        taken={new Set((creating === "new-bot" ? global : yours).map((s) => s.name))}
        onOpenChange={(open) => {
          if (!open) {
            setCreating(undefined);
            setStartPreset(undefined);
          }
        }}
        onDone={async (name, signInError) => {
          setCreating(undefined);
          setStartPreset(undefined);
          toast(`${name} added. It applies to the next turn.`, "ok");
          if (signInError) toast(`Signing in to ${name} could not start: ${signInError} Sign in from its details.`);
          await reload();
        }}
      />
    </PageFrame>
  );
}

/**
 * McpServerList is a list of registrations with everything a row offers: the enabled and
 * fallback switches, the details (credential, edit, remove) and the edit form. Each server is
 * written back to its own registry, read from its owner, so the same list serves a person's
 * servers, the organization's and a service account's.
 */
export function McpServerList({
  servers,
  queryKey,
  readOnly,
  returnTo,
}: {
  servers: McpServer[];
  /** queryKey is the list query these rows came from: switches patch it, writes reload it. */
  queryKey: readonly unknown[];
  readOnly: boolean;
  /** returnTo is where a sign-in's callback sends the browser back, when not MCP servers. */
  returnTo?: McpReturn;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editing, setEditing] = useState<McpServer>();
  const reload = () => qc.invalidateQueries({ queryKey });

  const setEnabled = useMutation({
    // Enabling is an update of the whole registration, which is the only write there is: the
    // switch sends back what the row already said with one field flipped.
    mutationFn: (v: { server: McpServer; enabled: boolean; fallback?: boolean }) =>
      agent.updateMcpServer({
        server: definitionOf(v.server, { enabled: v.enabled, fallback: v.fallback }),
        ...serverTarget(v.server),
      }),
    onMutate: async (v) => {
      // Drop a list refresh that started before the click, then put the click back. The
      // handler already painted it, so this only guards the response that arrives late.
      await qc.cancelQueries({ queryKey });
      qc.setQueryData(queryKey, (current: { servers: McpServer[] } | undefined) => patchMcpList(current, v));
    },
    onSuccess: (_res, v) => {
      const what =
        v.fallback === undefined
          ? `${v.server.name} is ${v.enabled ? "enabled" : "disabled"}.`
          : `${v.server.name} ${v.fallback ? "is shared when someone has no server of this name" : "is no longer shared"}.`;
      toast(`${what} It applies to the next turn.`, "ok");
    },
    onError: (err) => toast(errorMessage(err)),
    onSettled: () => {
      void reload();
    },
  });

  const remove = useMutation({
    mutationFn: (server: McpServer) => agent.deleteMcpServer({ name: server.name, ...serverTarget(server) }),
    onSuccess: async (_res, server) => {
      setSelectedKey(null);
      toast(`${server.name} removed, and its token with it.`, "ok");
      await reload();
    },
    onError: (err) => toast(errorMessage(err)),
  });

  // Paint the switch on the click, before the request and the list reload. Waiting for
  // those left the row on the old value, faded, until the list came back.
  const stageToggle = (server: McpServer, enabled: boolean, fallback?: boolean) => {
    const v = { server, enabled, fallback };
    const previous = qc.getQueryData(queryKey);
    qc.setQueryData(queryKey, (current: { servers: McpServer[] } | undefined) => patchMcpList(current, v));
    setEnabled.mutate(v, {
      onError: () => qc.setQueryData(queryKey, previous),
    });
  };

  const busyWith = (s: McpServer) => remove.isPending && remove.variables !== undefined && sameServer(remove.variables, s);
  const open = servers.find((s) => serverKey(s) === selectedKey);

  return (
    <>
      <ul className="m-0 list-none p-0">
        {servers.map((s) => (
          <ServerRow
            key={serverKey(s)}
            server={s}
            busy={busyWith(s)}
            readOnly={readOnly}
            onOpen={() => setSelectedKey(serverKey(s))}
            onToggle={(enabled) => stageToggle(s, enabled)}
            onFallback={(fallback) => stageToggle(s, s.enabled, fallback)}
          />
        ))}
      </ul>
      {open ? (
        <ServerDetail
          server={open}
          busy={busyWith(open)}
          readOnly={readOnly}
          returnTo={returnTo}
          onBack={() => setSelectedKey(null)}
          onToggle={(enabled) => stageToggle(open, enabled)}
          onFallback={(fallback) => stageToggle(open, open.enabled, fallback)}
          onEdit={() => {
            // The edit form is its own dialog. Closing this one keeps a single modal open.
            setSelectedKey(null);
            setEditing(open);
          }}
          onDelete={() => remove.mutate(open)}
          onTokenChanged={reload}
        />
      ) : null}
      <ServerDialog
        key={editing ? serverKey(editing) : "closed"}
        server={editing}
        open={editing !== undefined}
        onOpenChange={(next) => {
          if (!next) setEditing(undefined);
        }}
        onDone={async (name) => {
          setEditing(undefined);
          toast(`${name} saved. It applies to the next turn.`, "ok");
          await reload();
        }}
      />
    </>
  );
}

function TabCount({ count }: { count: number }) {
  return (
    <span className="inline-grid h-5 min-w-[22px] place-items-center rounded-sm border border-line-strong bg-panel px-1.5 text-xs font-bold text-fg tabular-nums">
      {count}
    </span>
  );
}

function ScopeBar({
  personal,
  onConnect,
  connectTestId,
}: {
  personal: boolean;
  onConnect?: () => void;
  connectTestId: string;
}) {
  return (
    <div className="grid grid-cols-1 items-center gap-4 border-b border-border bg-raised px-6 py-4 sm:grid-cols-[minmax(0,1fr)_auto]">
      <p className="m-0 text-soft">
        {personal
          ? "Personal servers are available to your playbooks."
          : "Shared servers are managed for the workspace."}
      </p>
      {onConnect ? (
        <Button
          type="button"
          className="shrink-0 justify-self-start sm:justify-self-end"
          data-testid={connectTestId}
          onClick={onConnect}
        >
          <Plus />
          Connect MCP
        </Button>
      ) : null}
    </div>
  );
}

function McpEmpty({ personal, canAdd }: { personal: boolean; canAdd: boolean }) {
  return (
    <div className="grid min-h-80 content-center justify-items-center gap-3 px-6 py-12 text-center">
      <span
        aria-hidden
        className="grid size-12 place-items-center rounded-md border border-line-strong bg-raised font-mono text-lg font-bold text-soft"
      >
        M
      </span>
      <h3 className="text-lg font-bold">No {personal ? "personal" : "global"} MCP servers</h3>
      <p className="m-0 max-w-[58ch] text-soft">
        {personal
          ? canAdd
            ? "Connect an MCP server to make it available to your playbooks. A playbook must still name it before an assistant can use it."
            : "Personal servers belong to a signed-in account."
          : "Connect an MCP server for the workspace. A playbook must still name it before an assistant can use it."}
      </p>
    </div>
  );
}

function ServerIcon({
  server,
  large,
}: {
  server: { name: string; url: string };
  large?: boolean;
}) {
  const preset = presetFor(server);
  return <BrandTile name={preset?.name ?? "unknown"} size={large ? "detail" : "row"} />;
}

/**
 * ServerRow is one registration on the list. The name opens the detail, where the
 * credential, edit, and remove actions live. The URL stays in full because it is what a
 * turn will talk to, and a server no playbook names is stated rather than left as an absence.
 */
function ServerRow({
  server,
  busy,
  readOnly,
  onOpen,
  onToggle,
  onFallback,
}: {
  server: McpServer;
  busy: boolean;
  readOnly?: boolean;
  onOpen: () => void;
  onToggle: (enabled: boolean) => void;
  onFallback: (fallback: boolean) => void;
}) {
  const uid = useId();
  const playbooks =
    server.playbooks.length > 0
      ? server.playbooks.map((p) => `/${p}`).join(", ")
      : "No playbook names this server yet.";

  return (
    <li data-testid="mcp-row" className="border-b border-border last:border-b-0">
      <article className="grid items-start gap-4 px-6 py-6 md:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <ServerIcon server={server} />
            <h3 className="text-lg font-bold">
              <button
                type="button"
                className="bg-transparent p-0 text-left font-bold text-fg underline decoration-transparent underline-offset-4 hover:decoration-current"
                onClick={onOpen}
              >
                {server.name}
              </button>
            </h3>
            <CredentialBadge server={server} />
            <Badge variant={server.enabled ? "ok" : "default"}>
              {server.enabled ? "Enabled" : "Disabled"}
            </Badge>
            {server.tokenSet && server.authKind === "oauth" && !server.refreshable ? (
              <Badge variant="warn">expires, not refreshable</Badge>
            ) : null}
          </div>
          {server.description ? (
            <p className="mb-2 text-fg leading-normal">{server.description}</p>
          ) : null}
          <code className="block max-w-full font-mono text-sm leading-normal break-all text-soft">
            {server.url}
          </code>
          <p className="mt-3 text-soft">
            <strong className="font-bold text-fg">Playbook use · </strong>
            <span>{playbooks}</span>
          </p>
        </div>
        {readOnly ? null : (
          <div className="flex flex-col items-start gap-2 md:items-end">
            <Button type="button" variant="outline" size="sm" onClick={onOpen}>
              View details
            </Button>
            <div className="grid justify-items-start gap-y-0 md:justify-items-end">
              <div className="grid grid-cols-[42px_4.5rem] items-center gap-x-3">
                <Switch
                  id={`${uid}-enabled`}
                  aria-label={`${server.name} is enabled`}
                  checked={server.enabled}
                  disabled={busy}
                  onCheckedChange={onToggle}
                />
                <Label htmlFor={`${uid}-enabled`} className="min-h-11 cursor-pointer text-sm font-bold text-fg">
                  Enabled
                </Label>
              </div>
              {!server.owner ? (
                <Tooltip
                  label={`Used when someone has no personal server named ${server.name}.`}
                  side="left"
                >
                  <div className="grid grid-cols-[42px_4.5rem] items-center gap-x-3">
                    <Switch
                      id={`${uid}-fallback`}
                      data-testid="mcp-fallback"
                      aria-label={`Use ${server.name} when someone has no server of this name`}
                      checked={server.fallback ?? false}
                      disabled={busy}
                      onCheckedChange={onFallback}
                    />
                    <Label
                      htmlFor={`${uid}-fallback`}
                      className="min-h-11 cursor-pointer text-sm font-bold text-fg underline decoration-dotted underline-offset-[3px]"
                    >
                      Fallback
                    </Label>
                  </div>
                </Tooltip>
              ) : null}
            </div>
          </div>
        )}
      </article>
    </li>
  );
}

function CredentialBadge({ server }: { server: McpServer }) {
  if (server.tokenSet && server.authKind === "oauth") {
    return (
      <Badge variant="ok">Signed in{server.account ? ` · ${server.account}` : ""}</Badge>
    );
  }
  if (server.tokenSet) {
    return (
      <Badge variant="ok">Token set{server.tokenHint ? ` ···${server.tokenHint}` : ""}</Badge>
    );
  }
  return <Badge>No credential</Badge>;
}

/**
 * ServerDetail is the registration opened from the list, in a modal so the list stays put.
 * Sign-in, the pasted token, edit, and remove live here.
 */
function ServerDetail({
  server,
  busy,
  readOnly,
  onBack,
  onToggle,
  onFallback,
  onEdit,
  onDelete,
  onTokenChanged,
  returnTo,
}: {
  server: McpServer;
  busy: boolean;
  readOnly?: boolean;
  returnTo?: McpReturn;
  onBack: () => void;
  onToggle: (enabled: boolean) => void;
  onFallback: (fallback: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  onTokenChanged: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [signInError, setSignInError] = useState<string>();
  const uid = useId();
  const scope = serverScope(server);
  const personal = scope.kind !== "global";
  const playbooks =
    server.playbooks.length > 0
      ? server.playbooks.map((p) => `/${p}`).join(", ")
      : "No playbook names this server yet.";

  const signIn = useMutation({
    mutationFn: () =>
      agent.startMcpOAuth({
        name: server.name,
        redirectUri: callbackURL(),
        ...serverTarget(server),
      }),
    onSuccess: (res) => {
      setSignInError(undefined);
      rememberPending({
        flowId: res.flowId,
        state: res.state,
        name: server.name,
        issuer: res.issuer,
        returnTo: returnTo?.path,
        returnLabel: returnTo?.label,
      });
      window.location.assign(res.authorizeUrl);
    },
    onError: (err) => setSignInError(errorMessage(err)),
  });

  // The token and remove dialogs portal outside this one. A click in either is "outside"
  // this content, and dismissing here would unmount them.
  const hold = (event: { preventDefault: () => void }) => {
    if (confirming || tokenOpen) event.preventDefault();
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onBack(); }}>
    <DialogContent
      className="flex max-h-[calc(100vh-2rem)] max-w-[960px] flex-col gap-0 overflow-hidden p-0"
      onPointerDownOutside={hold}
      onInteractOutside={hold}
      onFocusOutside={hold}
    >
    <div className="grid min-h-0 flex-1 gap-6 overflow-y-auto p-6">
      <div className="flex flex-wrap items-start justify-between gap-4 pr-8">
        <div className="flex min-w-0 items-center gap-4">
          <ServerIcon server={server} large />
          <div className="min-w-0">
            <p className="mb-1 text-xs font-bold tracking-[0.08em] text-muted uppercase">
              {scope.kind === "service" ? `${scope.name}'s MCP server` : personal ? "Personal MCP server" : "Global MCP server"}
            </p>
            <DialogTitle className="text-2xl leading-tight font-bold tracking-normal break-all">
              {server.name}
            </DialogTitle>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CredentialBadge server={server} />
          <Badge variant={server.enabled ? "ok" : "default"}>
            {server.enabled ? "Enabled" : "Disabled"}
          </Badge>
        </div>
      </div>

      <DialogDescription className="max-w-[68ch] text-base text-soft">
        {server.description || "Custom MCP server."}
      </DialogDescription>

      <section
        aria-label="Credential"
        className="grid justify-items-start gap-3 rounded-md border border-line-strong bg-raised p-4"
      >
        <div className="flex flex-wrap items-center gap-3">
          <h4 className="m-0 text-base font-bold">Credential</h4>
          <CredentialBadge server={server} />
        </div>
        <p className="m-0 max-w-[68ch] leading-normal text-soft">
          {server.tokenSet
            ? "The credential is stored as a secret. Nothing on this screen can read it back."
            : "No credential is stored yet. Sign in, or paste a token."}
        </p>
        {server.tokenSetBy ? (
          <p className="m-0 text-sm text-muted">
            {server.authKind === "oauth" ? "signed in by" : "token by"} {server.tokenSetBy}
            {server.tokenSetAt ? (
              <>
                {" · "}
                <span title={absolute(server.tokenSetAt)}>{relative(server.tokenSetAt)}</span>
              </>
            ) : null}
          </p>
        ) : null}
        {server.tokenSet && server.authKind === "oauth" && !server.refreshable ? (
          <p className="m-0 font-bold text-warn">
            This sign-in expires and cannot be refreshed. Sign in again before it lapses.
          </p>
        ) : null}
        {signInError ? (
          <Alert variant="destructive" role="alert">
            {signInError}
          </Alert>
        ) : null}
        {readOnly ? null : (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="mcp-signin"
              disabled={signIn.isPending}
              onClick={() => signIn.mutate()}
            >
              <LogIn />
              {signIn.isPending
                ? "Discovering…"
                : server.authKind === "oauth"
                  ? "Sign in again"
                  : "Sign in"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="mcp-token"
              onClick={() => setTokenOpen(true)}
            >
              <KeyRound />
              {server.tokenSet && server.authKind !== "oauth" ? "Replace token" : "Paste a token"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="mcp-edit"
              aria-label={`Edit ${server.name}`}
              disabled={busy}
              onClick={onEdit}
            >
              <Pencil />
              Edit
            </Button>
          </div>
        )}
      </section>

      <dl className="m-0 grid grid-cols-1 overflow-hidden rounded-md border border-border sm:grid-cols-2">
        <DetailField label="MCP endpoint" code>
          {server.url}
        </DetailField>
        <DetailField label="Ownership">
          {scope.kind === "service"
            ? `${scope.name}'s own · only its playbooks`
            : personal
              ? "Yours · personal to your account"
              : "Global · shared with the workspace"}
        </DetailField>
        <DetailField label="Credential">
          {server.tokenSet
            ? server.authKind === "oauth"
              ? `Signed in${server.account ? ` as ${server.account}` : ""}`
              : `Token set${server.tokenHint ? ` ···${server.tokenHint}` : ""}`
            : "No credential set"}
        </DetailField>
        <DetailField label="Playbook use">{playbooks}</DetailField>
      </dl>

      {readOnly ? null : (
        <section className="overflow-hidden rounded-md border border-border">
          <h4 className="m-0 border-b border-border p-4 text-base font-bold">Availability</h4>
          <div className="flex items-center justify-between gap-4 p-4">
            <div className="min-w-0">
              <strong className="block">Enabled</strong>
              <p className="mt-1 mb-0 text-sm text-soft">
                Make this server available to playbooks that name it.
              </p>
            </div>
            <Switch
              id={`${uid}-enabled`}
              aria-label={`${server.name} is enabled`}
              checked={server.enabled}
              disabled={busy}
              onCheckedChange={onToggle}
              className="shrink-0"
            />
          </div>
          {personal ? null : (
            <div className="flex items-center justify-between gap-4 border-t border-border p-4">
              <div className="min-w-0">
                <strong className="block">Global fallback</strong>
                <p className="mt-1 mb-0 text-sm text-soft">
                  Use this server when someone has no personal server with this name.
                </p>
              </div>
              <Switch
                id={`${uid}-fallback`}
                aria-label={`Use ${server.name} when someone has no server of this name`}
                checked={server.fallback ?? false}
                disabled={busy}
                onCheckedChange={onFallback}
                className="shrink-0"
              />
            </div>
          )}
        </section>
      )}

      {readOnly ? null : (
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-border p-4">
          <div className="min-w-0">
            <h4 className="m-0 text-base font-bold">Remove server</h4>
            <p className="mt-1 mb-0 text-sm text-soft">
              Remove this registration from {scopeOwnerLabel(scope)}. This
              action needs confirmation.
            </p>
          </div>
          <Button
            type="button"
            variant="destructive"
            data-testid="mcp-delete"
            aria-label={`Remove ${server.name}`}
            disabled={busy}
            onClick={() => setConfirming(true)}
          >
            <Trash2 />
            Remove server
          </Button>
        </section>
      )}

      <TokenDialog
        key={`${server.name}:${server.tokenHint}`}
        server={server}
        open={tokenOpen}
        onOpenChange={setTokenOpen}
        onDone={() => {
          setTokenOpen(false);
          onTokenChanged();
        }}
      />

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="text-2xl leading-tight font-bold tracking-normal">
              Remove MCP server?
            </DialogTitle>
            <DialogDescription className="text-base text-soft">
              Remove {server.name} from {scope.kind === "service" ? scope.name : personal ? "Yours" : "Global"}? The stored token goes
              with it. There is no undo.
            </DialogDescription>
          </DialogHeader>
          {server.playbooks.length > 0 ? (
            <Alert variant="warn" role="note">
              {server.playbooks.map((p) => `/${p}`).join(", ")}{" "}
              {server.playbooks.length === 1 ? "names" : "name"} this server. Every turn of{" "}
              {server.playbooks.length === 1 ? "that playbook" : "those playbooks"} will fail
              until the name is taken out of it.
            </Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setConfirming(false)}>
              Keep server
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="mcp-delete-confirm"
              aria-label={`Confirm removing ${server.name}`}
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                onDelete();
              }}
            >
              {busy ? "Removing…" : "Remove server"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </DialogContent>
    </Dialog>
  );
}

function DetailField({
  label,
  code,
  children,
}: {
  label: string;
  code?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 border-b border-border p-4 sm:odd:border-r">
      <dt className="text-sm font-bold text-muted">{label}</dt>
      <dd className={cn("mt-2 mb-0 break-all text-fg", code && "font-mono text-sm leading-normal")}>
        {children}
      </dd>
    </div>
  );
}

/**
 * ServerDialog edits a registration. The name is immutable after creation: it is what
 * playbooks name and what the token's secret is called, so renaming would silently detach
 * both. Adding one is ConnectDialog's job.
 */
function ServerDialog({
  server,
  open,
  onOpenChange,
  onDone,
}: {
  server?: McpServer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: (name: string) => void | Promise<void>;
}) {
  const uid = useId();
  const [url, setUrl] = useState(server?.url ?? "");
  const [enabled, setEnabled] = useState(server?.enabled ?? true);
  const [fallback, setFallback] = useState(server?.fallback ?? false);
  const [config, setConfig] = useState(server?.config ?? "");
  const [advanced, setAdvanced] = useState(config !== "");
  const [error, setError] = useState<string>();
  const name = server?.name ?? "";
  const description = server?.description ?? "";
  const forBot = server !== undefined && !server.owner;

  const { changeUrl, changeConfig, toggleAdvanced } = entrySync({ url, setUrl, config, setConfig, setAdvanced });

  const save = useMutation({
    mutationFn: () =>
      agent.updateMcpServer({
        server: {
          name,
          url: url.trim(),
          description: description.trim(),
          enabled,
          config: config.trim(),
          fallback: forBot ? fallback : false,
        },
        ...serverTarget(server ?? {}),
      }),
    onSuccess: async () => {
      await onDone(name);
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const configProblems = configProblemsOf(config);
  const ready = url.trim() !== "" && configProblems.length === 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[720px]">
        <DialogHeader>
          <DialogTitle className="text-2xl leading-tight font-bold tracking-normal">Edit {name}</DialogTitle>
          <DialogDescription className="text-base text-soft">
            {description || CUSTOM_MCP_DESCRIPTION}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setError(undefined);
            save.mutate();
          }}
        >
          <Field
            id={`${uid}-name`}
            label="Name"
            required
            hint="The name cannot change: playbooks name it, and so does its stored token."
          >
            {(control) => <Input {...control} value={name} disabled spellCheck={false} className="font-mono" />}
          </Field>
          <Field id={`${uid}-url`} label="Endpoint" required>
            {(control) => (
              <Input
                {...control}
                value={url}
                onChange={(e) => changeUrl(e.target.value)}
                spellCheck={false}
                placeholder="https://mcp.example.com/mcp"
                className="font-mono text-xs"
              />
            )}
          </Field>
          <AdvancedConfig
            id={`${uid}-config`}
            open={advanced}
            onOpenChange={toggleAdvanced}
            config={config}
            onChange={changeConfig}
            problems={configProblems}
          />
          <ToggleRow
            id={`${uid}-enabled`}
            title="Enabled"
            body="Make this registered server available to playbooks that name it."
            checked={enabled}
            onChange={setEnabled}
          />
          {forBot ? (
            <ToggleRow
              id={`${uid}-fallback`}
              title="Use when someone has none"
              body="Global fallback applies when a person has no personal server with this name."
              label="Use when someone has no server of this name"
              checked={fallback}
              onChange={setFallback}
            />
          ) : null}
          {error ? (
            <Alert variant="destructive" role="alert">
              {error}
            </Alert>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={save.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" data-testid="mcp-save" disabled={!ready || save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * entrySync keeps the URL field and the Advanced JSON's url as one value, so editing either
 * updates the other.
 */
function entrySync({
  url,
  setUrl,
  config,
  setConfig,
  setAdvanced,
}: {
  url: string;
  setUrl: (v: string) => void;
  config: string;
  setConfig: (v: string) => void;
  setAdvanced: (v: boolean) => void;
}) {
  return {
    changeUrl(next: string) {
      setUrl(next);
      const entry = parseEntry(config);
      if (entry) setConfig(entryJSON({ ...entry, url: next.trim() }));
    },
    changeConfig(next: string) {
      setConfig(next);
      const entry = parseEntry(next);
      if (typeof entry?.url === "string") setUrl(entry.url);
    },
    toggleAdvanced(open: boolean) {
      setAdvanced(open);
      if (open && config.trim() === "") setConfig(entryJSON({ type: "remote", url: url.trim() }));
    },
  };
}

function configProblemsOf(config: string) {
  return config.trim() !== "" && parseEntry(config) === undefined ? ["Config must be a JSON object."] : [];
}

function AdvancedConfig({
  id,
  open,
  onOpenChange,
  config,
  onChange,
  problems,
}: {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  config: string;
  onChange: (v: string) => void;
  problems: string[];
}) {
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="rounded-md border border-border p-3">
      <CollapsibleTrigger asChild>
        <button type="button" className="flex min-h-9 items-center gap-1.5 font-bold">
          <ChevronRight
            aria-hidden
            className={cn("size-3.5 transition-transform duration-150", open && "rotate-90")}
          />
          Advanced options
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-2">
        <Field
          id={id}
          label="Config"
          problems={problems}
          hint="The harness's whole entry for this server: add headers, timeout (ms) or any other option. Its url follows the endpoint, and Enabled stays the switch. Stored in clear, so not for secrets — the token sets Authorization."
        >
          {(control) => (
            <Textarea
              {...control}
              value={config}
              onChange={(e) => onChange(e.target.value)}
              spellCheck={false}
              rows={8}
              className="font-mono text-xs"
            />
          )}
        </Field>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToggleRow({
  id,
  title,
  body,
  label,
  checked,
  onChange,
}: {
  id: string;
  title: string;
  body: string;
  label?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label htmlFor={id} className="flex items-center justify-between gap-4 rounded-md border border-border p-3.5">
      <span className="min-w-0">
        <strong className="block">{title}</strong>
        <small className="mt-0.5 block text-sm leading-normal text-soft">{body}</small>
      </span>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        aria-label={label ?? title}
        className="shrink-0"
      />
    </label>
  );
}

type AuthChoice = "signin" | "token" | "none";

/** McpSeed is a server's definition a new registration starts from. */
export type McpSeed = { name: string; url: string; description: string; config: string };

type ConnectResult = { redirecting: true } | { redirecting: false; signInError?: string };

/** The categories the presets use, in a stable order, so the rail does not reshuffle. */
const MCP_CATEGORIES = [...new Set(MCP_PRESETS.map((p) => p.category))].sort();

/**
 * ConnectDialog adds a registration in two steps. The first is a searchable list of known
 * services, grouped by category, because the hard part of a well-known server is remembering
 * its URL — and a wrong URL produces a turn that fails on a tool call rather than a form that
 * says no. The second sets it up, and asks how Podium should sign in: a sign-in starts right
 * after the server is added, since the OAuth flow needs a registration to attach to.
 */
export function ConnectDialog({
  scope,
  preset: startPreset,
  seed,
  open,
  taken,
  shadows,
  returnTo,
  onOpenChange,
  onDone,
}: {
  scope: McpScope;
  /** preset starts on a product rather than on the list (?add=linear). */
  preset?: McpPreset;
  /** seed starts on the form, filled in from a server somebody else has (the organization's). */
  seed?: McpSeed;
  open: boolean;
  taken: Set<string>;
  /** shadows are names this scope may reuse, which take the place of the organization's. */
  shadows?: Set<string>;
  returnTo?: McpReturn;
  onOpenChange: (open: boolean) => void;
  onDone: (name: string, signInError?: string) => void | Promise<void>;
}) {
  const [picked, setPicked] = useState<McpPreset | "custom" | undefined>(
    startPreset ?? (seed ? (presetFor(seed) ?? "custom") : undefined),
  );
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("All");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(780px,calc(100vh-2rem))] max-w-[880px] flex-col gap-0 overflow-hidden p-0">
        {picked === undefined ? (
          <ServicePicker
            scope={scope}
            taken={taken}
            query={query}
            onQuery={setQuery}
            category={category}
            onCategory={setCategory}
            onPick={setPicked}
            onCancel={() => onOpenChange(false)}
          />
        ) : (
          <ConnectForm
            key={picked === "custom" ? "custom" : picked.name}
            preset={picked === "custom" ? undefined : picked}
            seed={seed}
            scope={scope}
            taken={taken}
            shadows={shadows}
            returnTo={returnTo}
            onBack={() => setPicked(undefined)}
            onDone={onDone}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ScopeChip({ scope }: { scope: McpScope }) {
  return (
    <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-sm border border-line-strong bg-raised px-2 text-xs font-bold text-soft">
      {scope.kind === "global" ? (
        <Globe aria-hidden className="size-3" />
      ) : scope.kind === "service" ? (
        <Bot aria-hidden className="size-3" />
      ) : (
        <User aria-hidden className="size-3" />
      )}
      {scope.kind === "global" ? "Global" : scope.kind === "service" ? `For ${scope.name}` : "Personal"}
    </span>
  );
}

function ServicePicker({
  scope,
  taken,
  query,
  onQuery,
  category,
  onCategory,
  onPick,
  onCancel,
}: {
  scope: McpScope;
  taken: Set<string>;
  query: string;
  onQuery: (q: string) => void;
  category: string;
  onCategory: (c: string) => void;
  onPick: (next: McpPreset | "custom") => void;
  onCancel: () => void;
}) {
  const uid = useId();
  const q = query.trim().toLowerCase();
  const matches = MCP_PRESETS.filter(
    (p) =>
      !q ||
      `${p.label} ${hostnameOf(p.url)} ${p.description} ${p.category}`.toLowerCase().includes(q),
  ).sort((a, b) => a.label.localeCompare(b.label));
  const shown = category === "All" ? matches : matches.filter((p) => p.category === category);
  const cats = ["All", ...MCP_CATEGORIES].map((name) => ({
    name,
    count: name === "All" ? matches.length : matches.filter((p) => p.category === name).length,
  }));

  return (
    <>
      <div className="grid gap-3.5 border-b border-border px-6 pt-5 pb-4">
        <div className="flex flex-wrap items-center gap-2.5 pr-8">
          <DialogTitle className="text-2xl leading-tight font-bold tracking-normal">Connect an MCP server</DialogTitle>
          <ScopeChip scope={scope} />
        </div>
        <DialogDescription className="sr-only">
          Pick a service to fill in its endpoint, or connect any server by its URL.
        </DialogDescription>
        <div className="relative">
          <label htmlFor={`${uid}-search`} className="sr-only">
            Search services
          </label>
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted" />
          <Input
            id={`${uid}-search`}
            type="search"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder={`Search ${MCP_PRESETS.length} services by name, host or what they do`}
            className="pl-10"
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav
          aria-label="Categories"
          className="flex shrink-0 gap-0.5 overflow-x-auto border-b border-border bg-bg p-2 sm:w-[200px] sm:flex-col sm:overflow-x-visible sm:overflow-y-auto sm:border-r sm:border-b-0"
        >
          {cats.map((c) => {
            const on = c.name === category;
            return (
              <button
                key={c.name}
                type="button"
                aria-pressed={on}
                onClick={() => onCategory(c.name)}
                className={cn(
                  "flex min-h-9 shrink-0 items-center justify-between gap-3 rounded-md px-2.5 text-left text-sm whitespace-nowrap transition-colors duration-150",
                  on ? "bg-accent font-bold text-accent-ink" : "text-fg hover:bg-raised",
                )}
              >
                <span>{c.name}</span>
                <span className="text-xs tabular-nums opacity-85">{c.count}</span>
              </button>
            );
          })}
          <div className="mt-auto hidden gap-1 border-t border-border px-2.5 pt-3 pb-1 sm:grid">
            <span className="text-xs text-muted">Not listed?</span>
            <button
              type="button"
              data-testid="mcp-preset-custom"
              onClick={() => onPick("custom")}
              className="justify-self-start text-left text-sm font-bold text-accent hover:text-accent-hover"
            >
              Connect by URL →
            </button>
          </div>
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-border px-5 py-2.5 text-xs font-bold tracking-[0.06em] text-muted uppercase">
            <span>{category === "All" ? "All services" : category}</span>
            <span className="tabular-nums">
              {shown.length} {shown.length === 1 ? "service" : "services"}
            </span>
          </div>
          <ul className="m-0 min-h-0 flex-1 list-none overflow-y-auto p-0">
            {shown.map((p) => {
              const added = taken.has(p.name);
              return (
                <li key={p.name} className="border-b border-hairline">
                  <button
                    type="button"
                    data-testid="mcp-preset"
                    disabled={added}
                    onClick={() => onPick(p)}
                    className="group flex min-h-[60px] w-full items-center gap-3.5 px-5 py-2.5 text-left transition-colors duration-150 enabled:hover:bg-bg disabled:cursor-default disabled:opacity-70"
                  >
                    <BrandTile name={p.name} size="list" />
                    <span className="grid min-w-0 flex-1 gap-px">
                      <span className="flex min-w-0 items-baseline gap-2">
                        <strong className="text-[15px] leading-snug">{p.label}</strong>
                        <span className="truncate font-mono text-xs text-muted">{hostnameOf(p.url)}</span>
                      </span>
                      <span className="truncate text-sm leading-snug text-soft">{p.description}</span>
                    </span>
                    {added ? (
                      <Badge variant="ok">Added</Badge>
                    ) : (
                      <ChevronRight
                        aria-hidden
                        className="size-4 shrink-0 text-line-strong transition-colors duration-150 group-hover:text-accent"
                      />
                    )}
                  </button>
                </li>
              );
            })}
            {shown.length === 0 ? (
              <li className="grid justify-items-start gap-2 px-5 py-8">
                <strong className="text-[15px]">
                  {q ? `No service matches “${query.trim()}”` : "No service in this category"}
                </strong>
                <span className="text-sm text-soft">
                  Any MCP server the conductor can reach works. Connect it by its URL.
                </span>
                <button
                  type="button"
                  onClick={() => onPick("custom")}
                  className="text-sm font-bold text-accent hover:text-accent-hover"
                >
                  Connect by URL →
                </button>
              </li>
            ) : null}
            <li className="sm:hidden">
              <button
                type="button"
                onClick={() => onPick("custom")}
                className="flex min-h-[60px] w-full items-center gap-3.5 px-5 py-2.5 text-left hover:bg-bg"
              >
                <BrandTile name="unknown" size="list" />
                <span className="grid min-w-0 flex-1">
                  <strong className="text-[15px]">Another server</strong>
                  <span className="text-sm text-soft">Connect any MCP endpoint by its URL.</span>
                </span>
              </button>
            </li>
          </ul>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border px-6 py-3">
        <p className="m-0 flex items-center gap-2 text-sm text-muted">
          <Info aria-hidden className="size-4 shrink-0" />
          An assistant can only use a server that its playbook names.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </>
  );
}

function ConnectForm({
  preset,
  seed,
  scope,
  taken,
  shadows,
  returnTo,
  onBack,
  onDone,
}: {
  preset?: McpPreset;
  seed?: McpSeed;
  scope: McpScope;
  taken: Set<string>;
  shadows?: Set<string>;
  returnTo?: McpReturn;
  onBack: () => void;
  onDone: (name: string, signInError?: string) => void | Promise<void>;
}) {
  const brand = useBrand();
  const uid = useId();
  const forBot = scope.kind === "global";
  const service = scope.kind === "service";
  const [name, setName] = useState(seed?.name ?? preset?.name ?? "");
  const [url, setUrl] = useState(seed?.url ?? preset?.url ?? "");
  // A known service almost always signs in. A custom server may need nothing at all, and a
  // sign-in it does not support would only fail after the server is added. A service account
  // is usually given a key made for it, since a sign-in has to be as its own user.
  const [auth, setAuth] = useState<AuthChoice>(
    service && !preset?.signInOnly ? "token" : preset || seed ? "signin" : "none",
  );
  const [token, setToken] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [fallback, setFallback] = useState(false);
  const [config, setConfig] = useState(seed?.config ?? "");
  const [advanced, setAdvanced] = useState(Boolean(seed?.config));
  const [error, setError] = useState<string>();
  const help = tokenHelp(preset);
  const label = preset?.label ?? "OAuth";
  const description = seed?.description || preset?.description || "";
  const target = scopeTarget(scope);

  const { changeUrl, changeConfig, toggleAdvanced } = entrySync({ url, setUrl, config, setConfig, setAdvanced });

  const save = useMutation({
    mutationFn: async (): Promise<ConnectResult> => {
      const n = name.trim();
      await agent.createMcpServer({
        server: {
          name: n,
          url: url.trim(),
          description: description.trim(),
          enabled,
          config: config.trim(),
          fallback: forBot ? fallback : false,
        },
        token: auth === "token" ? token.trim() : "",
        ...target,
      });
      if (auth !== "signin") return { redirecting: false };
      // The server is stored by now, so a sign-in that cannot start is not a failed add:
      // it is reported, and the details dialog can try again.
      try {
        const res = await agent.startMcpOAuth({ name: n, redirectUri: callbackURL(), ...target });
        rememberPending({
          flowId: res.flowId,
          state: res.state,
          name: n,
          issuer: res.issuer,
          returnTo: returnTo?.path,
          returnLabel: returnTo?.label,
        });
        window.location.assign(res.authorizeUrl);
        return { redirecting: true };
      } catch (err) {
        return { redirecting: false, signInError: errorMessage(err) };
      }
    },
    onSuccess: async (res) => {
      if (res.redirecting) return;
      await onDone(name.trim(), res.signInError);
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const problems: string[] = [];
  if (name.trim() !== "" && taken.has(name.trim())) {
    problems.push(`A server named ${name.trim()} is already registered.`);
  }
  const shadowing = name.trim() !== "" && !taken.has(name.trim()) && (shadows?.has(name.trim()) ?? false);
  const configProblems = configProblemsOf(config);
  const ready =
    name.trim() !== "" &&
    url.trim() !== "" &&
    problems.length === 0 &&
    configProblems.length === 0 &&
    (auth !== "token" || token.trim() !== "");
  const busy = save.isPending || save.data?.redirecting === true;

  const options: { id: AuthChoice; title: string; body: string; recommended?: boolean }[] = [
    {
      id: "signin",
      title: `Sign in with ${label}`,
      body: service
        ? `Add the server, then sign in on ${preset?.label ?? "its authorization server"} as ${scope.name}'s own user and come straight back.`
        : preset
          ? `Add the server, then sign in on ${preset.label} and come straight back.`
          : "Add the server, then sign in on its authorization server and come straight back.",
      recommended: !service && Boolean(preset),
    },
    ...(preset?.signInOnly
      ? []
      : [
          {
            id: "token" as const,
            title: preset ? "Paste an API key" : "Paste a token",
            body: service
              ? `A key made for ${scope.name}, scoped to what it needs. Sent as Authorization: Bearer.`
              : "For a key scoped to one project, or a service account. Sent as Authorization: Bearer.",
            recommended: service,
          },
        ]),
    {
      id: "none",
      title: preset ? "Not now" : "No credential",
      body: preset
        ? "Add it without a credential and sign in from its details later."
        : "For a server that needs none, or to add one from its details later.",
    },
  ];

  const formId = `${uid}-form`;

  return (
    <>
      <div className="flex items-center border-b border-border px-6 py-3 pr-14">
        <button
          type="button"
          onClick={onBack}
          disabled={busy}
          className="inline-flex min-h-9 items-center gap-1.5 text-sm font-bold text-accent hover:text-accent-hover disabled:opacity-45"
        >
          <ChevronLeft aria-hidden className="size-4" />
          All services
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto sm:flex-row sm:overflow-hidden">
        <aside className="grid shrink-0 content-start gap-3.5 border-b border-border bg-bg p-6 sm:w-[260px] sm:overflow-y-auto sm:border-r sm:border-b-0">
          <BrandTile name={preset?.name ?? "unknown"} size="detail" />
          <div className="grid gap-0.5">
            <span className="text-xs font-bold tracking-[0.06em] text-muted uppercase">
              {preset?.category ?? "Custom"}
            </span>
            <DialogTitle className="text-2xl leading-tight font-bold tracking-normal">
              {preset ? `Add ${preset.label}` : "Add a custom server"}
            </DialogTitle>
          </div>
          <DialogDescription className="text-sm leading-normal text-soft">
            {description || CUSTOM_MCP_DESCRIPTION}
          </DialogDescription>
          <dl className="m-0 grid gap-2.5 border-t border-border pt-3.5">
            <div>
              <dt className="text-xs font-bold text-muted">Scope</dt>
              <dd className="m-0 mt-0.5 text-sm">
                {service
                  ? `${scope.name}'s own · only its playbooks`
                  : forBot
                    ? "Global · shared with the workspace"
                    : "Personal · only your playbooks"}
              </dd>
            </div>
          </dl>
          <p className="m-0 text-xs leading-normal text-muted">
            Adding a server grants nothing on its own. A playbook has to name{" "}
            {name.trim() || "it"} before an assistant can call it.
          </p>
        </aside>

        <form
          id={formId}
          className="grid min-w-0 flex-1 content-start gap-5 p-6 sm:overflow-y-auto"
          onSubmit={(e) => {
            e.preventDefault();
            setError(undefined);
            save.mutate();
          }}
        >
          <section className="grid gap-3" aria-labelledby={`${uid}-conn`}>
            <h3 id={`${uid}-conn`} className="m-0 text-base font-bold">
              Connection
            </h3>
            <div className="grid gap-3 sm:grid-cols-[180px_minmax(0,1fr)]">
              <Field
                id={`${uid}-name`}
                label="Name"
                required
                problems={problems}
                hint={
                  shadowing
                    ? `The organization has one of this name. ${scopeOwnerLabel(scope)} uses this one instead.`
                    : "Playbooks name it. It can't change later."
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    spellCheck={false}
                    placeholder={preset?.name ?? "internal-tools"}
                    className="font-mono"
                  />
                )}
              </Field>
              <Field id={`${uid}-url`} label="Endpoint" required>
                {(control) => (
                  <Input
                    {...control}
                    value={url}
                    onChange={(e) => changeUrl(e.target.value)}
                    spellCheck={false}
                    placeholder={preset?.url ?? "https://mcp.example.com/mcp"}
                    className="font-mono text-sm"
                  />
                )}
              </Field>
            </div>
          </section>

          <fieldset className="m-0 grid gap-2 border-0 p-0">
            <legend className="mb-3 p-0 text-base font-bold">How {brand} signs in</legend>
            {options.map((o) => {
              const on = auth === o.id;
              return (
                <label
                  key={o.id}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-3 transition-colors duration-150 hover:border-accent",
                    on ? "border-accent bg-run-bg/50" : "border-border",
                  )}
                >
                  <input
                    type="radio"
                    name={`${uid}-auth`}
                    value={o.id}
                    checked={on}
                    onChange={() => setAuth(o.id)}
                    className="mt-[3px] size-4 shrink-0 accent-accent"
                  />
                  <span className="grid min-w-0 gap-0.5">
                    <span className="flex flex-wrap items-center gap-2">
                      <strong className="text-[15px]">{o.title}</strong>
                      {o.recommended ? (
                        <Badge variant="run">{service ? "Usual for a service account" : "Recommended"}</Badge>
                      ) : null}
                    </span>
                    <span className="text-sm leading-snug text-soft">{o.body}</span>
                  </span>
                </label>
              );
            })}
            {auth === "token" ? (
              <Field id={`${uid}-token`} label="Token" required hint={help.hint} className="pt-1">
                {(control) => (
                  <Input
                    {...control}
                    type="password"
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={help.placeholder}
                    className="font-mono text-sm"
                  />
                )}
              </Field>
            ) : null}
          </fieldset>

          <ToggleRow
            id={`${uid}-enabled`}
            title="Enabled"
            body={
              service
                ? "Available to its playbooks that name it, from the next turn."
                : "Available to playbooks that name it from the next turn."
            }
            checked={enabled}
            onChange={setEnabled}
          />
          {forBot ? (
            <ToggleRow
              id={`${uid}-fallback`}
              title="Use when someone has none"
              body="Global fallback applies when a person has no personal server with this name."
              label="Use when someone has no server of this name"
              checked={fallback}
              onChange={setFallback}
            />
          ) : null}

          <AdvancedConfig
            id={`${uid}-config`}
            open={advanced}
            onOpenChange={toggleAdvanced}
            config={config}
            onChange={changeConfig}
            problems={configProblems}
          />

          {error ? (
            <Alert variant="destructive" role="alert">
              {error}
            </Alert>
          ) : null}
        </form>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-6 py-3">
        <Button type="button" variant="outline" size="sm" onClick={onBack} disabled={busy}>
          Back
        </Button>
        <Button type="submit" form={formId} size="sm" data-testid="mcp-save" disabled={!ready || busy}>
          {busy
            ? auth === "signin"
              ? `Opening ${preset?.label ?? "sign-in"}…`
              : "Adding…"
            : auth === "signin"
              ? "Add and sign in"
              : "Add server"}
        </Button>
      </div>
    </>
  );
}

/**
 * TokenDialog is the only way a credential is written, and it is deliberately separate from
 * the registration form: replacing a token is not the same decision as fixing a typo in a
 * URL, and an edit form that carried a password field would ask for one every time.
 */
function TokenDialog({
  server,
  open,
  onOpenChange,
  onDone,
}: {
  server: McpServer;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const uid = useId();
  const toast = useToast();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string>();
  const help = tokenHelp(presetFor(server));

  // Every path out of this dialog empties the field, so a token typed and abandoned is not
  // sitting in a form the next person to open it inherits.
  function close(next: boolean) {
    if (!next) {
      setToken("");
      setError(undefined);
    }
    onOpenChange(next);
  }

  function done() {
    setToken("");
    setError(undefined);
    onDone();
  }

  const save = useMutation({
    mutationFn: () =>
      agent.setMcpServerToken({ name: server.name, token: token.trim(), ...serverTarget(server) }),
    onSuccess: () => {
      toast(`${server.name}'s token is stored. It applies to the next turn.`, "ok");
      done();
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const clear = useMutation({
    mutationFn: () => agent.clearMcpServerToken({ name: server.name, ...serverTarget(server) }),
    onSuccess: () => {
      toast(`${server.name}'s token is removed. It stays registered.`, "ok");
      done();
    },
    onError: (err) => setError(errorMessage(err)),
  });

  const busy = save.isPending || clear.isPending;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="text-2xl leading-tight font-bold tracking-normal">
            {server.tokenSet ? "Replace" : "Add"} {server.name}&apos;s token
          </DialogTitle>
          <DialogDescription className="text-base text-soft">
            It is stored as the secret <code className="font-mono">{server.tokenSecret}</code>{" "}
            and reaches a turn as <code className="font-mono">{server.tokenEnv}</code>. Nothing
            reads it back, not this screen, not the conductor. A sign-in ends up in exactly
            the same place; pasting a token replaces one.
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            setError(undefined);
            save.mutate();
          }}
        >
          <Field
            id={`${uid}-token`}
            label="Token"
            required
            hint={help.placeholder ? help.hint : "Sent as Authorization: Bearer <token>."}
          >
            {(control) => (
              <Input
                {...control}
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                placeholder={help.placeholder}
                className="font-mono text-xs"
              />
            )}
          </Field>

          {error ? (
            <Alert variant="destructive" role="alert">
              {error}
            </Alert>
          ) : null}

          <DialogFooter>
            {server.tokenSet ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="mcp-token-clear"
                disabled={busy}
                onClick={() => {
                  setError(undefined);
                  clear.mutate();
                }}
              >
                {clear.isPending ? "Removing…" : "Remove token"}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              data-testid="mcp-token-save"
              disabled={token.trim() === "" || busy}
            >
              {save.isPending ? "Storing…" : "Store token"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function McpSkeleton() {
  return (
    <ul className="space-y-2.5">
      {[0, 1].map((i) => (
        <li key={i} className="rounded-xl border border-border bg-card px-4 py-3.5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-2 h-3 w-64" />
        </li>
      ))}
    </ul>
  );
}
