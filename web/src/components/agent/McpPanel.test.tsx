import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { Code, ConnectError } from "@connectrpc/connect";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { ToastHost } from "../Toast";
import { McpPanel } from "./McpPanel";

const listMcpServers = vi.fn();
const createMcpServer = vi.fn();
const updateMcpServer = vi.fn();
const deleteMcpServer = vi.fn();
const setMcpServerToken = vi.fn();
const clearMcpServerToken = vi.fn();
const startMcpOAuth = vi.fn();

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    agent: {
      listMcpServers: (...a: unknown[]) => listMcpServers(...a),
      createMcpServer: (...a: unknown[]) => createMcpServer(...a),
      updateMcpServer: (...a: unknown[]) => updateMcpServer(...a),
      deleteMcpServer: (...a: unknown[]) => deleteMcpServer(...a),
      setMcpServerToken: (...a: unknown[]) => setMcpServerToken(...a),
      clearMcpServerToken: (...a: unknown[]) => clearMcpServerToken(...a),
      startMcpOAuth: (...a: unknown[]) => startMcpOAuth(...a),
    },
  };
});

function server(over: Record<string, unknown> = {}) {
  return {
    name: "linear",
    url: "https://mcp.linear.app/mcp",
    description: "Issues and projects.",
    enabled: true,
    tokenSet: true,
    tokenHint: "9xQ2",
    tokenSetBy: "alice",
    tokenSetAt: undefined,
    playbooks: ["coder"],
    createdBy: "alice",
    updatedBy: "alice",
    updatedAt: undefined,
    tokenEnv: "PODIUM_MCP_LINEAR_TOKEN",
    tokenSecret: "podium.agent.mcp.linear_token",
    authKind: "token",
    account: "",
    expiresAt: undefined,
    refreshable: false,
    oauthSupported: false,
    config: "",
    ...over,
  };
}

// jsdom refuses a real navigation, and the sign-in ends in one. The origin is stubbed with
// it, because that is what the browser sends as its own callback URL.
const assign = vi.fn();
Object.defineProperty(window, "location", {
  value: { origin: "https://podium.example.ts.net", assign },
  configurable: true,
});

function localToken(): Viewer {
  return {
    login: "local",
    displayName: "",
    kind: IdentityKind.LOCAL_TOKEN,
    agentEnabled: true,
    serverVersion: "test",
    roles: [],
    claimed: false,
    hostedDomain: "",
    canClaim: false,
    googleAuthEnabled: false,
    claimDomain: "",
    pictureUrl: "",
  };
}

function person(role: string): Viewer {
  return {
    login: "ada@acme.com",
    displayName: "Ada",
    kind: IdentityKind.USER,
    agentEnabled: true,
    serverVersion: "test",
    roles: [role],
    claimed: true,
    hostedDomain: "acme.com",
    canClaim: false,
    googleAuthEnabled: true,
    claimDomain: "acme.com",
    pictureUrl: "",
  };
}

// pickPreset opens a known service from the list by its label.
async function pickPreset(label: string) {
  const row = screen.getAllByTestId("mcp-preset").find((b) => within(b).queryByText(label));
  if (!row) throw new Error(`no preset ${label}`);
  await userEvent.click(row);
}

function mount(viewer?: Viewer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ViewerContext.Provider value={viewer}>
      <QueryClientProvider client={qc}>
        <ToastHost>
          <MemoryRouter>
            <McpPanel />
          </MemoryRouter>
        </ToastHost>
      </QueryClientProvider>
    </ViewerContext.Provider>,
  );
}

