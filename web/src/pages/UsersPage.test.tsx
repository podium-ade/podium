import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../lib/identity";
import { RoleAdmin, RoleMember, RoleOwner } from "../lib/rbac";
import { UsersPage } from "./UsersPage";
import { ToastHost } from "../components/Toast";

const listUsers = vi.fn();
const setUserRole = vi.fn();
const listRoles = vi.fn();
const setUserCustomRoles = vi.fn();

vi.mock("../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../lib/client")>("../lib/client");
  return {
    ...actual,
    users: {
      listUsers: (...a: unknown[]) => listUsers(...a),
      setUserRole: (...a: unknown[]) => setUserRole(...a),
      listRoles: (...a: unknown[]) => listRoles(...a),
      setUserCustomRoles: (...a: unknown[]) => setUserCustomRoles(...a),
    },
  };
});

function viewer(partial: Partial<Viewer> = {}): Viewer {
  return {
    login: "alice@acme.com",
    displayName: "Alice",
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
    ...partial,
  };
}

function mount(who: Viewer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <ViewerContext value={who}>
          <MemoryRouter>
            <UsersPage />
          </MemoryRouter>
        </ViewerContext>
      </ToastHost>
    </QueryClientProvider>,
  );
}

const alice = {
  login: "alice@acme.com",
  displayName: "Alice",
  roles: [RoleOwner],
  hostedDomain: "acme.com",
  pictureUrl: "",
  lastSeenAt: timestampFromDate(new Date(Date.now() - 86_400_000)),
};
const bob = {
  login: "bob@acme.com",
  displayName: "Bob",
  roles: [RoleMember],
  customRoleIds: ["role_ops"],
  hostedDomain: "acme.com",
  pictureUrl: "",
  lastSeenAt: timestampFromDate(new Date(Date.now() - 3_600_000)),
};

const roles = [
  { id: RoleMember, name: "Member", builtin: true, permissions: { chat: "edit", tasks: "view" } },
  { id: "role_ops", name: "Ops", description: "Billing", builtin: false, permissions: { compute: "edit" } },
  { id: "role_eng", name: "Engineering", description: "", builtin: false, permissions: { skills: "edit", usage: "view" } },
];

describe("UsersPage", () => {
  beforeEach(() => {
    listUsers.mockReset();
    setUserRole.mockReset();
    setUserCustomRoles.mockReset();
    listUsers.mockResolvedValue({ users: [alice, bob] });
    listRoles.mockResolvedValue({ roles, areas: [] });
  });

  it("lists people with their roles and points at Roles for what each allows", async () => {
    mount(viewer());
    expect(await screen.findByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("bob@acme.com")).toBeInTheDocument();
    expect(await screen.findByText("Ops")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Roles" })).toHaveAttribute("href", "/org/settings/roles");
  });

  it("lets an owner pick someone's custom roles and shows what they add up to", async () => {
    setUserCustomRoles.mockResolvedValue({ user: { ...bob, customRoleIds: ["role_ops", "role_eng"] } });
    mount(viewer());
    await userEvent.click(await screen.findByRole("button", { name: "Edit custom roles for bob@acme.com" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("checkbox", { name: /Ops/ })).toBeChecked();
    expect(within(dialog).getByText(/Edits: Chat, Nodes, sandboxes and registries\./)).toBeInTheDocument();

    await userEvent.click(within(dialog).getByRole("checkbox", { name: /Engineering/ }));
    expect(within(dialog).getByText(/Edits: Chat, Skills, Nodes, sandboxes and registries\./)).toBeInTheDocument();
    expect(within(dialog).getByText(/Views: Tasks, Usage\./)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Save roles" }));
    await waitFor(() =>
      expect(setUserCustomRoles).toHaveBeenCalledWith({ login: "bob@acme.com", roleIds: ["role_ops", "role_eng"] }),
    );
  });

  it("finds people by name or email, and by role", async () => {
    mount(viewer());
    await screen.findByText("Alice");
    await userEvent.type(screen.getByLabelText("Search people"), "bob@");
    expect(screen.queryByText("Alice")).toBeNull();
    expect(screen.getByText("Bob")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 people")).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Search people"));
    await userEvent.type(screen.getByLabelText("Search people"), "nobody");
    expect(screen.getByText(/Nobody matches/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show everybody" }));
    expect(screen.getByText("Alice")).toBeInTheDocument();
  });

  it("lets an owner change a member's role", async () => {
    setUserRole.mockResolvedValue({ user: { ...bob, roles: [RoleAdmin] } });
    mount(viewer());
    const select = await screen.findByLabelText("Role for bob@acme.com");
    await userEvent.click(select);
    await userEvent.click(await screen.findByRole("option", { name: "Admin" }));
    expect(setUserRole).toHaveBeenCalledWith({ login: "bob@acme.com", role: RoleAdmin });
  });

  it("does not let a member change roles", async () => {
    mount(viewer({ login: "bob@acme.com", displayName: "Bob", roles: [RoleMember] }));
    await screen.findByText("Alice");
    expect(screen.queryByLabelText("Role for bob@acme.com")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Edit custom roles/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Changing a role takes the owner role/i)).toBeInTheDocument();
  });

  it("does not let the last owner demote themselves", async () => {
    mount(viewer());
    const select = await screen.findByLabelText("Role for alice@acme.com");
    expect(select).toBeDisabled();
  });
});
