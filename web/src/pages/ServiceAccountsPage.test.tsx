import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { SecretScope } from "../gen/podium/v1/secret_pb";
import { ViewerContext, type Viewer } from "../lib/identity";
import { RoleAdmin, RoleMember, RoleOwner } from "../lib/rbac";
import { ToastHost } from "../components/Toast";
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
            { id: "role_ops", name: "Ops", description: "Incidents", builtin: false, permissions: {} },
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
    },
    secrets: {
      listSecrets: (...a: unknown[]) => listSecrets(...a),
      setSecret: (...a: unknown[]) => setSecret(...a),
      deleteSecret: vi.fn(),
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

function mount(who: Viewer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <ViewerContext value={who}>
          <ServiceAccountsPage />
        </ViewerContext>
      </ToastHost>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  listServiceAccounts.mockResolvedValue({ accounts: [opsBot] });
  getGitHubAccount.mockResolvedValue({ account: { available: true, connected: true, githubLogin: "acme-ops-bot" } });
  listMcpServers.mockResolvedValue({
    servers: [
      { name: "linear", url: "https://mcp.linear.app/mcp", description: "Issues", config: "", owner: "" },
      { name: "sentry", url: "https://mcp.sentry.dev/mcp", description: "", config: "", owner: "" },
      { name: "linear", url: "https://mcp.linear.app/mcp", owner: "service:ops-bot", tokenSet: true, tokenHint: "ab12" },
    ],
  });
  listSecrets.mockResolvedValue({
    secrets: [
      { name: "PAGERDUTY_KEY", scope: SecretScope.PERSONAL, owner: "service:ops-bot", version: 2 },
      { name: "github.token", scope: SecretScope.PERSONAL, owner: "service:ops-bot", version: 1 },
      { name: "COMPANY_KEY", scope: SecretScope.GLOBAL, owner: "", version: 1 },
    ],
  });
});

