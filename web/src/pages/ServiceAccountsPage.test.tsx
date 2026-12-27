import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useParams } from "react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { SecretScope } from "../gen/podium/v1/secret_pb";
import { ViewerContext, type Viewer } from "../lib/identity";
import { RoleAdmin, RoleMember, RoleOwner } from "../lib/rbac";
import { ToastHost } from "../components/Toast";
import { ServiceAccountPage } from "./ServiceAccountPage";
import { ServiceAccountsPage } from "./ServiceAccountsPage";

const listServiceAccounts = vi.fn();
const createServiceAccount = vi.fn();
const updateServiceAccount = vi.fn();
const deleteServiceAccount = vi.fn();
const setUserCustomRoles = vi.fn();
const getGitHubAccount = vi.fn();
const listMcpServers = vi.fn();
const createMcpServer = vi.fn();
const deleteMcpServer = vi.fn();
const disconnectGitHubAccount = vi.fn();
const listSecrets = vi.fn();
const setMcpServerToken = vi.fn();
const startMcpOAuth = vi.fn();
const setSecret = vi.fn();
const deleteSecret = vi.fn();
const getProfile = vi.fn();
const disconnect = vi.fn();

vi.mock("../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../lib/client")>("../lib/client");
  return {
    ...actual,
    users: {
      listServiceAccounts: (...a: unknown[]) => listServiceAccounts(...a),
      createServiceAccount: (...a: unknown[]) => createServiceAccount(...a),
      updateServiceAccount: (...a: unknown[]) => updateServiceAccount(...a),
      deleteServiceAccount: (...a: unknown[]) => deleteServiceAccount(...a),
      setUserCustomRoles: (...a: unknown[]) => setUserCustomRoles(...a),
      listPlaybookAccess: () =>
        Promise.resolve({
          access: [
            { playbook: "incident-triage", restricted: true, grants: {}, outsiders: "service", runAs: "service:ops-bot" },
            { playbook: "billing", restricted: true, grants: {}, outsiders: "service", runAs: "service:eng-bot" },
            { playbook: "notes", restricted: false, grants: {}, outsiders: "refuse", runAs: "" },
          ],
        }),
      listUsers: () =>
        Promise.resolve({
          users: [
            { login: "maya@acme.com", displayName: "Maya Reyes", roles: [RoleMember] },
            { login: "rosa@acme.com", displayName: "Rosa", roles: [RoleOwner] },
          ],
        }),
      listRoles: () =>
        Promise.resolve({
          roles: [
            { id: RoleOwner, name: "Owner", builtin: true, permissions: {} },
            { id: "role_ops", name: "Ops", description: "Incidents", builtin: false, permissions: { tasks: "view", issues: "edit" } },
            { id: "role_eng", name: "Engineering", description: "", builtin: false, permissions: {} },
          ],
        }),
    },
    agent: {
      getGitHubAccount: (...a: unknown[]) => getGitHubAccount(...a),
      listMcpServers: (...a: unknown[]) => listMcpServers(...a),
      createMcpServer: (...a: unknown[]) => createMcpServer(...a),
      deleteMcpServer: (...a: unknown[]) => deleteMcpServer(...a),
      disconnectGitHubAccount: (...a: unknown[]) => disconnectGitHubAccount(...a),
      setMcpServerToken: (...a: unknown[]) => setMcpServerToken(...a),
      startMcpOAuth: (...a: unknown[]) => startMcpOAuth(...a),
      startGitHubOAuth: vi.fn(),
      getProfile: (...a: unknown[]) => getProfile(...a),
    },
    secrets: {
      listSecrets: (...a: unknown[]) => listSecrets(...a),
      setSecret: (...a: unknown[]) => setSecret(...a),
      deleteSecret: (...a: unknown[]) => deleteSecret(...a),
    },
  };
});

