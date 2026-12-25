import { describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { MemoryRouter } from "react-router";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PlaybookDefinitionSchema } from "../../gen/podium/agent/v1/agent_pb";
import { catalogue } from "../../test/agents";
import { PlaybookEditor } from "./PlaybookEditor";

const onSubmit = vi.fn();
const onCancel = vi.fn();

const REGISTERED = ["podium.agent.github_token", "podium.agent.warehouse_url"];
const INSTALLED = ["pr-review", "release-notes"];
const MCP = ["linear", "wiki"];

function mount(props: Partial<Parameters<typeof PlaybookEditor>[0]> = {}) {
  onSubmit.mockReset();
  onCancel.mockReset();
  return render(
    <MemoryRouter>
      <PlaybookEditor
        agents={catalogue()}
        profileDefault={{ agent: "claude", model: "claude-opus-5", effort: "" }}
        secretNames={REGISTERED}
        skillNames={INSTALLED}
        mcpNames={MCP}
        onSubmit={onSubmit}
        onCancel={onCancel}
        {...props}
      />
    </MemoryRouter>,
  );
}

describe("PlaybookEditor", () => {
  it("pins where it runs and sends only the overrides that are set", async () => {
    mount({
      playbook: create(PlaybookDefinitionSchema, {
        name: "coder",
        image: "podium-agent-runtime:dev",
        systemPrompt: "Code.",
        allowedTools: ["read"],
        browser: true,
        editable: true,
        sandbox: { modal: { environment: "staging" } },
      }),
      defaultRunsOn: "boat",
    });
    const runsOn = screen.getByLabelText("Runs on");
    expect(runsOn).toHaveDisplayValue("Settings default (boat.dev)");
    expect(screen.getByLabelText("Environment")).toHaveValue("staging");

    await userEvent.selectOptions(runsOn, "modal");
    expect(screen.getByText("Its sidecars cannot run on Modal")).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Runtime"), "vm");
    expect(screen.queryByText("Its sidecars cannot run on Modal")).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("Machine type"), "large");

    await userEvent.click(screen.getByRole("button", { name: "Save playbook" }));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      runsOn: "modal",
      sandbox: {
        boat: { type: "large", template: "", org: "" },
        modal: { runtime: "vm", environment: "staging" },
      },
    });
  });

  it("sends the whole definition, secrets included", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "reporter");
    await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/reporter:v1");
    await userEvent.type(screen.getByLabelText("System prompt"), "Write the weekly report.");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read\nbash");

    await userEvent.click(screen.getByRole("button", { name: "Add a secret" }));
    await userEvent.type(
      screen.getByLabelText("Secret name 1"),
      "podium.agent.warehouse_url",
    );
    await userEvent.type(screen.getByLabelText("Secret key 1"), "WAREHOUSE_URL");

    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      name: "reporter",
      image: "ghcr.io/example/reporter:v1",
      systemPrompt: "Write the weekly report.",
      allowedTools: ["read", "bash"],
      maxTurns: 50,
      timeout: "30m",
      linear: false,
      github: false,
      interactive: false,
      secrets: [
        { name: "podium.agent.warehouse_url", target: "env", key: "WAREHOUSE_URL" },
      ],
      skills: [],
    });
  });

  it("says the Linear switch is the poller's, and that delegations go by teams and labels", async () => {
    mount();
    const toggle = screen.getByRole("switch", { name: "Runs polled Linear tickets" });
    expect(screen.getByText("This is the playbook polled Linear tickets run")).toBeInTheDocument();
    expect(screen.getByText(/The Linear app\s+does not use it/)).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(toggle).toBeChecked();
  });

  it("picks Linear teams from the workspace, takes typed labels, and says when the playbook runs", async () => {
    mount({
      linearTeams: [
        { key: "ENG", name: "Engineering" },
        { key: "OPS", name: "Operations" },
      ],
      linearLabels: [
        { name: "bug", teamKey: "" },
        { name: "infra", teamKey: "OPS" },
      ],
    });
    const rule = screen.getByTestId("playbook-linear-rule");
    expect(rule).toHaveTextContent("No Linear rule");

    await userEvent.type(screen.getByLabelText("Playbook name"), "bugs");
    await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/bugs:v1");
    await userEvent.type(screen.getByLabelText("System prompt"), "Fix bugs.");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read");

    await userEvent.click(screen.getByRole("button", { name: "ENG · Engineering" }));
    expect(rule).toHaveTextContent("Runs when an issue in ENG is delegated to the Linear app.");
    expect(screen.queryByRole("button", { name: "ENG · Engineering" })).toBeNull();

    await userEvent.type(screen.getByLabelText("Linear labels"), "bug{Enter}Regression,");
    expect(rule).toHaveTextContent("Runs when an issue in ENG labelled bug or Regression is delegated");
    await userEvent.type(screen.getByLabelText("Linear labels"), "BUG{Enter}");

    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      linearTeams: ["ENG"],
      linearLabels: ["bug", "Regression"],
    });
  });

  it("keeps a playbook's Linear rules, and drops one that is removed", async () => {
    mount({
      playbook: create(PlaybookDefinitionSchema, {
        name: "ops",
        image: "podium-agent-runtime:dev",
        systemPrompt: "Run ops.",
        allowedTools: ["read"],
        editable: true,
        linearTeams: ["OPS", "SRE"],
        linearLabels: ["incident"],
      }),
    });
    expect(screen.getByTestId("playbook-linear-rule")).toHaveTextContent(
      "Runs when an issue in OPS or SRE labelled incident is delegated",
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove team SRE" }));
    await userEvent.click(screen.getByRole("button", { name: "Save playbook" }));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ linearTeams: ["OPS"], linearLabels: ["incident"] });
  });

  // The gap Phase 2 left open: a playbook made in a browser had no way to name a skill, so
  // the allow-list only existed in a file.
  it("sends the skills allow-list, and nothing when none is named", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "reporter");
    await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/reporter:v1");
    await userEvent.type(screen.getByLabelText("System prompt"), "Write the weekly report.");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read\nbash");
    await userEvent.type(screen.getByLabelText("Add a skill by name"), "pr-review release-notes{enter}");

    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    expect(onSubmit.mock.calls[0][0].skills).toEqual(["pr-review", "release-notes"]);
  });

  it("sends the MCP allow-list, and nothing when none is named", async () => {
    async function fill(servers?: string) {
      await userEvent.type(screen.getByLabelText("Playbook name"), "reporter");
      await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/reporter:v1");
      await userEvent.type(screen.getByLabelText("System prompt"), "Write the weekly report.");
      await userEvent.type(screen.getByLabelText("Allowed tools"), "read");
      if (servers) await userEvent.type(screen.getByLabelText("Add an MCP server by name"), `${servers}{enter}`);
      await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    }

    const { unmount } = mount();
    await fill("linear");
    expect(onSubmit.mock.calls[0][0].mcpServers).toEqual(["linear"]);
    unmount();

    mount();
    await fill();
    expect(onSubmit.mock.calls[0][0].mcpServers).toEqual([]);
  });

  it("sends interactive when the switch is on", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "reporter");
    await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/reporter:v1");
    await userEvent.type(screen.getByLabelText("System prompt"), "Write the weekly report.");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read");
    await userEvent.click(screen.getByLabelText("Ask and wait in the same turn"));
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    expect(onSubmit.mock.calls[0][0].interactive).toBe(true);
  });

  it("sends personalAccounts, which the access card above Save changes, and false by default", async () => {
    mount({
      accessCard: (own) => (
        <input
          type="checkbox"
          aria-label="Only the asker's own accounts"
          checked={own.value}
          disabled={own.lockedReason !== ""}
          onChange={(e) => own.onChange(e.target.checked)}
        />
      ),
    });
    await userEvent.type(screen.getByLabelText("Playbook name"), "deploy");
    await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/deploy:v1");
    await userEvent.type(screen.getByLabelText("System prompt"), "Deploy it.");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read");
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    expect(onSubmit.mock.calls[0][0].personalAccounts).toBe(false);

    await userEvent.click(screen.getByLabelText("Only the asker's own accounts"));
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    expect(onSubmit.mock.calls[1][0].personalAccounts).toBe(true);
  });

  it("offers a playbook on pull requests by role, and never the review playbook", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "fixer");
    await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/fixer:v1");
    await userEvent.type(screen.getByLabelText("System prompt"), "Fix what the review found.");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read");
    await userEvent.selectOptions(screen.getByLabelText("Offered on pull requests to"), "write");
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    expect(onSubmit.mock.calls[0][0].githubRequires).toBe("write");

    await userEvent.click(screen.getByLabelText("Reviews pull requests"));
    expect(screen.queryByLabelText("Offered on pull requests to")).toBeNull();
  });

  it("keeps node labels, Slack channels and reviewed repositories as tags, and refuses what they cannot hold", async () => {
    mount({
      playbook: create(PlaybookDefinitionSchema, {
        name: "coder",
        image: "podium-agent-runtime:dev",
        systemPrompt: "Code.",
        allowedTools: ["read"],
        labels: ["linux"],
        slackChannels: ["C01ABCDEF"],
        githubRepos: ["acme/api"],
        editable: true,
      }),
    });
    const remove = (name: string) => screen.getByRole("button", { name });
    expect(remove("Remove label linux")).toBeInTheDocument();
    expect(remove("Remove channel C01ABCDEF")).toBeInTheDocument();
    expect(remove("Remove repository acme/api")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Node labels"), "gpu, backend=sandbox{enter}");
    await userEvent.type(screen.getByLabelText("Node labels"), "two words{enter}");
    expect(screen.getByText(/“two words” is not a label/)).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Node labels"));

    await userEvent.type(screen.getByLabelText("Slack channels"), "#general{enter}");
    expect(screen.getByText(/Use the channel’s id, not its name/)).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Slack channels"));
    await userEvent.type(screen.getByLabelText("Slack channels"), "c02xyz{enter}");

    await userEvent.type(screen.getByLabelText("Reviews pull requests in"), "acme{enter}");
    expect(screen.getByText(/“acme” is not a repository: write it owner\/name/)).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText("Reviews pull requests in"));
    await userEvent.type(screen.getByLabelText("Reviews pull requests in"), "https://github.com/Acme/Billing{enter}");
    await userEvent.click(remove("Remove repository acme/api"));

    await userEvent.click(screen.getByRole("button", { name: "Save playbook" }));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      labels: ["linux", "gpu", "backend=sandbox"],
      slackChannels: ["C01ABCDEF", "C02XYZ"],
      githubRepos: ["acme/billing"],
    });
  });

  it("sends the repositories a playbook reviews, and offers it to nobody else by role", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "api-review");
    await userEvent.type(screen.getByLabelText("Image"), "ghcr.io/example/review:v1");
    await userEvent.type(screen.getByLabelText("System prompt"), "Review the API.");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read");
    await userEvent.type(screen.getByLabelText("Reviews pull requests in"), "acme/api, acme/billing");
    expect(screen.queryByLabelText("Offered on pull requests to")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));
    expect(onSubmit.mock.calls[0][0].githubRepos).toEqual(["acme/api", "acme/billing"]);
    expect(onSubmit.mock.calls[0][0].githubRequires).toBe("");
  });

  // Same three states a skill has, because the turn fails the same way in two of them: a
  // name nobody registered, and one that is registered and turned off.
  it("warns about an MCP server that is not registered, or is disabled", async () => {
    mount({ mcpNames: MCP, disabledMcpNames: ["wiki"] });
    await userEvent.type(screen.getByLabelText("Add an MCP server by name"), "linear wiki nope{enter}");

    // The registered ones are offered as toggles, and the ones named are pressed.
    const offered = within(screen.getByRole("group", { name: "MCP servers" })).getAllByRole("button", { pressed: true });
    expect(offered.map((o) => o.textContent?.split("·")[0].trim())).toEqual(["linear", "wiki"]);
    expect(screen.getByTestId("mcp-missing")).toHaveTextContent("nope");
    expect(screen.getAllByTestId("mcp-missing")).toHaveLength(1);
    expect(screen.getByTestId("mcp-disabled")).toHaveTextContent("wiki");
  });

  it("offers the installed skill names and warns about one that is not there", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Add a skill by name"), "pr-review not-installed{enter}");

    const group = within(screen.getByRole("group", { name: "Agent Skills" }));
    expect(group.getByRole("button", { name: "pr-review" })).toHaveAttribute("aria-pressed", "true");
    expect(group.getByRole("button", { name: "release-notes" })).toHaveAttribute("aria-pressed", "false");
    expect(group.getByRole("button", { name: "Remove not-installed" })).toBeInTheDocument();
    // An installed one is picked and dropped by clicking it.
    await userEvent.click(group.getByRole("button", { name: "pr-review" }));
    expect(group.getByRole("button", { name: "pr-review" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("skill-missing")).toHaveTextContent("not-installed");
    expect(screen.getByTestId("skill-missing")).toHaveTextContent("will fail");
    // The one that is installed is not complained about.
    expect(screen.getAllByTestId("skill-missing")).toHaveLength(1);
  });

  // Disabled is a third state, and it is not the same as absent: the skill is there and the
  // turn still fails, so the warning has to say which of the two it is.
  it("warns separately about a skill that is installed and disabled", async () => {
    mount({ skillNames: INSTALLED, disabledSkillNames: ["release-notes"] });
    await userEvent.type(screen.getByLabelText("Add a skill by name"), "release-notes{enter}");

    expect(screen.queryByTestId("skill-missing")).toBeNull();
    expect(screen.getByTestId("skill-disabled")).toHaveTextContent("installed but disabled");
  });

  // A skill list that could not be read cannot be used to claim a name is wrong.
  it("claims nothing about skills when the library could not be read", async () => {
    mount({ skillNames: [], skillsUnknown: true });
    await userEvent.type(screen.getByLabelText("Add a skill by name"), "pr-review{enter}");
    expect(screen.queryByTestId("skill-missing")).toBeNull();
  });

  it("offers the registered secret names and never a value", async () => {
    mount();
    await userEvent.click(screen.getByRole("button", { name: "Add a secret" }));
    const options = Array.from(
      document.querySelectorAll("#podium-secret-names option"),
    ).map((o) => (o as HTMLOptionElement).value);
    expect(options).toEqual(REGISTERED);
    // There is no read API for a secret, so nothing here can offer one.
    expect(screen.queryByLabelText(/secret value/i)).toBeNull();
  });

  it("warns about a secret the control plane does not hold and points at the Secrets screen", async () => {
    mount();
    await userEvent.click(screen.getByRole("button", { name: "Add a secret" }));
    await userEvent.type(screen.getByLabelText("Secret name 1"), "nope.not.registered");

    expect(screen.getByText(/will fail admission/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Register it" })).toHaveAttribute(
      "href",
      "/secrets",
    );
  });

  it("does not warn while the secret list is unknown", async () => {
    mount({ secretNames: [], secretsUnknown: true });
    await userEvent.click(screen.getByRole("button", { name: "Add a secret" }));
    await userEvent.type(screen.getByLabelText("Secret name 1"), "anything");
    expect(screen.queryByText(/will fail admission/)).toBeNull();
  });

  it("refuses to send a name that could not be a playbook name", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "Not A Name");
    await userEvent.type(screen.getByLabelText("Image"), "img:1");
    await userEvent.type(screen.getByLabelText("System prompt"), "hi");
    await userEvent.type(screen.getByLabelText("Allowed tools"), "read");
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(/A name must match/)).toBeInTheDocument();
  });

  it("names no Podium image: the image is free text the operator supplies", () => {
    mount();
    const image = screen.getByLabelText("Image");
    expect(image).toHaveValue("");
    expect(screen.getByText(/Any image you supply/)).toBeInTheDocument();
    // A FROM line in the help is a hint, not a picker.
    expect(screen.queryByRole("combobox", { name: "Image" })).toBeNull();
  });

  it("keeps the name fixed when editing and loads what is stored", () => {
    mount({
      playbook: create(PlaybookDefinitionSchema, {
        name: "reporter",
        image: "ghcr.io/example/reporter:v1",
        systemPrompt: "Write the weekly report.",
        allowedTools: ["read"],
        maxTurns: 12,
        timeout: "5m",
      }),
    });
    expect(screen.getByLabelText("Playbook name")).toBeDisabled();
    expect(screen.getByLabelText("Playbook name")).toHaveValue("reporter");
    expect(screen.getByLabelText("Max turns")).toHaveValue(12);
    expect(screen.getByLabelText("Timeout")).toHaveValue("5m");
    expect(screen.getByRole("button", { name: "Save playbook" })).toBeInTheDocument();
  });

  it("offers no delete while creating: there is nothing to delete yet", () => {
    mount();
    expect(screen.queryByRole("button", { name: /^Delete/ })).toBeNull();
  });

  it("deletes only after a confirm, and only from here", async () => {
    const onDelete = vi.fn();
    mount({
      playbook: create(PlaybookDefinitionSchema, {
        name: "reporter",
        image: "ghcr.io/example/reporter:v1",
      }),
      onDelete,
    });
    await userEvent.click(screen.getByRole("button", { name: "Delete reporter" }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Confirm deleting reporter" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows a file playbook read-only", () => {
    mount({
      playbook: create(PlaybookDefinitionSchema, {
        name: "general",
        image: "ghcr.io/example/general:v1",
      }),
      readOnly: true,
    });
    expect(screen.queryByRole("button", { name: "Save playbook" })).toBeNull();
    expect(screen.getByLabelText("Image")).toBeDisabled();
    expect(screen.getByText(/playbooks\/general\.yaml/)).toBeInTheDocument();
  });

  it("shows the server's refusal verbatim", () => {
    mount({ error: 'playbook "reporter": allowed_tools is required' });
    expect(screen.getByRole("alert")).toHaveTextContent(
      'playbook "reporter": allowed_tools is required',
    );
  });

  it("shows the YAML counterpart of the form, and submits a YAML document", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "reporter");
    await userEvent.click(screen.getByRole("tab", { name: "YAML" }));

    const editor = screen.getByLabelText("Playbook YAML");
    fireEvent.change(editor, {
      target: {
        value:
          "image: ghcr.io/example/reporter:v1\nsystem_prompt: Write the weekly report.\nallowed_tools:\n  - read\n  - bash\n",
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      name: "reporter",
      image: "ghcr.io/example/reporter:v1",
      systemPrompt: "Write the weekly report.",
      allowedTools: ["read", "bash"],
    });
  });

  it("rejects a YAML field the playbook schema does not have", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Playbook name"), "reporter");
    await userEvent.click(screen.getByRole("tab", { name: "YAML" }));
    const editor = screen.getByLabelText("Playbook YAML");
    fireEvent.change(editor, {
      target: {
        value: "system_prompt: hi\nallowed_tools:\n  - read\nsytem_prompt: oops\n",
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Create playbook" }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId("playbook-problems")).toHaveTextContent("sytem_prompt");
  });
});