describe("ServiceAccountsPage", () => {
  it("lists each account with its roles and what it has connected", async () => {
    mount(viewer("rosa@acme.com", RoleOwner));
    const row = (await screen.findByText("ops-bot")).closest("tr")!;
    expect(within(row).getByText("Incident triage")).toBeInTheDocument();
    expect(within(row).getByText("Ops")).toBeInTheDocument();
    expect(await within(row).findByText("GitHub: @acme-ops-bot")).toBeInTheDocument();
    expect(await within(row).findByText("linear")).toBeInTheDocument();
    expect(within(row).queryByText(/Owned by/)).not.toBeInTheDocument();
    expect(getGitHubAccount).toHaveBeenCalledWith({ forLogin: "service:ops-bot" });
    expect(await within(row).findByText("incident-triage")).toBeInTheDocument();
    expect(within(row).queryByText("billing")).not.toBeInTheDocument();
  });

  it("lets a member see the accounts but not manage them", async () => {
    listServiceAccounts.mockResolvedValue({ accounts: [{ ...opsBot, manageable: false }] });
    mount(viewer("bob@acme.com", RoleMember));
    expect(await screen.findByText("Shown to admins")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage ops-bot" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add a service account/ })).not.toBeInTheDocument();
    expect(getGitHubAccount).not.toHaveBeenCalled();
  });

  it("adds one with a lowercase handle, and no owner to pick", async () => {
    createServiceAccount.mockResolvedValue({ account: { ...opsBot, login: "service:eng-bot", name: "eng-bot" } });
    mount(viewer("rosa@acme.com", RoleOwner));
    await userEvent.click(await screen.findByRole("button", { name: /Add a service account/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText("Owner")).not.toBeInTheDocument();
    const add = within(dialog).getByRole("button", { name: "Add service account" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "e");
    expect(add).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText("Name"), "ng-bot");
    expect(add).toBeEnabled();
    await userEvent.click(add);
    await waitFor(() => expect(createServiceAccount).toHaveBeenCalledWith({ name: "eng-bot", description: "" }));
  });

  it("connects one of the organization's servers with a token", async () => {
    createMcpServer.mockResolvedValue({});
    mount(viewer("lena@acme.com", RoleAdmin));
    await userEvent.click(await screen.findByRole("button", { name: "Manage ops-bot" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(/Connected \(…ab12\)/)).toBeInTheDocument();

    const sentry = within(dialog).getByText("sentry").closest("li")!;
    expect(within(sentry).getByText(/The organization's · not connected/)).toBeInTheDocument();
    await userEvent.click(within(sentry).getByRole("button", { name: "Use a token" }));
    await userEvent.type(within(sentry).getByLabelText("sentry token for ops-bot"), "sntrys_123");
    await userEvent.click(within(sentry).getByRole("button", { name: "Save token" }));
    await waitFor(() =>
      expect(createMcpServer).toHaveBeenCalledWith({
        server: { name: "sentry", url: "https://mcp.sentry.dev/mcp", description: "", config: "", enabled: true },
        token: "sntrys_123",
        forLogin: "service:ops-bot",
      }),
    );
  });

  it("adds any server of its own, with a token or a sign-in", async () => {
    createMcpServer.mockResolvedValue({});
    startMcpOAuth.mockResolvedValue({ flowId: "f1", state: "s1", issuer: "https://auth.example", authorizeUrl: "about:blank" });
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, origin: "http://localhost" });
    mount(viewer("lena@acme.com", RoleAdmin));
    await userEvent.click(await screen.findByRole("button", { name: "Manage ops-bot" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(await within(dialog).findByRole("button", { name: "Add a server" }));
    const form = within(within(dialog).getByRole("group", { name: "Add a server for ops-bot" }));

    await userEvent.type(form.getByLabelText("Name"), "linear");
    expect(form.getByText("That name is already in the list.")).toBeInTheDocument();
    await userEvent.clear(form.getByLabelText("Name"));
    await userEvent.type(form.getByLabelText("Name"), "pagerduty");
    await userEvent.type(form.getByLabelText("Address"), "https://mcp.pagerduty.com/mcp");
    await userEvent.click(form.getByRole("button", { name: "Add and sign in" }));
    await waitFor(() => expect(startMcpOAuth).toHaveBeenCalled());
    expect(createMcpServer).toHaveBeenCalledWith({
      server: { name: "pagerduty", url: "https://mcp.pagerduty.com/mcp", description: "", config: "", enabled: true },
      forLogin: "service:ops-bot",
    });
    expect(startMcpOAuth).toHaveBeenCalledWith(expect.objectContaining({ name: "pagerduty", forLogin: "service:ops-bot" }));
    expect(JSON.parse(sessionStorage.getItem("podium.mcp.oauth.pending") ?? "{}")).toMatchObject({
      flowId: "f1",
      returnTo: "/org/settings/service-accounts",
    });
    await waitFor(() => expect(assign).toHaveBeenCalledWith("about:blank"));
    vi.unstubAllGlobals();
  });

  it("keeps secrets for it, apart from what its connections hold", async () => {
    setSecret.mockResolvedValue({});
    mount(viewer("lena@acme.com", RoleAdmin));
    await userEvent.click(await screen.findByRole("button", { name: "Manage ops-bot" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("PAGERDUTY_KEY")).toBeInTheDocument();
    expect(within(dialog).queryByText("github.token")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("COMPANY_KEY")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Save roles" })).not.toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText("Name"), "STATUSPAGE_KEY");
    await userEvent.type(within(dialog).getByLabelText("Value"), "s3cret");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save secret" }));
    await waitFor(() => expect(setSecret).toHaveBeenCalled());
    const req = setSecret.mock.calls[0]![0] as { name: string; owner: string; scope: SecretScope; value: Uint8Array };
    expect(req.name).toBe("STATUSPAGE_KEY");
    expect(req.owner).toBe("service:ops-bot");
    expect(req.scope).toBe(SecretScope.PERSONAL);
    expect(new TextDecoder().decode(req.value)).toBe("s3cret");
  });

  it("lets an owner give it roles", async () => {
    setUserCustomRoles.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleOwner));
    await userEvent.click(await screen.findByRole("button", { name: "Manage ops-bot" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByLabelText("Engineering"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save roles" }));
    await waitFor(() =>
      expect(setUserCustomRoles).toHaveBeenCalledWith({ login: "service:ops-bot", roleIds: ["role_ops", "role_eng"] }),
    );
  });

  it("removes its connections before it deletes the account", async () => {
    deleteMcpServer.mockResolvedValue({});
    disconnectGitHubAccount.mockResolvedValue({});
    deleteServiceAccount.mockResolvedValue({});
    mount(viewer("rosa@acme.com", RoleAdmin));
    await userEvent.click(await screen.findByRole("button", { name: "Manage ops-bot" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete…" }));
    expect(within(dialog).getByText(/incident-triage runs as it/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete ops-bot" }));
    await waitFor(() => expect(deleteServiceAccount).toHaveBeenCalledWith({ login: "service:ops-bot" }));
    expect(deleteMcpServer).toHaveBeenCalledWith({ name: "linear", forLogin: "service:ops-bot" });
    expect(disconnectGitHubAccount).toHaveBeenCalledWith({ forLogin: "service:ops-bot" });
    expect(deleteMcpServer.mock.invocationCallOrder[0]).toBeLessThan(deleteServiceAccount.mock.invocationCallOrder[0]!);
  });
});