const viewer = (login: string, role: string): Viewer => ({
  login,
  displayName: login,
  kind: IdentityKind.USER,
  agentEnabled: true,
  serverVersion: "dev",
  roles: [role],
  claimed: true,
  hostedDomain: "acme.com",
  canClaim: false,
  googleAuthEnabled: true,
  claimDomain: "acme.com",
  pictureUrl: "",
});

const opsBot = {
  login: "service:ops-bot",
  name: "ops-bot",
  description: "Incident triage",
  customRoleIds: ["role_ops"],
  createdBy: "rosa@acme.com",
  manageable: true,
};

function AccountAt() {
  const { name = "", tab = "overview" } = useParams();
  return <ServiceAccountPage name={name} tab={tab} />;
}

function mount(who: Viewer, path = "/org/settings/service-accounts") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <ViewerContext value={who}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              {/* As OrgSettingsPage routes them: the list, and one account as a page of its own. */}
              <Route path="/org/settings/service-accounts/:name/:tab?" element={<AccountAt />} />
              <Route path="/org/*" element={<ServiceAccountsPage />} />
            </Routes>
          </MemoryRouter>
        </ViewerContext>
      </ToastHost>
    </QueryClientProvider>,
  );
}

const page = (tab = "") => `/org/settings/service-accounts/ops-bot${tab ? `/${tab}` : ""}`;

beforeEach(() => {
  vi.clearAllMocks();
  listServiceAccounts.mockResolvedValue({ accounts: [opsBot] });
  getGitHubAccount.mockResolvedValue({ account: { available: true, connected: true, githubLogin: "acme-ops-bot" } });
  listMcpServers.mockResolvedValue({
    servers: [
      { name: "linear", url: "https://mcp.linear.app/mcp", description: "Issues", config: "", owner: "", enabled: true, fallback: true, playbooks: [] },
      { name: "sentry", url: "https://mcp.sentry.dev/mcp", description: "", config: "", owner: "", enabled: true, fallback: false, playbooks: [] },
      { name: "notion", url: "https://mcp.notion.com/mcp", description: "", config: "", owner: "", enabled: true, fallback: true, playbooks: [] },
      { name: "linear", url: "https://mcp.linear.app/mcp", owner: "service:ops-bot", enabled: true, tokenSet: true, tokenHint: "ab12", playbooks: ["incident-triage"] },
    ],
  });
  listSecrets.mockResolvedValue({
    secrets: [
      { name: "PAGERDUTY_KEY", scope: SecretScope.PERSONAL, owner: "service:ops-bot", version: 2 },
      { name: "github.token", scope: SecretScope.PERSONAL, owner: "service:ops-bot", version: 1 },
      { name: "COMPANY_KEY", scope: SecretScope.GLOBAL, owner: "", version: 1 },
    ],
  });
  getProfile.mockResolvedValue({
    playbooks: [
      {
        name: "incident-triage",
        mcpServers: ["linear", "sentry", "notion"],
        userSecrets: [{ name: "PAGERDUTY_KEY" }, { name: "PAGERDUTY_SERVICE_ID" }],
      },
    ],
  });
  disconnect.mockResolvedValue({});
});

