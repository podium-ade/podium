import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { PlaybookDefinitionSchema } from "../gen/podium/agent/v1/agent_pb";
import {
  definitionToYaml,
  docToDraft,
  draftToYaml,
  NO_OVERRIDES,
  parsePlaybookYaml,
  type PlaybookDraft,
} from "./playbook";

const draft: PlaybookDraft = {
  name: "reporter",
  image: "ghcr.io/example/reporter:v1",
  systemPrompt: "Write the weekly report.",
  allowedTools: ["read", "bash"],
  maxTurns: 50,
  timeout: "30m",
  model: "",
  agent: "",
  effort: "",
  labels: ["linux"],
  priority: 0,
  resources: { cpu: 0, memoryMb: 0, pids: 0 },
  secrets: [{ name: "podium.agent.github_token", target: "env", key: "GITHUB_TOKEN" }],
  userSecrets: [{ name: "linear_key", target: "env", key: "LINEAR_KEY" }],
  repos: [],
  slackChannels: [],
  linear: false,
  linearTeams: ["ENG"],
  linearLabels: ["bug"],
  github: false,
  githubRepos: [],
  githubRequires: "",
  interactive: true,
  skills: ["pr-review"],
  mcpServers: ["linear"],
  env: { CI: "true" },
  docker: false,
  browser: false,
  desktop: false,
  personalAccounts: false,
  runsOn: "",
  sandbox: NO_OVERRIDES,
};

describe("Linear rules", () => {
  it("write linear_teams and linear_labels, and read them back", () => {
    const yaml = draftToYaml(draft);
    expect(yaml).toContain("linear_teams:");
    expect(yaml).toContain("linear_labels:");
    const { doc, problems } = parsePlaybookYaml(yaml);
    expect(problems).toEqual([]);
    expect(doc?.linear_teams).toEqual(["ENG"]);
    expect(doc?.linear_labels).toEqual(["bug"]);
    expect(docToDraft("reporter", doc!)).toMatchObject({ linearTeams: ["ENG"], linearLabels: ["bug"] });
  });

  it("leaves them out when a playbook names none", () => {
    const yaml = draftToYaml({ ...draft, linearTeams: [], linearLabels: [] });
    expect(yaml).not.toContain("linear_teams");
    expect(yaml).not.toContain("linear_labels");
    expect(definitionToYaml(create(PlaybookDefinitionSchema, { name: "x", linearTeams: ["OPS"] }))).toContain(
      "linear_teams",
    );
  });
});

