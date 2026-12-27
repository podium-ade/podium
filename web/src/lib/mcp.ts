/**
 * The MCP servers worth offering as a starting point. It is a convenience and not a
 * catalogue: the hard part of adding a well-known server is remembering its endpoint, and a
 * wrong URL produces a turn that fails on a tool call rather than a form that says no.
 *
 * Nothing here is fetched, checked or ranked, and a preset only fills in a form — the URL an
 * operator ends up saving is the one this list would have given them, or their own.
 */
/** McpCategory groups the picker's list, so it stays navigable as presets are added. */
export type McpCategory =
  | "Analytics"
  | "Communication"
  | "Design"
  | "Development"
  | "Docs & knowledge"
  | "Payments"
  | "Project tracking";

export type McpPreset = {
  /** label is the product name on the picker. */
  label: string;
  category: McpCategory;
  /** name becomes the registration's name and the prefix its tools carry. */
  name: string;
  url: string;
  /** description is the helper under the title once a product is picked. */
  description: string;
  /** tokenPlaceholder is the product's own key shape, shown in the token field. */
  tokenPlaceholder: string;
  /** tokenHint is how to get that key, and what format it has. */
  tokenHint: string;
  /** signInOnly is a product whose server takes its own sign-in and no pasted key. */
  signInOnly?: boolean;
};

const GENERIC_TOKEN_HINT =
  "Sent as Authorization: Bearer. Stored as a secret; only the last four characters are ever read back.";

export const CUSTOM_MCP_DESCRIPTION =
  "Point at any MCP endpoint the conductor can reach. Playbooks that name it get the tools that server advertises.";

export const MCP_PRESETS: McpPreset[] = [
  {
    label: "Linear",
    name: "linear",
    category: "Project tracking",
    url: "https://mcp.linear.app/mcp",
    description:
      "Search, create and update issues, projects and cycles. Comment on issues and change status.",
    tokenPlaceholder: "lin_api_…",
    tokenHint:
      "A Linear personal API key from Settings → Security & access. It starts with lin_api_.",
  },
  {
    label: "Notion",
    name: "notion",
    category: "Docs & knowledge",
    url: "https://mcp.notion.com/mcp",
    description: "Read and write pages and databases. Search the workspace and add comments.",
    tokenPlaceholder: "ntn_…",
    tokenHint:
      "A Notion internal integration token from notion.so/my-integrations. It starts with ntn_ (older ones, secret_).",
  },
  {
    label: "Sentry",
    name: "sentry",
    category: "Development",
    url: "https://mcp.sentry.dev/mcp",
    description: "Inspect issues and stack traces. List recent errors and pull event details.",
    tokenPlaceholder: "sntryu_…",
    tokenHint:
      "A Sentry User Auth Token from Settings → Account → API → Auth Tokens. Organization tokens start with sntrys_.",
  },
  {
    label: "GitHub",
    name: "github",
    category: "Development",
    url: "https://api.githubcopilot.com/mcp/",
    description: "List and search repositories, issues and pull requests. Read files and checks.",
    tokenPlaceholder: "ghp_…",
    tokenHint:
      "A GitHub personal access token. Classic tokens start with ghp_, fine-grained with github_pat_.",
  },
  {
    label: "Slack",
    name: "slack",
    category: "Communication",
    url: "https://mcp.slack.com/mcp",
    description: "Search channels, read threads and post messages.",
    tokenPlaceholder: "xoxb-…",
    tokenHint:
      "A Slack bot token from api.slack.com/apps. It starts with xoxb- (bot) or xoxp- (user).",
  },
  {
    label: "Stripe",
    name: "stripe",
    category: "Payments",
    url: "https://mcp.stripe.com",
    description: "Look up customers, payments, subscriptions and invoices.",
    tokenPlaceholder: "sk_live_…",
    tokenHint:
      "A Stripe secret key from Dashboard → Developers → API keys. It starts with sk_live_ or sk_test_.",
  },
  {
    label: "Figma",
    name: "figma",
    category: "Design",
    url: "https://mcp.figma.com/mcp",
    description: "Read file structure, components and design context from selected frames.",
    tokenPlaceholder: "figd_…",
    tokenHint:
      "A Figma personal access token from Settings → Security. It starts with figd_.",
  },
  {
    label: "PostHog",
    name: "posthog",
    category: "Analytics",
    url: "https://mcp.posthog.com/mcp",
    description: "Query product analytics, feature flags, experiments and errors.",
    tokenPlaceholder: "phx_…",
    tokenHint:
      "A PostHog personal API key from Settings → Personal API keys. It starts with phx_.",
  },
  {
    label: "Vercel",
    name: "vercel",
    category: "Development",
    url: "https://mcp.vercel.com",
    description: "Inspect projects, deployments and build logs. Search the Vercel docs.",
    tokenPlaceholder: "",
    tokenHint: "Vercel's MCP server signs in with your Vercel account.",
    // Vercel's server takes its own sign-in, not a pasted account token.
    signInOnly: true,
  },
];

/** tokenHelp is the placeholder and hint for a picked product, or the generic custom ones. */
export function tokenHelp(preset?: McpPreset): { placeholder: string; hint: string } {
  if (!preset) {
    return { placeholder: "", hint: GENERIC_TOKEN_HINT };
  }
  return { placeholder: preset.tokenPlaceholder, hint: preset.tokenHint };
}

/** hostnameOf is a URL's host, lower case, or empty when it does not parse. */
export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * presetFor matches a registration to a known product, by name first and then by the
 * endpoint's host. Used to keep the token field's hint in the product's own format after
 * the server already exists.
 */
