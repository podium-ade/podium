import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../lib/identity";
import { RoleAdmin, RoleMember, RoleOwner } from "../lib/rbac";
import { ToastHost } from "../components/Toast";
import { MemoryRouter } from "react-router";
import { RolesPage } from "./RolesPage";

const listRoles = vi.fn();
const listUsers = vi.fn();
const createRole = vi.fn();
const updateRole = vi.fn();
const deleteRole = vi.fn();
const setUserCustomRoles = vi.fn();
const listPlaybookAccess = vi.fn();
const setPlaybookAccess = vi.fn();

vi.mock("../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../lib/client")>("../lib/client");
  return {
    ...actual,
    users: {
      listRoles: (...a: unknown[]) => listRoles(...a),
      listUsers: (...a: unknown[]) => listUsers(...a),
      createRole: (...a: unknown[]) => createRole(...a),
      updateRole: (...a: unknown[]) => updateRole(...a),
      deleteRole: (...a: unknown[]) => deleteRole(...a),
      setUserCustomRoles: (...a: unknown[]) => setUserCustomRoles(...a),
      listPlaybookAccess: (...a: unknown[]) => listPlaybookAccess(...a),
      setPlaybookAccess: (...a: unknown[]) => setPlaybookAccess(...a),
      listServiceAccounts: () =>
        Promise.resolve({
          accounts: [
            { login: "service:ops-bot", name: "ops-bot", description: "Pages ops", customRoleIds: ["role_ops"], manageable: true },
            { login: "service:ci-bot", name: "ci-bot", description: "", customRoleIds: [], manageable: true },
          ],
        }),
    },
    agent: { listPlaybooks: () => Promise.resolve({ playbooks: [{ name: "general" }, { name: "billing" }] }) },
  };
});

const owner: Viewer = {
  login: "rosa@acme.com",
  displayName: "Rosa",
  kind: IdentityKind.USER,
  agentEnabled: true,
  serverVersion: "dev",
  roles: [RoleOwner],
  claimed: true,
  hostedDomain: "acme.com",
  canClaim: false,
  googleAuthEnabled: true,
  claimDomain: "acme.com",
  pictureUrl: "",
};

const areas = [
  { area: "chat", levels: ["view", "edit"] },
  { area: "tasks", levels: ["view", "edit"] },
  { area: "compute", levels: ["view", "edit"] },
  { area: "members", levels: ["view"] },
];

const all = { chat: "edit", tasks: "edit", compute: "edit", members: "view" };
const roles = [
  { id: RoleOwner, name: "Owner", description: "", builtin: true, memberCount: 1, permissions: all },
  { id: RoleAdmin, name: "Admin", description: "", builtin: true, memberCount: 0, permissions: all },
  {
    id: RoleMember,
    name: "Member",
    description: "What everybody signed in gets, before any other role.",
    builtin: true,
    memberCount: 3,
    permissions: { chat: "edit", tasks: "view", compute: "none", members: "view" },
  },
  {
    id: "role_ops",
    name: "Ops",
    description: "Billing",
    builtin: false,
    memberCount: 1,
    serviceAccountCount: 1,
    permissions: { chat: "none", tasks: "edit", compute: "none", members: "none" },
  },
];

function mount(who: Viewer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <ViewerContext value={who}>
          <MemoryRouter>
            <RolesPage />
          </MemoryRouter>
        </ViewerContext>
      </ToastHost>
    </QueryClientProvider>,
  );
}

function access(name: string) {
  return screen.getByLabelText(`${name} access`);
}