describe("McpPanel", () => {
  beforeEach(() => {
    for (const m of [
      listMcpServers,
      createMcpServer,
      updateMcpServer,
      deleteMcpServer,
      setMcpServerToken,
      clearMcpServerToken,
      startMcpOAuth,
    ]) {
      m.mockReset();
    }
    assign.mockReset();
    sessionStorage.clear();
    listMcpServers.mockResolvedValue({ servers: [], maxPerPlaybook: 8 });
  });

  it("offers a way in before anything is registered, without a warning banner", async () => {
    mount();
    expect(await screen.findByText("No global MCP servers")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-new")).toBeInTheDocument();
    expect(
      screen.queryByText(/token is spent by every turn of every playbook that names it/),
    ).toBeNull();
  });

  it("lists a server with its address, the four characters of its token, and who names it", async () => {
    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    mount();
    const row = await screen.findByTestId("mcp-row");
    expect(within(row).getByText("linear")).toBeInTheDocument();
    expect(within(row).getByText("https://mcp.linear.app/mcp")).toBeInTheDocument();
    expect(within(row).getByText(/9xQ2/)).toBeInTheDocument();
    expect(within(row).getByText("/coder")).toBeInTheDocument();
  });

  it("shows a server's description on the row and again in edit", async () => {
    const description =
      "Issues, projects and cycles, plus a great deal more that would wrap the card if it were allowed to.";
    listMcpServers.mockResolvedValue({
      servers: [server({ description })],
      maxPerPlaybook: 8,
    });
    mount();
    const row = await screen.findByTestId("mcp-row");
    expect(within(row).getByText(description)).toBeInTheDocument();

    await userEvent.click(within(row).getByRole("button", { name: "View details" }));
    await userEvent.click(screen.getByTestId("mcp-edit"));
    expect(screen.queryByLabelText("Description")).toBeNull();
    expect(screen.getByRole("dialog")).toHaveTextContent(description);
  });

  // A registration nothing names is the state right after adding one, and the row is where
  // somebody finds out they are not done.
  it("says so when no playbook names a server", async () => {
    listMcpServers.mockResolvedValue({ servers: [server({ playbooks: [] })], maxPerPlaybook: 8 });
    mount();
    expect(await screen.findByText(/No playbook names this server yet\./)).toBeInTheDocument();
  });

  it("registers a server from a preset, with the token in the same request", async () => {
    createMcpServer.mockResolvedValue({ server: server() });
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    await pickPreset("Linear");
    expect(
      screen.getByText("Search, create and update issues, projects and cycles. Comment on issues and change status."),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Description")).toBeNull();
    // The key field only appears once a key is the chosen credential.
    expect(screen.queryByLabelText("Token")).toBeNull();
    await userEvent.click(screen.getByLabelText(/Paste an API key/));
    expect(screen.getByPlaceholderText("lin_api_…")).toBeInTheDocument();
    expect(screen.getByText(/starts with lin_api_/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Token"), "lin_api_secret");
    await userEvent.click(screen.getByTestId("mcp-save"));

    await waitFor(() => expect(createMcpServer).toHaveBeenCalled());
    const [req] = createMcpServer.mock.calls[0] as [
      { server: { name: string; url: string; description: string }; token: string },
    ];
    expect(req.server.name).toBe("linear");
    expect(req.server.url).toBe("https://mcp.linear.app/mcp");
    expect(req.server.description).toBe(
      "Search, create and update issues, projects and cycles. Comment on issues and change status.",
    );
    expect(req.token).toBe("lin_api_secret");
    expect(startMcpOAuth).not.toHaveBeenCalled();
  });

  it("adds a preset and goes straight on to its sign-in", async () => {
    createMcpServer.mockResolvedValue({ server: server({ tokenSet: false }) });
    startMcpOAuth.mockResolvedValue({
      flowId: "flow-1",
      state: "st-1",
      issuer: "https://linear.app",
      authorizeUrl: "https://linear.app/oauth/authorize?x=1",
    });
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    await pickPreset("Linear");
    expect(screen.getByLabelText(/Sign in with Linear/)).toBeChecked();
    expect(screen.getByTestId("mcp-save")).toHaveTextContent("Add and sign in");
    await userEvent.click(screen.getByTestId("mcp-save"));

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://linear.app/oauth/authorize?x=1"));
    const [req] = createMcpServer.mock.calls[0] as [{ token: string; forBot: boolean }];
    expect(req.token).toBe("");
    expect(startMcpOAuth).toHaveBeenCalledWith({
      name: "linear",
      redirectUri: "https://podium.example.ts.net/agent/mcp/callback",
      forBot: true,
    });
  });

  it("keeps the server when its sign-in cannot start, and says so", async () => {
    createMcpServer.mockResolvedValue({ server: server({ tokenSet: false }) });
    startMcpOAuth.mockRejectedValue(new ConnectError("no authorization server", Code.FailedPrecondition));
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    await pickPreset("Linear");
    await userEvent.click(screen.getByTestId("mcp-save"));

    expect(await screen.findByText(/Signing in to linear could not start/)).toBeInTheDocument();
    expect(screen.getByText(/linear added/)).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Add Linear" })).toBeNull();
  });

  it("finds a service by search and by category, and marks one already added", async () => {
    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    const linear = screen.getAllByTestId("mcp-preset").find((b) => within(b).queryByText("Linear"));
    expect(linear).toBeDisabled();
    expect(within(linear!).getByText("Added")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Search services"), "deploy");
    expect(screen.getAllByTestId("mcp-preset")).toHaveLength(1);
    expect(screen.getByText("Vercel")).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText("Search services"));
    await userEvent.click(screen.getByRole("button", { name: /^Analytics/ }));
    expect(screen.getAllByTestId("mcp-preset")).toHaveLength(1);
    expect(screen.getByText("PostHog")).toBeInTheDocument();
  });

  it("offers no key for a service that only signs in", async () => {
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    await pickPreset("Vercel");
    expect(screen.getByLabelText(/Sign in with Vercel/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Paste an API key/)).toBeNull();
  });

  it("refuses a name that is already registered without asking the server", async () => {
    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    await userEvent.click(screen.getByTestId("mcp-preset-custom"));
    await userEvent.type(screen.getByLabelText("Name"), "linear");
    await userEvent.type(screen.getByLabelText("Endpoint"), "https://mcp.linear.app/mcp");
    expect(screen.getByText(/already registered/)).toBeInTheDocument();
    expect(screen.getByTestId("mcp-save")).toBeDisabled();
    expect(createMcpServer).not.toHaveBeenCalled();
  });

  it("offers Custom as its own option, with a generic token hint", async () => {
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    expect(screen.getByTestId("mcp-preset-custom")).toHaveTextContent("Connect by URL");
    expect(screen.queryByText("Issues and cycles")).toBeNull();
    expect(screen.queryByLabelText("Start from")).toBeNull();

    await userEvent.click(screen.getByTestId("mcp-preset-custom"));
    expect(screen.getByRole("heading", { name: "Add a custom server" })).toBeInTheDocument();
    expect(
      screen.getByText(/Point at any MCP endpoint the conductor can reach/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByLabelText("Name")).toHaveValue("");
    expect(screen.getByLabelText("Endpoint")).toHaveValue("");
    // A custom server may need nothing, so it does not start on a sign-in it may not support.
    expect(screen.getByLabelText(/No credential/)).toBeChecked();
    expect(screen.getByTestId("mcp-save")).toHaveTextContent("Add server");
    await userEvent.click(screen.getByLabelText(/Paste a token/));
    expect(screen.getByLabelText("Token")).toHaveAttribute("placeholder", "");
    expect(screen.getByText(/Sent as Authorization: Bearer\. Stored as a Podium secret/)).toBeInTheDocument();
  });

  it("goes back to the product picker from a chosen server", async () => {
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    await pickPreset("Linear");
    expect(screen.getByRole("heading", { name: "Add Linear" })).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText("Slack")).toBeInTheDocument();
    expect(screen.getByText("Stripe")).toBeInTheDocument();
    expect(screen.getByText("Figma")).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).toBeNull();
  });

  // The switch sends back the registration with one field flipped, and nothing the conductor
  // owns: the token metadata and the provenance are not this screen's to claim.
  it("disables a server by updating the definition alone", async () => {
    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    updateMcpServer.mockResolvedValue({ server: server({ enabled: false }) });
    mount();
    await userEvent.click(await screen.findByLabelText("linear is enabled"));

    await waitFor(() => expect(updateMcpServer).toHaveBeenCalled());
    const [req] = updateMcpServer.mock.calls[0] as [{ server: Record<string, unknown> }];
    expect(req.server).toEqual({
      name: "linear",
      url: "https://mcp.linear.app/mcp",
      description: "Issues and projects.",
      enabled: false,
      config: "",
    });
  });

  it("keeps a server's JSON config when the switch flips it", async () => {
    const config = '{"type":"remote","url":"https://mcp.linear.app/mcp","timeout":30000}';
    listMcpServers.mockResolvedValue({ servers: [server({ config })], maxPerPlaybook: 8 });
    updateMcpServer.mockResolvedValue({ server: server({ config, enabled: false }) });
    mount();
    await userEvent.click(await screen.findByLabelText("linear is enabled"));

    await waitFor(() => expect(updateMcpServer).toHaveBeenCalled());
    const [req] = updateMcpServer.mock.calls[0] as [{ server: Record<string, unknown> }];
    expect(req.server.config).toBe(config);
  });

  async function openCustom() {
    mount();
    await userEvent.click(await screen.findByTestId("mcp-new"));
    await userEvent.click(screen.getByTestId("mcp-preset-custom"));
    await userEvent.type(screen.getByLabelText("Name"), "grafana");
    await userEvent.type(screen.getByLabelText("Endpoint"), "https://mcp.grafana.com/mcp");
    await userEvent.click(screen.getByRole("button", { name: "Advanced options" }));
  }

  it("fills the advanced JSON with the whole entry and keeps its url in step with the form", async () => {
    createMcpServer.mockResolvedValue({ server: server({ name: "grafana" }) });
    await openCustom();
    const box = screen.getByLabelText("Config");
    expect(JSON.parse((box as HTMLTextAreaElement).value)).toEqual({
      type: "remote",
      url: "https://mcp.grafana.com/mcp",
    });

    await userEvent.clear(box);
    await userEvent.click(box);
    await userEvent.paste('{"type":"remote","url":"https://grafana.example/mcp","timeout":30000}');
    expect(screen.getByLabelText("Endpoint")).toHaveValue("https://grafana.example/mcp");

    await userEvent.type(screen.getByLabelText("Endpoint"), "2");
    expect(JSON.parse((box as HTMLTextAreaElement).value)).toEqual({
      type: "remote",
      url: "https://grafana.example/mcp2",
      timeout: 30000,
    });

    await userEvent.click(screen.getByTestId("mcp-save"));
    await waitFor(() => expect(createMcpServer).toHaveBeenCalled());
    const [req] = createMcpServer.mock.calls[0] as [{ server: { url: string; config: string } }];
    expect(req.server.url).toBe("https://grafana.example/mcp2");
    expect(JSON.parse(req.server.config)).toEqual({
      type: "remote",
      url: "https://grafana.example/mcp2",
      timeout: 30000,
    });
  });

  it("will not save advanced config that is not a JSON object", async () => {
    await openCustom();
    const box = screen.getByLabelText("Config");
    await userEvent.clear(box);
    await userEvent.click(box);
    await userEvent.paste("headers:\n  X-Key: v");
    expect(screen.getByText("Config must be a JSON object.")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-save")).toBeDisabled();
  });

  it("stores a token on its own, and names the secret and the variable it lands in", async () => {
    listMcpServers.mockResolvedValue({ servers: [server({ tokenSet: false, tokenHint: "" })], maxPerPlaybook: 8 });
    setMcpServerToken.mockResolvedValue({ server: server() });
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "View details" }));
    await userEvent.click(screen.getByTestId("mcp-token"));
    expect(screen.getByText("podium.agent.mcp.linear_token")).toBeInTheDocument();
    expect(screen.getByText("PODIUM_MCP_LINEAR_TOKEN")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Token"), "lin_api_secret");
    await userEvent.click(screen.getByTestId("mcp-token-save"));
    await waitFor(() =>
      expect(setMcpServerToken).toHaveBeenCalledWith({
        name: "linear",
        token: "lin_api_secret",
        forBot: true,
      }),
    );
  });

  // The browser sends its OWN callback URL, because it is the only party that knows the
  // address this control plane is reached at. That is what lets the conductor register a
  // client dynamically against an install nobody configured in advance.
  it("starts a sign-in with this install's own callback and navigates to the authorize URL", async () => {
    listMcpServers.mockResolvedValue({
      servers: [server({ tokenSet: false, authKind: "", tokenHint: "" })],
      maxPerPlaybook: 8,
    });
    startMcpOAuth.mockResolvedValue({
      flowId: "flow-1",
      authorizeUrl: "https://auth.linear.app/authorize?client_id=abc&state=st-1",
      state: "st-1",
      issuer: "https://auth.linear.app",
      scope: "read write",
    });
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "View details" }));
    await userEvent.click(screen.getByTestId("mcp-signin"));

    await waitFor(() =>
      expect(startMcpOAuth).toHaveBeenCalledWith({
        name: "linear",
        redirectUri: "https://podium.example.ts.net/agent/mcp/callback",
        forBot: true,
      }),
    );
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        "https://auth.linear.app/authorize?client_id=abc&state=st-1",
      ),
    );
    // The flow id and the state are parked for the trip away from this origin. Neither is a
    // credential: the verifier that would make them usable never left the conductor.
    const pending = JSON.parse(sessionStorage.getItem("podium.mcp.oauth.pending") ?? "{}");
    expect(pending).toMatchObject({ flowId: "flow-1", state: "st-1", name: "linear" });
  });

  // A server that advertises no OAuth is not a broken server, and the refusal belongs beside
  // the button that was pressed rather than in a toast over a list.
  it("shows the refusal on the row when a server cannot be signed in to", async () => {
    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    startMcpOAuth.mockRejectedValue(
      new ConnectError("this MCP server does not advertise an OAuth authorization server", Code.Unimplemented),
    );
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "View details" }));
    await userEvent.click(screen.getByTestId("mcp-signin"));

    expect(
      await screen.findByText(/does not advertise an OAuth authorization server/),
    ).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  // An access token has no four characters worth showing, so a sign-in reads as a sign-in.
  it("shows a signed-in server by its account, not by a hint", async () => {
    listMcpServers.mockResolvedValue({
      servers: [
        server({ authKind: "oauth", tokenHint: "", account: "alice@example.test", refreshable: true }),
      ],
      maxPerPlaybook: 8,
    });
    mount();
    const row = await screen.findByTestId("mcp-row");
    expect(within(row).getByText(/Signed in · alice@example.test/)).toBeInTheDocument();
    await userEvent.click(within(row).getByRole("button", { name: "View details" }));
    expect(screen.getByText("signed in by alice")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Sign in again/ })).toBeInTheDocument();
  });

  // Without a refresh token the sign-in dies at expiry and a human has to do it again. Worth
  // saying before a turn is the thing that finds out.
  it("warns when a sign-in cannot be refreshed", async () => {
    listMcpServers.mockResolvedValue({
      servers: [server({ authKind: "oauth", tokenHint: "", refreshable: false })],
      maxPerPlaybook: 8,
    });
    mount();
    expect(await screen.findByText("expires, not refreshable")).toBeInTheDocument();
  });

  // Deleting takes the token with it, so the playbooks that would break are named before the
  // button rather than after it.
  it("warns which playbooks a delete would break, and only then deletes", async () => {
    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    deleteMcpServer.mockResolvedValue({});
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "View details" }));
    await userEvent.click(screen.getByTestId("mcp-delete"));
    const dialog = screen.getByRole("dialog", { name: "Remove MCP server?" });
    expect(within(dialog).getByText(/\/coder/)).toBeInTheDocument();
    expect(within(dialog).getByText(/will fail until the name is taken out of it/)).toBeInTheDocument();
    expect(deleteMcpServer).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId("mcp-delete-confirm"));
    await waitFor(() =>
      expect(deleteMcpServer).toHaveBeenCalledWith({ name: "linear", forBot: true }),
    );
  });

  it("hides Global from a member, including when they have no server of their own", async () => {
    listMcpServers.mockResolvedValue({
      servers: [
        server(),
        server({ name: "notion", url: "https://mcp.notion.example/mcp", owner: "ada@acme.com" }),
      ],
      maxPerPlaybook: 8,
    });
    const view = mount(person("member"));
    expect(await screen.findByTestId("mcp-yours")).toBeInTheDocument();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByTestId("mcp-global")).toBeNull();
    expect(screen.queryByText("linear")).toBeNull();
    expect(screen.getByText("notion")).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-new")).toBeNull();
    expect(screen.getByTestId("mcp-new-yours")).toBeInTheDocument();
    expect(within(screen.getByTestId("mcp-yours")).getByRole("button", { name: "View details" })).toBeInTheDocument();
    view.unmount();

    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    mount(person("member"));
    expect(await screen.findByText("No personal MCP servers")).toBeInTheDocument();
    expect(screen.queryByText("linear")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("lets the local admin switch between personal and global", async () => {
    listMcpServers.mockResolvedValue({ servers: [server()], maxPerPlaybook: 8 });
    mount(localToken());
    expect(await screen.findByRole("tab", { name: /^Global/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /^Yours/ })).toBeInTheDocument();
    expect(screen.getByTestId("mcp-global")).toBeInTheDocument();
    expect(screen.getByText("linear")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-new")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("tab", { name: /^Yours/ }));
    expect(screen.getByText("No personal MCP servers")).toBeInTheDocument();
    expect(screen.getByText("Personal servers belong to a signed-in account.")).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-new")).toBeNull();
    expect(screen.queryByTestId("mcp-new-yours")).toBeNull();
    expect(screen.queryByRole("button", { name: /New personal server/i })).toBeNull();
  });

  it("lets an admin open Global, and New server follows the open tab", async () => {
    listMcpServers.mockResolvedValue({
      servers: [server(), server({ name: "notion", owner: "ada@acme.com" })],
      maxPerPlaybook: 8,
    });
    mount(person("admin"));
    expect(await screen.findByTestId("mcp-yours")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Yours/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("mcp-global")).toBeNull();
    expect(screen.getByTestId("mcp-new-yours")).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-new")).toBeNull();
    expect(within(screen.getByTestId("mcp-yours")).getByRole("button", { name: "View details" })).toBeInTheDocument();
    expect(within(screen.getByTestId("mcp-yours")).queryByTestId("mcp-fallback")).toBeNull();

    await userEvent.click(screen.getByRole("tab", { name: /^Global/ }));
    const company = screen.getByTestId("mcp-global");
    expect(within(company).getByRole("button", { name: "View details" })).toBeInTheDocument();
    expect(within(company).getByText("linear")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-new")).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-new-yours")).toBeNull();
    expect(screen.queryByRole("button", { name: /another person/i })).toBeNull();
  });

  it("keeps both tabs when an admin has no servers yet", async () => {
    mount(person("admin"));
    expect(await screen.findByRole("tab", { name: /^Yours/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Global/ })).toBeInTheDocument();
    expect(screen.getByText("No personal MCP servers")).toBeInTheDocument();
    expect(screen.queryByText("None yet.")).toBeNull();
    expect(screen.getByTestId("mcp-new-yours")).toBeInTheDocument();
  });

  it("lets an admin share a global server when someone has none", async () => {
    listMcpServers.mockResolvedValue({
      servers: [server(), server({ name: "notion", owner: "ada@acme.com" })],
      maxPerPlaybook: 8,
    });
    updateMcpServer.mockResolvedValue({ server: server({ fallback: true }) });
    mount(person("admin"));
    await userEvent.click(await screen.findByRole("tab", { name: /^Global/ }));
    const company = screen.getByTestId("mcp-global");
    expect(within(company).getByTestId("mcp-fallback")).toBeInTheDocument();
    await userEvent.click(within(company).getByTestId("mcp-fallback"));
    await waitFor(() =>
      expect(updateMcpServer).toHaveBeenCalledWith(
        expect.objectContaining({
          forBot: true,
          server: expect.objectContaining({ name: "linear", enabled: true, fallback: true }),
        }),
      ),
    );
  });

  // The row used to stay on the old value, faded, until the list reloaded. The switch has to
  // move on the click, while this request is still unresolved.
  it("paints the fallback switch on the click and keeps the row while the save is in flight", async () => {
    listMcpServers.mockResolvedValue({
      servers: [server(), server({ name: "notion", owner: "ada@acme.com" })],
      maxPerPlaybook: 8,
    });
    let resolveUpdate: (value: unknown) => void = () => {};
    updateMcpServer.mockReturnValue(
      new Promise((resolve) => {
        resolveUpdate = resolve;
      }),
    );
    mount(person("admin"));
    await userEvent.click(await screen.findByRole("tab", { name: /^Global/ }));
    const company = screen.getByTestId("mcp-global");
    expect(within(company).getByTestId("mcp-fallback")).toHaveAttribute("data-state", "unchecked");

    await userEvent.click(within(company).getByTestId("mcp-fallback"));

    const painted = within(company).getByTestId("mcp-fallback");
    expect(painted).toHaveAttribute("data-state", "checked");
    expect(painted).toBeEnabled();
    expect(within(company).getByRole("switch", { name: "linear is enabled" })).toBeEnabled();
    expect(within(company).getByText("linear")).toBeInTheDocument();
    expect(within(company).getByText("https://mcp.linear.app/mcp")).toBeInTheDocument();
    expect(screen.queryByText("No global MCP servers")).toBeNull();

    resolveUpdate({ server: server({ fallback: true }) });
    expect(
      await screen.findByText(/is shared when someone has no server of this name/),
    ).toBeInTheDocument();
  });

  it("opens on adding a personal Linear server when sent with ?add=linear", async () => {
    listMcpServers.mockResolvedValue({ servers: [], maxPerPlaybook: 8 });
    createMcpServer.mockResolvedValue({ server: server({ owner: "ada@acme.com" }) });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <ViewerContext.Provider value={person("member")}>
        <QueryClientProvider client={qc}>
          <ToastHost>
            <MemoryRouter initialEntries={["/agent/mcp?add=linear"]}>
              <McpPanel />
            </MemoryRouter>
          </ToastHost>
        </QueryClientProvider>
      </ViewerContext.Provider>,
    );
    expect(await screen.findByRole("heading", { name: "Add Linear" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("linear");
    expect(screen.getByLabelText("Endpoint")).toHaveValue("https://mcp.linear.app/mcp");
    await userEvent.click(screen.getByLabelText(/Not now/));
    await userEvent.click(screen.getByTestId("mcp-save"));
    await waitFor(() => expect(createMcpServer).toHaveBeenCalled());
    const [req] = createMcpServer.mock.calls[0] as [{ server: { name: string }; forBot: boolean }];
    expect(req.server.name).toBe("linear");
    expect(req.forBot).toBe(false);
  });

  it("ignores ?add= for the local token, which has no servers of its own", async () => {
    listMcpServers.mockResolvedValue({ servers: [], maxPerPlaybook: 8 });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <ViewerContext.Provider value={localToken()}>
        <QueryClientProvider client={qc}>
          <ToastHost>
            <MemoryRouter initialEntries={["/agent/mcp?add=linear"]}>
              <McpPanel />
            </MemoryRouter>
          </ToastHost>
        </QueryClientProvider>
      </ViewerContext.Provider>,
    );
    await waitFor(() => expect(listMcpServers).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "Add Linear" })).not.toBeInTheDocument();
  });
});