describe("ServiceAccountsPage", () => {
  it("lists each account with its roles, connections and whether it is set up", async () => {
    mount(viewer("rosa@acme.com", RoleOwner));
    const row = (await screen.findByRole("link", { name: "ops-bot" })).closest("tr")!;
    expect(within(row).getByText("Incident triage")).toBeInTheDocument();
    expect(within(row).getByText("Ops")).toBeInTheDocument();
    expect(await within(row).findByText("GitHub: @acme-ops-bot")).toBeInTheDocument();
    expect(within(row).getByText("linear")).toBeInTheDocument();
    expect(within(row).getByText("incident-triage")).toBeInTheDocument();
    // sentry isn't shared and PAGERDUTY_SERVICE_ID isn't set.
    expect(await within(row).findByText("2 missing")).toBeInTheDocument();
    expect(within(row).getByRole("link", { name: "ops-bot" })).toHaveAttribute("href", page());
  });

  it("opens an account from anywhere on its row", async () => {
    mount(viewer("rosa@acme.com", RoleOwner));
    const row = (await screen.findByRole("link", { name: "ops-bot" })).closest("tr")!;
    await userEvent.click(within(row).getByText("Incident triage"));
    expect(await screen.findByRole("heading", { level: 2, name: "ops-bot" })).toBeInTheDocument();
  });

  it("edits what it's for in a dialog, its name shown but fixed", async () => {
    updateServiceAccount.mockResolvedValue({ account: { ...opsBot, description: "Triage for #ops" } });
    mount(viewer("rosa@acme.com", RoleOwner), page());
    await userEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit ops-bot" });
    expect(within(dialog).getByLabelText("Name")).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.clear(within(dialog).getByLabelText("What it’s for"));
    await userEvent.type(within(dialog).getByLabelText("What it’s for"), "Triage for #ops");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateServiceAccount).toHaveBeenCalledWith({ login: "service:ops-bot", description: "Triage for #ops" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("lets a member see the accounts but not add or manage them", async () => {
    listServiceAccounts.mockResolvedValue({ accounts: [{ ...opsBot, manageable: false }] });
    mount(viewer("maya@acme.com", RoleMember));
    const row = (await screen.findByRole("link", { name: "ops-bot" })).closest("tr")!;
    // Its connections and whether it is set up are credentials' business: shown to admins.
    expect(within(row).getAllByText("Shown to admins")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Add a service account/ })).toBeNull();
    expect(getGitHubAccount).not.toHaveBeenCalled();
  });

  it("creates one with its roles in one step, then opens its page", async () => {
    createServiceAccount.mockResolvedValue({ account: { ...opsBot, name: "ci-bot", login: "service:ci-bot", customRoleIds: [] } });
    setUserCustomRoles.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleOwner));
    await userEvent.click(await screen.findByRole("button", { name: /Add a service account/ }));
    const dialog = screen.getByRole("dialog");
    const name = within(dialog).getByLabelText("Name");
    await userEvent.type(name, "9bot");
    expect(within(dialog).getByText("Start it with a lowercase letter.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Create" })).toBeDisabled();
    await userEvent.clear(name);
    await userEvent.type(name, "ops-bot");
    expect(within(dialog).getByText("There is already a service account named ops-bot.")).toBeInTheDocument();
    await userEvent.clear(name);
    await userEvent.type(name, "CI-Bot");
    expect(within(dialog).getByText("service:ci-bot")).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("What it’s for"), "Runs CI");
    // Each role says what it gives.
    expect(within(dialog).getByText("Edits Issues · Views Tasks")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByLabelText(/Ops/));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create ci-bot" }));
    await waitFor(() => expect(createServiceAccount).toHaveBeenCalledWith({ name: "ci-bot", description: "Runs CI" }));
    expect(setUserCustomRoles).toHaveBeenCalledWith({ login: "service:ci-bot", roleIds: ["role_ops"] });
    expect(await screen.findByText("There is no service account named ci-bot")).toBeInTheDocument();
  });

  it("says when the account was made but its roles were not", async () => {
    createServiceAccount.mockResolvedValue({ account: { ...opsBot, name: "ci-bot", login: "service:ci-bot", customRoleIds: [] } });
    setUserCustomRoles.mockRejectedValue(new Error("denied"));
    mount(viewer("rosa@acme.com", RoleOwner));
    await userEvent.click(await screen.findByRole("button", { name: /Add a service account/ }));
    const dialog = screen.getByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Name"), "ci-bot");
    await userEvent.click(within(dialog).getByLabelText(/Ops/));
    await userEvent.click(within(dialog).getByRole("button", { name: "Create ci-bot" }));
    expect(await screen.findByText(/ci-bot was added, but its roles were not saved: denied/)).toBeInTheDocument();
  });

  it("an admin who isn't an owner creates one without roles", async () => {
    mount(viewer("lena@acme.com", RoleAdmin));
    await userEvent.click(await screen.findByRole("button", { name: /Add a service account/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/Owners give it roles, on its page/)).toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
  });

  it("checks what each playbook that runs as it asks of it", async () => {
    mount(viewer("rosa@acme.com", RoleOwner), page());
    const card = (await screen.findByRole("heading", { name: "Ready for its playbooks?" })).closest("section")!;
    expect(await within(card).findByText("Its own, with a token ···ab12.")).toBeInTheDocument();
    expect(within(card).getByText(/The organization's isn't shared with those who have none/)).toBeInTheDocument();
    expect(within(card).getByText("The organization's, shared with whoever has none of their own.")).toBeInTheDocument();
    expect(within(card).getByText("Not set, so its turns fail before they start.")).toBeInTheDocument();
    expect(within(card).getByText("2 missing")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Add value" })).toHaveAttribute("href", `${page("secrets")}?add=PAGERDUTY_SERVICE_ID`);
    expect(within(card).getByRole("link", { name: "Connect" })).toHaveAttribute("href", page("connections"));
    expect(screen.getByText("2 things missing")).toBeInTheDocument();
  });

  it("lets an owner change its roles, and only save what changed", async () => {
    setUserCustomRoles.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleOwner), page("roles"));
    const save = await screen.findByRole("button", { name: "Save roles" });
    expect(save).toBeDisabled();
    await userEvent.click(screen.getByLabelText(/Engineering/));
    await userEvent.click(save);
    await waitFor(() =>
      expect(setUserCustomRoles).toHaveBeenCalledWith({ login: "service:ops-bot", roleIds: ["role_ops", "role_eng"] }),
    );
  });

  it("shows an admin its roles read-only", async () => {
    mount(viewer("lena@acme.com", RoleAdmin), page("roles"));
    expect(await screen.findByText(/Owners change them/)).toBeInTheDocument();
    expect(await screen.findByLabelText(/Ops/)).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save roles" })).toBeNull();
  });

  it("lists its own MCP servers like a person's, and the organization's it can or can't use", async () => {
    mount(viewer("rosa@acme.com", RoleOwner), page("connections"));
    const card = (await screen.findByRole("heading", { name: "MCP servers" })).closest("section")!;
    expect(await within(card).findByText("Its own · 1")).toBeInTheDocument();
    // Its own linear is a full row, with the same details a person's has.
    expect(within(card).getByRole("button", { name: "linear" })).toBeInTheDocument();
    expect(within(card).getByText("ops-bot uses its own linear instead.")).toBeInTheDocument();
    expect(within(card).getByText(/gets no sentry until it has its own/)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Connect its own/ })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Use its own credential/ })).toBeInTheDocument();
  });

  it("connects any server for it through the same picker a person uses", async () => {
    createMcpServer.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleOwner), page("connections"));
    await userEvent.click(await screen.findByRole("button", { name: /Connect MCP/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("For ops-bot")).toBeInTheDocument();
    await userEvent.click(within(dialog).getByTestId("mcp-preset-custom"));
    await userEvent.type(within(dialog).getByLabelText(/Name/), "internal");
    await userEvent.type(within(dialog).getByLabelText(/Endpoint/), "https://mcp.example.com/mcp");
    // A key made for it is what a service account usually gets.
    expect(within(dialog).getByRole("radio", { name: /Paste a token/ })).toBeChecked();
    await userEvent.type(within(dialog).getByLabelText(/^Token/), "tok-1");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add server" }));
    await waitFor(() =>
      expect(createMcpServer).toHaveBeenCalledWith(
        expect.objectContaining({
          forBot: false,
          forLogin: "service:ops-bot",
          token: "tok-1",
          server: expect.objectContaining({ name: "internal", url: "https://mcp.example.com/mcp" }),
        }),
      ),
    );
  });

  it("gives it its own credential for one of the organization's servers", async () => {
    createMcpServer.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleOwner), page("connections"));
    const card = (await screen.findByRole("heading", { name: "MCP servers" })).closest("section")!;
    await userEvent.click(await within(card).findByRole("button", { name: /Connect its own/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText(/Name/)).toHaveValue("sentry");
    expect(within(dialog).getByLabelText(/Endpoint/)).toHaveValue("https://mcp.sentry.dev/mcp");
    expect(within(dialog).getByText(/The organization has one of this name. ops-bot uses this one instead./)).toBeInTheDocument();
  });

  it("asks for the secrets its playbooks need, and keeps connection credentials out", async () => {
    setSecret.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleOwner), `${page("secrets")}?add=PAGERDUTY_SERVICE_ID`);
    const card = (await screen.findByRole("heading", { name: "Secrets" })).closest("section")!;
    expect(await within(card).findByText("Its playbooks need · 1 missing")).toBeInTheDocument();
    expect(within(card).getByText("PAGERDUTY_KEY")).toBeInTheDocument();
    expect(within(card).queryByText("github.token")).toBeNull();
    expect(within(card).queryByText("COMPANY_KEY")).toBeNull();
    // The link from the overview opens the missing one's form.
    const form = within(card).getByRole("form", { name: /Add a secret for ops-bot/ });
    expect(within(form).getByLabelText("Name")).toHaveValue("PAGERDUTY_SERVICE_ID");
    await userEvent.type(within(form).getByLabelText("Value"), "P123");
    await userEvent.click(within(form).getByRole("button", { name: "Save secret" }));
    await waitFor(() =>
      expect(setSecret).toHaveBeenCalledWith({
        name: "PAGERDUTY_SERVICE_ID",
        value: new TextEncoder().encode("P123"),
        scope: SecretScope.PERSONAL,
        owner: "service:ops-bot",
      }),
    );
  });

  it("warns before deleting a secret a playbook asks for", async () => {
    deleteSecret.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleOwner), page("secrets"));
    await userEvent.click(await screen.findByRole("button", { name: "Delete PAGERDUTY_KEY" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/\/incident-triage asks for it/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete PAGERDUTY_KEY" }));
    await waitFor(() =>
      expect(deleteSecret).toHaveBeenCalledWith({ name: "PAGERDUTY_KEY", scope: SecretScope.PERSONAL, owner: "service:ops-bot" }),
    );
  });

  it("deletes it only once its name is typed, its connections first", async () => {
    const order: string[] = [];
    deleteMcpServer.mockImplementation(async () => void order.push("mcp"));
    disconnectGitHubAccount.mockImplementation(async () => void order.push("github"));
    deleteServiceAccount.mockImplementation(async () => void order.push("account"));
    mount(viewer("rosa@acme.com", RoleOwner), page());
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/\/incident-triage runs as it/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole("button", { name: "Delete ops-bot" });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/to confirm/), "ops-bot");
    await userEvent.click(confirm);
    await waitFor(() => expect(order).toEqual(["mcp", "github", "account"]));
    expect(deleteMcpServer).toHaveBeenCalledWith({ name: "linear", forLogin: "service:ops-bot" });
  });

  it("keeps the account when a connection can't be removed, and says so", async () => {
    deleteMcpServer.mockRejectedValue(new Error("conductor unreachable"));
    mount(viewer("rosa@acme.com", RoleOwner), page());
    await userEvent.click(await screen.findByRole("button", { name: "Delete…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/to confirm/), "ops-bot");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete ops-bot" }));
    expect(await within(dialog).findByText("ops-bot was not deleted")).toBeInTheDocument();
    expect(deleteServiceAccount).not.toHaveBeenCalled();
  });

  it("says when there is no account of that name", async () => {
    mount(viewer("rosa@acme.com", RoleOwner), "/org/settings/service-accounts/nobody");
    expect(await screen.findByText("There is no service account named nobody")).toBeInTheDocument();
  });
});
