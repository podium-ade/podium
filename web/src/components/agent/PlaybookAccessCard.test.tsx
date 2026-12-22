import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { RoleAdmin, RoleMember } from "../../lib/rbac";
import { ToastHost } from "../Toast";
import { PlaybookAccessCard } from "./PlaybookAccessCard";

const listPlaybookAccess = vi.fn();
const setPlaybookAccess = vi.fn();
const setPlaybookOutsiders = vi.fn();

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    users: {
      listPlaybookAccess: (...a: unknown[]) => listPlaybookAccess(...a),
      setPlaybookAccess: (...a: unknown[]) => setPlaybookAccess(...a),
      setPlaybookOutsiders: (...a: unknown[]) => setPlaybookOutsiders(...a),
      listServiceAccounts: () =>
        Promise.resolve({ accounts: [{ login: "service:ops-bot", name: "ops-bot", owner: "maya@acme.com" }] }),
      listRoles: () =>
        Promise.resolve({
          roles: [
            { id: RoleMember, name: "Member", builtin: true, memberCount: 9, permissions: {} },
            { id: "role_ops", name: "Ops", builtin: false, memberCount: 5, permissions: {} },
            { id: "role_eng", name: "Engineering", builtin: false, memberCount: 14, permissions: {} },
          ],
          areas: [],
        }),
    },
  };
});

const admin: Viewer = {
  login: "lena@acme.com",
  displayName: "Lena",
  kind: IdentityKind.USER,
  agentEnabled: true,
  serverVersion: "dev",
  roles: [RoleAdmin],
  claimed: true,
  hostedDomain: "acme.com",
  canClaim: false,
  googleAuthEnabled: true,
  claimDomain: "acme.com",
  pictureUrl: "",
};

function mount(who: Viewer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <ViewerContext value={who}>
          <MemoryRouter>
            <PlaybookAccessCard playbook="incident-triage" />
          </MemoryRouter>
        </ViewerContext>
      </ToastHost>
    </QueryClientProvider>,
  );
}

describe("PlaybookAccessCard", () => {
  beforeEach(() => {
    listPlaybookAccess.mockReset().mockResolvedValue({ access: [] });
    setPlaybookAccess.mockReset().mockResolvedValue({ access: {} });
    setPlaybookOutsiders.mockReset().mockResolvedValue({ access: {} });
  });

  it("lets people outside Podium run it as a service account an admin picks", async () => {
    mount(admin);
    const save = await screen.findByRole("button", { name: "Save for people outside Podium" });
    expect(screen.getByRole("radio", { name: /As your identity settings say/ })).toBeChecked();
    expect(save).toBeDisabled();

    await userEvent.click(screen.getByRole("radio", { name: /Yes, as a service account/ }));
    expect(save).toBeDisabled();
    await userEvent.click(await screen.findByRole("combobox", { name: "Service account it runs as" }));
    await userEvent.click(await screen.findByRole("option", { name: "ops-bot" }));
    await userEvent.click(save);
    await waitFor(() =>
      expect(setPlaybookOutsiders).toHaveBeenCalledWith({
        playbook: "incident-triage",
        outsiders: "service",
        runAs: "service:ops-bot",
      }),
    );
  });

  it("drops the service account when the rule no longer runs as one", async () => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "incident-triage", restricted: true, grants: {}, outsiders: "service", runAs: "service:ops-bot" }],
    });
    mount(admin);
    await userEvent.click(await screen.findByRole("radio", { name: /^Never/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save for people outside Podium" }));
    await waitFor(() =>
      expect(setPlaybookOutsiders).toHaveBeenCalledWith({ playbook: "incident-triage", outsiders: "refuse", runAs: "" }),
    );
  });

  it("keeps unsaved role edits when the outsiders' part is saved", async () => {
    setPlaybookOutsiders.mockImplementation(async () => {
      listPlaybookAccess.mockResolvedValue({
        access: [{ playbook: "incident-triage", restricted: false, grants: {}, outsiders: "podium", runAs: "" }],
      });
      return { access: {} };
    });
    mount(admin);
    await userEvent.click(await screen.findByRole("radio", { name: /Only these roles/ }));
    await userEvent.click(within(await screen.findByLabelText("Ops access to /incident-triage")).getByRole("radio", { name: "Use" }));
    await userEvent.click(screen.getByRole("radio", { name: /Yes, as the organization/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save for people outside Podium" }));
    await waitFor(() => expect(listPlaybookAccess).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save for people outside Podium" })).toBeDisabled());
    expect(screen.getByRole("radio", { name: /Only these roles/ })).toBeChecked();
    expect(screen.getByText("Restricted to 1 role")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save access" })).toBeEnabled();
  });

  it.each([RoleAdmin, RoleMember])("says a deleted service account leaves it refusing outsiders, to a %s", async (role) => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "incident-triage", restricted: false, grants: {}, outsiders: "service", runAs: "" }],
    });
    mount({ ...admin, roles: [role] });
    expect(await screen.findByText("The service account it ran as was deleted")).toBeInTheDocument();
  });

  it("shows a member the rule without letting them change it", async () => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "incident-triage", restricted: false, grants: {}, outsiders: "service", runAs: "service:ops-bot" }],
    });
    mount({ ...admin, roles: [RoleMember] });
    expect(await screen.findByText("Runs as ops-bot.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save for people outside Podium" })).not.toBeInTheDocument();
  });

  it("keeps an open playbook to the roles an admin picks", async () => {
    mount(admin);
    expect(await screen.findByText("Open to everybody")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: /Only these roles/ }));
    await userEvent.click(within(await screen.findByLabelText("Ops access to /incident-triage")).getByRole("radio", { name: "Use" }));
    await userEvent.click(
      within(screen.getByLabelText("Engineering access to /incident-triage")).getByRole("radio", { name: "Use and edit" }),
    );
    expect(screen.getByText("Restricted to 2 roles")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save access" }));
    await waitFor(() =>
      expect(setPlaybookAccess).toHaveBeenCalledWith({
        access: { playbook: "incident-triage", restricted: true, grants: { role_eng: "edit", role_ops: "use" } },
      }),
    );
  });

  it("shows a member who can run it, and lets only admins change it", async () => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "incident-triage", restricted: true, grants: { role_ops: "use" } }],
    });
    mount({ ...admin, roles: [RoleMember], permissions: { members: "view" } });
    expect(await screen.findByText("Restricted to 1 role")).toBeInTheDocument();
    expect(screen.getByText("Admins and owners change this.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save access" })).toBeNull();
    expect(screen.getByRole("radio", { name: /Everyone signed in/ })).toBeDisabled();
  });
});
