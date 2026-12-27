import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { create } from "@bufbuild/protobuf";
import { MemoryRouter } from "react-router";
import { IdentityPolicySchema, PlaybookDefinitionSchema } from "../../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { RoleAdmin } from "../../lib/rbac";
import { ToastHost } from "../Toast";
import { IdentityPolicyPanel } from "./IdentityPolicyPanel";

const getIdentityPolicy = vi.fn();
const setIdentityPolicy = vi.fn();
const getProfile = vi.fn();

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    agent: {
      getIdentityPolicy: (...a: unknown[]) => getIdentityPolicy(...a),
      setIdentityPolicy: (...a: unknown[]) => setIdentityPolicy(...a),
      getProfile: (...a: unknown[]) => getProfile(...a),
    },
    users: {
      listPlaybookAccess: () =>
        Promise.resolve({
          access: [
            { playbook: "incident-triage", restricted: true, grants: {}, outsiders: "service", runAs: "service:ops-bot" },
            { playbook: "order-triage", restricted: false, grants: {}, outsiders: "refuse", runAs: "" },
            { playbook: "notes", restricted: false, grants: {}, outsiders: "", runAs: "" },
          ],
        }),
      listServiceAccounts: () => Promise.resolve({ accounts: [{ login: "service:ops-bot", name: "ops-bot" }] }),
    },
  };
});

const defaults = {
  linear: "person_then_app",
  githubWrite: "person_then_app",
  githubRead: "person_only",
  modelKey: "person_then_app",
  sharedModelKey: "app",
  slackOutsiders: "refuse",
  linearOutsiders: "refuse",
};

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

function mount(viewer?: Viewer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ViewerContext value={viewer}>
        <MemoryRouter>
          <ToastHost>
            <IdentityPolicyPanel />
          </ToastHost>
        </MemoryRouter>
      </ViewerContext>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  getIdentityPolicy.mockReset();
  setIdentityPolicy.mockReset();
  getProfile.mockReset();
  getProfile.mockResolvedValue({ playbooks: [] });
  getIdentityPolicy.mockResolvedValue({ policy: create(IdentityPolicySchema, defaults) });
  setIdentityPolicy.mockImplementation(({ policy }) =>
    Promise.resolve({ policy: create(IdentityPolicySchema, { ...defaults, ...policy }) }),
  );
});

describe("IdentityPolicyPanel", () => {
  it("names the playbooks that use only the person's own accounts", async () => {
    getProfile.mockResolvedValue({
      playbooks: [
        create(PlaybookDefinitionSchema, { name: "triage" }),
        create(PlaybookDefinitionSchema, { name: "deploy", personalAccounts: true }),
        create(PlaybookDefinitionSchema, { name: "deploy", personalAccounts: true, shadowed: true }),
        create(PlaybookDefinitionSchema, { name: "billing", personalAccounts: true }),
      ],
    });
    mount();
    const note = await screen.findByTestId("identity-personal-playbooks");
    expect(note).toHaveTextContent("2 playbooks use only the person's own Linear and GitHub, whatever you pick above: billing, deploy.");
    expect(screen.getByRole("link", { name: "deploy" })).toHaveAttribute("href", "/agent/playbooks/deploy");
  });

  it("says nothing of playbooks while none uses only personal accounts", async () => {
    mount();
    await screen.findByTestId("identity-linear");
    await waitFor(() => expect(getProfile).toHaveBeenCalled());
    expect(screen.queryByTestId("identity-personal-playbooks")).not.toBeInTheDocument();
  });

  it("names the playbooks with their own rule for people without an account", async () => {
    mount(admin);
    const list = await screen.findByTestId("identity-outsider-playbooks");
    expect(list).toHaveTextContent("2 playbooks have their own rule");
    expect(list).toHaveTextContent("incident-triage runs for them as ops-bot, even while restricted");
    expect(list).toHaveTextContent("order-triage never runs for them");
    expect(list).not.toHaveTextContent("notes");
    // Both Slack and Linear refuse outsiders by default, so none of these applies yet.
    expect(list).toHaveTextContent("these rules don't apply until one of them answers");
  });

  it("discards what wasn't saved", async () => {
    mount(admin);
    await userEvent.click(await screen.findByTestId("identity-slackOutsiders"));
    await userEvent.click(await screen.findByRole("option", { name: /Podium/ }));
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByText("Everything is saved.")).toBeInTheDocument();
  });

  it("shows the policy and saves only a change", async () => {
    mount();
    expect(await screen.findByTestId("identity-linear")).toHaveTextContent("Theirs, else Podium");
    expect(screen.queryByTestId("identity-githubOutsiders")).not.toBeInTheDocument();
    const save = screen.getByTestId("identity-save");
    expect(save).toBeDisabled();

    await userEvent.click(screen.getByTestId("identity-linearOutsiders"));
    await userEvent.click(await screen.findByRole("option", { name: "Delegated issues only" }));
    expect(save).toBeEnabled();
    await userEvent.click(save);

    await waitFor(() =>
      expect(setIdentityPolicy).toHaveBeenCalledWith({
        policy: { linearOutsiders: "fixed" },
      }),
    );
    await waitFor(() => expect(screen.getByTestId("identity-save")).toBeDisabled());
  });

  it("sends one save for a double click", async () => {
    mount();
    await userEvent.click(await screen.findByTestId("identity-slackOutsiders"));
    await userEvent.click(await screen.findByRole("option", { name: "Answer as Podium" }));
    await userEvent.dblClick(screen.getByTestId("identity-save"));
    await waitFor(() => expect(screen.getByTestId("identity-save")).toBeDisabled());
    expect(setIdentityPolicy).toHaveBeenCalledTimes(1);
  });

  it("names each setting so the two Linear ones differ", async () => {
    mount();
    expect(await screen.findByRole("combobox", { name: "Linear" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Linear members" })).toBeInTheDocument();
  });

  it("opens a dropdown only from the dropdown, not from its setting's name", async () => {
    mount();
    await userEvent.click(await screen.findByText("Model key in private chats"));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Model key in private chats" })).toHaveAccessibleDescription(
      /only one person is in/,
    );
  });

  it("lets an admin have shared conversations spend the asker's own plan", async () => {
    mount();
    const shared = await screen.findByRole("combobox", { name: "Model key in shared conversations" });
    expect(shared).toHaveTextContent("Always Podium's");
    expect(shared).toHaveAccessibleDescription(/never a personal API key/);
    await userEvent.click(shared);
    await userEvent.click(await screen.findByRole("option", { name: "Theirs, else Podium's" }));
    await userEvent.click(screen.getByTestId("identity-save"));
    await waitFor(() =>
      expect(setIdentityPolicy).toHaveBeenCalledWith({ policy: { sharedModelKey: "plan_then_app" } }),
    );
  });

  it("offers GitHub reads no Always option", async () => {
    mount();
    await userEvent.click(await screen.findByTestId("identity-githubRead"));
    const names = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(names).toEqual(["Theirs, else Podium", "Theirs only"]);
  });
});
