import { describe, expect, it } from "vitest";
import type { McpServer } from "../gen/podium/agent/v1/agent_pb";
import { mcpNeed, nameProblem } from "./serviceAccounts";

const login = "service:ops-bot";
const srv = (s: Partial<McpServer>) => ({ name: "linear", owner: "", enabled: true, fallback: false, ...s }) as McpServer;

describe("mcpNeed", () => {
  // These follow conductor.pickMCPServer for a turn with an owner.
  it("takes its own server first, whatever the organization's says", () => {
    const need = mcpNeed("linear", login, [srv({ fallback: false }), srv({ owner: login, tokenSet: true, authKind: "oauth", account: "bot@acme.com" })]);
    expect(need).toMatchObject({ state: "ok", detail: "Its own, signed in as bot@acme.com." });
  });

  it("counts its own server turned off, or a sign-in never finished, as missing", () => {
    expect(mcpNeed("linear", login, [srv({ owner: login, enabled: false })]).state).toBe("missing");
    expect(mcpNeed("linear", login, [srv({ owner: login, authKind: "oauth", tokenSet: false })])).toMatchObject({
      state: "missing",
      detail: "Its own, but its sign-in never finished.",
    });
  });

  it("uses the organization's only when it is shared and on", () => {
    expect(mcpNeed("linear", login, [srv({ fallback: true })]).state).toBe("ok");
    expect(mcpNeed("linear", login, [srv({ fallback: false })]).state).toBe("missing");
    expect(mcpNeed("linear", login, [srv({ fallback: true, enabled: false })]).state).toBe("missing");
  });

  it("ignores somebody else's server of the name", () => {
    expect(mcpNeed("linear", login, [srv({ owner: "service:eng-bot", tokenSet: true })])).toMatchObject({
      state: "missing",
      detail: "No server of this name is registered.",
    });
  });
});

describe("nameProblem", () => {
  it("says what is wrong, and nothing for a good name", () => {
    expect(nameProblem("", [])).toBeUndefined();
    expect(nameProblem("ops-bot", [])).toBeUndefined();
    expect(nameProblem("1bot", [])).toBe("Start it with a lowercase letter.");
    expect(nameProblem("ops_bot", [])).toBe("Use only lowercase letters, digits and dashes.");
    expect(nameProblem("o", [])).toBe("Make it at least 2 characters.");
    expect(nameProblem(`a${"b".repeat(40)}`, [])).toBe("Keep it to 40 characters.");
    expect(nameProblem("ops-bot", ["ops-bot"])).toBe("There is already a service account named ops-bot.");
  });
});