describe("parsePlaybookYaml", () => {
  it("decodes a playbooks/<name>.yaml", () => {
    const { doc, problems } = parsePlaybookYaml(`
image: ghcr.io/example/reporter:v1
system_prompt: Write the weekly report.
allowed_tools: [read, bash]
max_turns: 50
timeout: 30m
skills: [pr-review]
mcp_servers: [linear]
interactive: true
env:
  CI: "true"
`);
    expect(problems).toEqual([]);
    expect(doc?.image).toBe("ghcr.io/example/reporter:v1");
    expect(doc?.allowed_tools).toEqual(["read", "bash"]);
    expect(doc?.interactive).toBe(true);
    expect(doc?.skills).toEqual(["pr-review"]);
  });

  it("rejects a field the schema does not have rather than dropping it", () => {
    const { doc, problems, issues } = parsePlaybookYaml(
      "system_prompt: hi\nallowed_tools: [read]\nsytem_prompt: oops\n",
    );
    expect(doc).toBeUndefined();
    expect(problems.join("\n")).toContain("sytem_prompt");
    expect(problems.join("\n")).toContain("is not a playbook field");
    expect(issues[0]?.line).toBe(3);
  });

  it("refuses a tool the harness does not have", () => {
    const { problems } = parsePlaybookYaml(
      "system_prompt: hi\nallowed_tools: [read, notepad]\n",
    );
    expect(problems.join("\n")).toContain("notepad");
  });

  it("round-trips github_requires and refuses a role GitHub does not have", () => {
    const text = draftToYaml({ ...draft, githubRequires: "write" });
    expect(text).toContain("github_requires: write");
    const { doc, problems } = parsePlaybookYaml(text);
    expect(problems).toEqual([]);
    expect(docToDraft("reporter", doc!).githubRequires).toBe("write");
    const bad = parsePlaybookYaml(text.replace("github_requires: write", "github_requires: owner"));
    expect(bad.problems.join("\n")).toContain("is not one of read, triage, write, maintain, admin");
  });

  it("round-trips github_repos and refuses an entry that is not owner/name", () => {
    const text = draftToYaml({ ...draft, githubRepos: ["acme/api", "acme/billing"] });
    const { doc, problems } = parsePlaybookYaml(text);
    expect(problems).toEqual([]);
    expect(docToDraft("reporter", doc!).githubRepos).toEqual(["acme/api", "acme/billing"]);
    const bad = parsePlaybookYaml("system_prompt: hi\ngithub_repos: [api]\n");
    expect(bad.problems.join("\n")).toContain('"api" is not owner/name');
  });

  it("round-trips github: true", () => {
    const text = draftToYaml({ ...draft, github: true });
    const { doc, problems } = parsePlaybookYaml(text);
    expect(problems).toEqual([]);
    expect(docToDraft("reporter", doc!).github).toBe(true);
  });

  it("round-trips personal_accounts: true, and a definition's flag reaches the file", () => {
    const text = draftToYaml({ ...draft, personalAccounts: true });
    expect(text).toContain("personal_accounts: true");
    const { doc } = parsePlaybookYaml(text);
    expect(docToDraft("reporter", doc!).personalAccounts).toBe(true);
    expect(draftToYaml(draft)).not.toContain("personal_accounts");

    const def = create(PlaybookDefinitionSchema, { name: "deploy", systemPrompt: "x", personalAccounts: true });
    expect(definitionToYaml(def)).toContain("personal_accounts: true");
  });

  it("round-trips desktop: true, and a definition's flag reaches the file", () => {
    const text = draftToYaml({ ...draft, desktop: true });
    expect(text).toContain("desktop: true");
    const { doc, problems } = parsePlaybookYaml(text);
    expect(problems).toEqual([]);
    expect(docToDraft("reporter", doc!).desktop).toBe(true);
    expect(docToDraft("reporter", parsePlaybookYaml(draftToYaml(draft)).doc!).desktop).toBe(false);

    const def = create(PlaybookDefinitionSchema, { name: "desk", systemPrompt: "x", desktop: true });
    expect(definitionToYaml(def)).toContain("desktop: true");
  });

  it("round-trips where it runs and only the overrides that are set", () => {
    const sandbox = {
      boat: { type: "large", template: "", org: "acme" },
      modal: { runtime: "", environment: "" },
    };
    const text = draftToYaml({ ...draft, runsOn: "boat", sandbox });
    expect(text).toContain("runs_on: boat");
    expect(text).not.toContain("modal");
    expect(text).not.toContain("template");
    const { doc, problems } = parsePlaybookYaml(text);
    expect(problems).toEqual([]);
    const back = docToDraft("reporter", doc!);
    expect(back.runsOn).toBe("boat");
    expect(back.sandbox).toEqual(sandbox);
    expect(draftToYaml(draft)).not.toContain("sandbox");
  });

  it("refuses a machine type, runtime or provider block that does not exist", () => {
    const base = "image: a\nsystem_prompt: p\nallowed_tools: [read]\n";
    for (const [extra, want] of [
      ["sandbox: {boat: {type: huge}}", "sandbox.boat.type"],
      ["sandbox: {modal: {runtime: docker}}", "sandbox.modal.runtime"],
      ["sandbox: {daytona: {}}", "daytona"],
      ["runs_on: sandbox.provider=boat", "runs_on"],
    ]) {
      const { doc, problems } = parsePlaybookYaml(base + extra);
      expect(doc, extra).toBeUndefined();
      expect(problems.join("\n"), extra).toContain(want);
    }
  });

  it("round-trips a draft through YAML", () => {
    const text = draftToYaml(draft);
    const { doc, problems } = parsePlaybookYaml(text);
    expect(problems).toEqual([]);
    expect(docToDraft("reporter", doc!).interactive).toBe(true);
    expect(docToDraft("reporter", doc!).skills).toEqual(["pr-review"]);
    expect(docToDraft("reporter", doc!).env).toEqual({ CI: "true" });
    expect(docToDraft("reporter", doc!).userSecrets).toEqual([
      { name: "linear_key", target: "env", key: "LINEAR_KEY" },
    ]);
  });
});

describe("definitionToYaml", () => {
  it("renders a GetProfile playbook in the file shape", () => {
    const pb = create(PlaybookDefinitionSchema, {
      name: "general",
      image: "podium-agent-runtime:dev",
      systemPrompt: "Answer the question.",
      allowedTools: ["read", "grep"],
      maxTurns: 50,
      timeout: "15m",
    });
    const text = definitionToYaml(pb);
    expect(text).toContain("image: podium-agent-runtime:dev");
    expect(text).toContain("allowed_tools:");
    const { problems } = parsePlaybookYaml(text);
    expect(problems).toEqual([]);
  });
});
