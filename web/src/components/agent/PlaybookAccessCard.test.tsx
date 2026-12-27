import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { usePlaybookAccess } from "../../lib/playbookAccess";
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
        Promise.resolve({ accounts: [{ login: "service:ops-bot", name: "ops-bot" }] }),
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
    agent: {
      getIdentityPolicy: () => Promise.resolve({ policy: { slackOutsiders: "refuse", linearOutsiders: "refuse" } }),
      getProfile: () =>
        Promise.resolve({
          playbooks: [{ name: "incident-triage", mcpServers: ["linear", "sentry"], userSecrets: [{ name: "PD_KEY" }] }],
        }),
      listMcpServers: () =>
        Promise.resolve({
          servers: [
            { name: "linear", owner: "", enabled: true, fallback: true },
            { name: "sentry", owner: "", enabled: true, fallback: false },
          ],
        }),
    },
    secrets: { listSecrets: () => Promise.resolve({ secrets: [] }) },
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

/**
 * Harness is what the playbook page does: the card shows the draft, and a save (Save playbook
 * on the page) writes what changed.
 */
function Harness({ ownLocked = "" }: { ownLocked?: string }) {
  const access = usePlaybookAccess("incident-triage");
  const [own, setOwn] = useState(false);
  return (
    <>
      <PlaybookAccessCard
        playbook="incident-triage"
        access={access}
        own={{ value: own, onChange: setOwn, lockedReason: ownLocked }}
      />
      <span data-testid="own">{String(own)}</span>
      <span data-testid="problem">{access.problem}</span>
      <button type="button" onClick={() => void access.save("incident-triage")}>
        Save playbook
      </button>
    </>
  );
}

function mount(who: Viewer, ownLocked = "") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <ViewerContext value={who}>
          <MemoryRouter>
            <Harness ownLocked={ownLocked} />
          </MemoryRouter>
        </ViewerContext>
      </ToastHost>
    </QueryClientProvider>,
  );
}

const member = { ...admin, roles: [RoleMember] };