export function presetFor(server: { name?: string; url?: string }): McpPreset | undefined {
  const name = (server.name ?? "").trim().toLowerCase();
  if (name) {
    const byName = MCP_PRESETS.find((p) => p.name === name);
    if (byName) return byName;
  }
  const host = hostnameOf(server.url ?? "");
  if (!host) return undefined;
  return MCP_PRESETS.find((p) => hostnameOf(p.url) === host);
}

/** MCP_ADD_PARAM is the MCP page's query parameter that opens "add a personal server" on a
 * preset: /agent/mcp?add=linear. */
export const MCP_ADD_PARAM = "add";

/** addMcpHref is the MCP page with a preset's add dialog open. */
export function addMcpHref(presetName: string): string {
  return `/agent/mcp?${MCP_ADD_PARAM}=${encodeURIComponent(presetName)}`;
}

/** presetNamed is the preset a name picks, if any. */
export function presetNamed(name: string | null | undefined): McpPreset | undefined {
  const n = (name ?? "").trim().toLowerCase();
  return n ? MCP_PRESETS.find((p) => p.name === n) : undefined;
}

/**
 * hasPersonalLinear is whether a person has their own Linear MCP server switched on — the one
 * that reads and writes Linear as them, with their permissions. A turn reaches a server by its
 * name, and the assistant names `linear`, so it is theirs of that name. A company server they
 * fall back to acts as whoever stored its key, so it does not count.
 */
export function hasPersonalLinear(
  servers: readonly { name?: string; owner?: string; enabled?: boolean }[],
): boolean {
  return servers.some((s) => Boolean(s.owner) && s.enabled !== false && s.name === "linear");
}

/**
 * MCP_CALLBACK_PATH is the route an authorization server redirects back to, and the
 * conductor accepts no other: it validates the redirect_uri the browser sends against this
 * exact path. Change it here and in internal/agent/api/mcpoauth.go together.
 *
 * It is a route in THIS app rather than an endpoint on podium-server, and that is the whole
 * design: an OAuth redirect is a plain browser GET with no bearer token, so a server route
 * would have to sit outside the identity middleware. Landing in the SPA instead means the
 * code reaches the conductor over the ordinary authenticated API.
 */
export const MCP_CALLBACK_PATH = "/agent/mcp/callback";

/** callbackURL is this install's own callback, which is what gets registered dynamically. */
export function callbackURL(): string {
  return window.location.origin + MCP_CALLBACK_PATH;
}

/**
 * PENDING_KEY is where a started sign-in is parked while the browser is away at the
 * authorization server.
 *
 * sessionStorage and not memory: the operator leaves this origin entirely and comes back to
 * a freshly loaded page, so nothing in React survives the trip. It holds a flow id and a
 * state — names for a sign-in, not credentials — and the verifier that would make them
 * usable never left the conductor.
 */
export const PENDING_KEY = "podium.mcp.oauth.pending";

export type PendingMcpOAuth = {
  flowId: string;
  state: string;
  name: string;
  issuer: string;
  /** returnTo is where the callback sends the person back, when not MCP servers. */
  returnTo?: string;
  /** returnLabel names that place on the button. */
  returnLabel?: string;
};

export function rememberPending(p: PendingMcpOAuth) {
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(p));
  } catch {
    // A browser with storage blocked still completes the sign-in: the callback carries the
    // state, and the conductor's own copy is the comparison that counts. What is lost is
    // only the server's name for the "signing in to…" line.
  }
}

export function takePending(): PendingMcpOAuth | undefined {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    return raw ? (JSON.parse(raw) as PendingMcpOAuth) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * McpScope is whose registry a write goes to: the person's own, the organization's, or a
 * service account's own. The conductor takes it as for_bot or for_login.
 */
export type McpScope =
  | { kind: "personal" }
  | { kind: "global" }
  | { kind: "service"; login: string; name: string };

/** SERVICE_PREFIX is how a service account's login starts (service:<name>). */
const SERVICE_PREFIX = "service:";

/** scopeTarget is the request fields that address scope. for_login is left out unless it names someone. */
export function scopeTarget(scope: McpScope): { forBot: boolean; forLogin?: string } {
  return scope.kind === "service" ? { forBot: false, forLogin: scope.login } : { forBot: scope.kind === "global" };
}

/** serverScope is the registry a listed server is in, read from its owner. */
export function serverScope(server: { owner?: string }): McpScope {
  const owner = server.owner ?? "";
  if (owner === "") return { kind: "global" };
  if (owner.startsWith(SERVICE_PREFIX)) {
    return { kind: "service", login: owner, name: owner.slice(SERVICE_PREFIX.length) };
  }
  return { kind: "personal" };
}

/** serverTarget is the request fields that address a listed server's own registry. */
export function serverTarget(server: { owner?: string }) {
  return scopeTarget(serverScope(server));
}

/** serviceAccountPath is a service account's page in organization settings, on one of its tabs. */
export function serviceAccountPath(name: string, tab?: string) {
  return `/org/settings/service-accounts/${encodeURIComponent(name)}${tab ? `/${tab}` : ""}`;
}

/** McpReturn is where a sign-in's callback sends the browser back to, and what that place is called. */
export type McpReturn = { path: string; label: string };

/** scopeOwnerLabel names a scope's owner in a sentence: "your account", "the workspace", "ops-bot". */
export function scopeOwnerLabel(scope: McpScope): string {
  return scope.kind === "service" ? scope.name : scope.kind === "global" ? "the workspace" : "your account";
}