describe("RolesPage", () => {
  beforeEach(() => {
    for (const f of [listRoles, listUsers, createRole, updateRole, deleteRole, setUserCustomRoles, listPlaybookAccess, setPlaybookAccess])
      f.mockReset();
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "billing", restricted: true, grants: { role_eng: "use" } }],
    });
    listRoles.mockResolvedValue({ roles, areas });
    listUsers.mockResolvedValue({
      users: [
        { login: "maya@acme.com", displayName: "Maya", roles: [RoleMember], customRoleIds: ["role_ops"] },
        { login: "dev@acme.com", displayName: "Dev", roles: [RoleMember], customRoleIds: [] },
      ],
    });
  });

  it("opens on Owner; Member, which everybody gets, an owner may narrow", async () => {
    mount(owner);
    expect(await screen.findByRole("heading", { name: "Owner", level: 2 })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Member/ }));
    expect(await screen.findByRole("heading", { name: "Member" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Member.*3 people/ })).toBeInTheDocument();
    // Members offers view alone: changing people and roles is the owner's.
    expect(within(access("Members and roles")).getByRole("radio", { name: "Edit" })).toBeDisabled();

    await userEvent.click(within(access("Tasks")).getByRole("radio", { name: "None" }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(updateRole).toHaveBeenCalledWith(
        expect.objectContaining({ id: RoleMember, permissions: expect.objectContaining({ tasks: "none" }) }),
      ),
    );
  });

  it("shows a custom role adding to Member, and who holds it, people and service accounts apart", async () => {
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: /^Ops/ }));
    expect(screen.getByRole("button", { name: /Ops.*1 person, 1 service account/ })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Ops")).toBeInTheDocument();
    expect(screen.getByText("Everybody has edit through Member.")).toBeInTheDocument();
    expect(await screen.findByText("Maya")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "ops-bot" })).toHaveAttribute("href", "/org/settings/service-accounts/ops-bot");
  });

  it("changes who holds a role, people and service accounts, in one save", async () => {
    setUserCustomRoles.mockResolvedValue({});
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: /^Ops/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Remove Maya from Ops" }));
    // Nothing is written until the save.
    expect(setUserCustomRoles).not.toHaveBeenCalled();
    expect(screen.getByText("Taken out when you save: Maya.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add people to Ops" }));
    await userEvent.type(screen.getByPlaceholderText("Search by name or email"), "ci");
    await userEvent.click(within(screen.getByRole("group", { name: "Service accounts" })).getByRole("button", { name: /ci-bot/ }));
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(setUserCustomRoles).toHaveBeenCalledWith({ login: "service:ci-bot", roleIds: ["role_ops"] }));
    expect(setUserCustomRoles).toHaveBeenCalledWith({ login: "maya@acme.com", roleIds: [] });
  });

  it("discards what wasn't saved", async () => {
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: /^Ops/ }));
    await userEvent.clear(screen.getByLabelText("Role name"));
    await userEvent.type(screen.getByLabelText("Role name"), "Member");
    expect(screen.getByText("Another role has this name.", { selector: "p#role-name-problem" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByDisplayValue("Ops")).toBeInTheDocument();
    expect(screen.getByText("Everything is saved.")).toBeInTheDocument();
  });

  it("asks before switching roles drops unsaved changes", async () => {
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: /^Ops/ }));
    await userEvent.clear(screen.getByLabelText("Role name"));
    await userEvent.type(screen.getByLabelText("Role name"), "Ops team");
    await userEvent.click(screen.getByRole("button", { name: /^Member/ }));
    const ask = await screen.findByRole("dialog", { name: "Discard your changes?" });
    await userEvent.click(within(ask).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByDisplayValue("Ops team")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Member/ }));
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "Discard your changes?" })).getByRole("button", {
        name: "Discard changes",
      }),
    );
    expect(await screen.findByRole("heading", { name: "Member", level: 2 })).toBeInTheDocument();
    // Nothing unsaved now, so the next switch goes straight through.
    await userEvent.click(screen.getByRole("button", { name: /^Ops/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByDisplayValue("Ops")).toBeInTheDocument();
    expect(updateRole).not.toHaveBeenCalled();
  });

  it("duplicates a role with its access and playbooks, and nobody in it", async () => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "billing", restricted: true, grants: { role_ops: "edit" } }],
    });
    createRole.mockResolvedValue({ role: { ...roles[3], id: "role_ops2", name: "Ops copy" } });
    setPlaybookAccess.mockResolvedValue({ access: {} });
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: /^Ops/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Duplicate" }));
    expect(screen.getByDisplayValue("Ops copy")).toBeInTheDocument();
    expect(screen.getByText("Nobody holds it yet. Add people here, or on Members.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add role" }));
    await waitFor(() =>
      expect(createRole).toHaveBeenCalledWith({
        name: "Ops copy",
        description: "Billing",
        permissions: { chat: "none", tasks: "edit", compute: "none", members: "none" },
      }),
    );
    await waitFor(() =>
      expect(setPlaybookAccess).toHaveBeenCalledWith({
        access: { playbook: "billing", restricted: true, grants: { role_ops: "edit", role_ops2: "edit" } },
      }),
    );
  });

  it("lists the restricted playbooks a role may run, and an admin changes them there", async () => {
    setPlaybookAccess.mockResolvedValue({ access: {} });
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: /^Ops/ }));
    expect(await screen.findByText("/billing")).toBeInTheDocument();
    expect(screen.getByText(/Open to everybody, so not listed/)).toHaveTextContent("general");

    await userEvent.click(within(screen.getByLabelText("Ops access to billing")).getByRole("radio", { name: "Use" }));
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(setPlaybookAccess).toHaveBeenCalledWith({
        access: { playbook: "billing", restricted: true, grants: { role_eng: "use", role_ops: "use" } },
      }),
    );
  });

  it("adds a role", async () => {
    createRole.mockResolvedValue({ role: { ...roles[3], id: "role_eng", name: "Engineering" } });
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: "Add a role" }));
    await userEvent.type(screen.getByLabelText("Role name"), "Engineering");
    await userEvent.click(within(access("Nodes, sandboxes and registries")).getByRole("radio", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Add role" }));
    await waitFor(() =>
      expect(createRole).toHaveBeenCalledWith({ name: "Engineering", description: "", permissions: { compute: "edit" } }),
    );
  });

  it("shows owner and admin as holding everything, with nothing to change", async () => {
    mount(owner);
    await userEvent.click(await screen.findByRole("button", { name: /^Admin/ }));
    expect(screen.queryByText("Admin holds everything")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(within(access("Tasks")).getByRole("radio", { name: "Edit" })).toHaveAttribute("data-state", "on");
  });

  it("is read-only for anybody but an owner", async () => {
    mount({ ...owner, roles: [RoleMember], permissions: { members: "view" } });
    await screen.findByRole("heading", { name: "Owner", level: 2 });
    await userEvent.click(screen.getByRole("button", { name: /^Member/ }));
    await screen.findByRole("heading", { name: "Member" });
    expect(screen.queryByRole("button", { name: "Add a role" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(within(access("Tasks")).getByRole("radio", { name: "None" })).toBeDisabled();
  });
});