describe("PlaybookAccessCard", () => {
  beforeEach(() => {
    listPlaybookAccess.mockReset().mockResolvedValue({ access: [] });
    setPlaybookAccess.mockReset().mockResolvedValue({ access: {} });
    setPlaybookOutsiders.mockReset().mockResolvedValue({ access: {} });
  });

  it("has no save of its own: the playbook's save writes who can run it", async () => {
    mount(admin);
    expect(await screen.findByText("Open to everybody")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save access|Save for people without a Podium account/ })).toBeNull();

    await userEvent.click(screen.getByRole("radio", { name: /Only these roles/ }));
    await userEvent.click(within(await screen.findByLabelText("Ops access")).getByRole("radio", { name: "Use" }));
    await userEvent.click(within(screen.getByLabelText("Engineering access")).getByRole("radio", { name: "Use and edit" }));
    expect(screen.getByText("Restricted to 2 roles")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save playbook" }));
    await waitFor(() =>
      expect(setPlaybookAccess).toHaveBeenCalledWith({
        access: { playbook: "incident-triage", restricted: true, grants: { role_eng: "edit", role_ops: "use" } },
      }),
    );
    expect(setPlaybookOutsiders).not.toHaveBeenCalled();
  });

  it("lets people without a Podium account run it as a service account an admin picks", async () => {
    mount(admin);
    expect(await screen.findByRole("radio", { name: /Follow Identity setting/ })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: /Yes, as a service account/ }));
    expect(screen.getByTestId("problem")).toHaveTextContent("Pick the service account");
    await userEvent.click(await screen.findByRole("combobox", { name: "Service account it runs as" }));
    await userEvent.click(await screen.findByRole("option", { name: "ops-bot" }));
    expect(screen.getByTestId("problem")).toBeEmptyDOMElement();
    await userEvent.click(screen.getByRole("button", { name: "Save playbook" }));
    await waitFor(() =>
      expect(setPlaybookOutsiders).toHaveBeenCalledWith({
        playbook: "incident-triage",
        outsiders: "service",
        runAs: "service:ops-bot",
      }),
    );
    expect(setPlaybookAccess).not.toHaveBeenCalled();
  });

  it("says what the account it runs as is missing for this playbook", async () => {
    mount(admin);
    await userEvent.click(await screen.findByRole("radio", { name: /Yes, as a service account/ }));
    await userEvent.click(await screen.findByRole("combobox", { name: "Service account it runs as" }));
    await userEvent.click(await screen.findByRole("option", { name: "ops-bot" }));
    expect(await screen.findByText("ops-bot is missing 2 things this playbook asks for")).toBeInTheDocument();
    expect(screen.getByText("sentry")).toBeInTheDocument();
    expect(screen.getByText("PD_KEY")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Set up ops-bot" })).toHaveAttribute("href", "/org/settings/service-accounts/ops-bot");
    // Identity answers nobody without a Podium account, so the rule can't come into play: said here.
    expect(screen.getByText("Identity refuses everybody without a Podium account")).toBeInTheDocument();
  });

  it("saves role edits and the outsiders' rule together, neither resetting the other", async () => {
    mount(admin);
    await userEvent.click(await screen.findByRole("radio", { name: /Only these roles/ }));
    await userEvent.click(within(await screen.findByLabelText("Ops access")).getByRole("radio", { name: "Use" }));
    await userEvent.click(screen.getByRole("radio", { name: /^Never/ }));
    expect(within(screen.getByLabelText("Ops access")).getByRole("radio", { name: "Use" })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Save playbook" }));
    await waitFor(() => expect(setPlaybookOutsiders).toHaveBeenCalledWith({ playbook: "incident-triage", outsiders: "refuse", runAs: "" }));
    expect(setPlaybookAccess).toHaveBeenCalledWith({
      access: { playbook: "incident-triage", restricted: true, grants: { role_ops: "use" } },
    });
  });

  it("drops the service account when the rule no longer runs as one", async () => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "incident-triage", restricted: true, grants: {}, outsiders: "service", runAs: "service:ops-bot" }],
    });
    mount(admin);
    await userEvent.click(await screen.findByRole("radio", { name: /^Never/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save playbook" }));
    await waitFor(() =>
      expect(setPlaybookOutsiders).toHaveBeenCalledWith({ playbook: "incident-triage", outsiders: "refuse", runAs: "" }),
    );
  });

  it("says so when the service account it ran as was deleted", async () => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "incident-triage", restricted: false, grants: {}, outsiders: "service", runAs: "" }],
    });
    mount(admin);
    expect(await screen.findByText("The service account it ran as was deleted")).toBeInTheDocument();
  });

  it("puts whose accounts it uses in one line, with the rest behind an info icon", async () => {
    mount(admin);
    expect(await screen.findByText("Uses the asking person's own GitHub and Linear, never the apps.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "What only the asker's own accounts does" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: "Only the asker's own accounts" }));
    expect(screen.getByTestId("own")).toHaveTextContent("true");
  });

  it("shows a member who can run it, and lets only admins change it", async () => {
    listPlaybookAccess.mockResolvedValue({
      access: [{ playbook: "incident-triage", restricted: true, grants: { role_ops: "use" }, outsiders: "service", runAs: "service:ops-bot" }],
    });
    mount(member);
    expect(await screen.findByText("Restricted to 1 role")).toBeInTheDocument();
    expect(screen.getByText("Admins and owners change who can run it.")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Only these roles/ })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /^Never/ })).toBeDisabled();
    expect(screen.getByText("Runs as ops-bot.")).toBeInTheDocument();
  });

  it("leaves whose accounts it uses to the YAML while the YAML is edited", async () => {
    mount(admin, "Set personal_accounts in the YAML while you edit the YAML.");
    expect(await screen.findByRole("switch", { name: "Only the asker's own accounts" })).toBeDisabled();
    expect(screen.getByText("Set personal_accounts in the YAML while you edit the YAML.")).toBeInTheDocument();
  });
});
