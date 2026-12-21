import { afterEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { ChatPerson } from "../gen/podium/agent/v1/agent_pb";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import { ChatPeople } from "../components/agent/chat/ChatPeople";
import { SystemBadge } from "../components/agent/RoutineDialog";
import { authErrorMessage } from "./auth";
import { ViewerContext, type Viewer } from "./identity";
import { questionTitle } from "./notifications";
import { generalAccessHint, generalAccessLabel } from "./sharing";
import { surfaceName } from "./surfaces";

const renamed: Viewer = {
  login: "bob@acme.com",
  displayName: "Bob",
  kind: IdentityKind.LOCAL_TOKEN,
  agentEnabled: true,
  serverVersion: "dev",
  roles: [],
  claimed: false,
  hostedDomain: "",
  canClaim: false,
  googleAuthEnabled: false,
  claimDomain: "",
  pictureUrl: "",
  deploymentName: "Acme AI",
};

// What people read calls the product by the deployment's name once an admin renames it.
describe("copy on a renamed deployment", () => {
  afterEach(() => document.head.querySelectorAll('meta[name="podium-deployment-name"]').forEach((m) => m.remove()));

  it("names the deployment in the helpers, from the name the server stamped on the page", () => {
    const meta = document.createElement("meta");
    meta.name = "podium-deployment-name";
    meta.content = "Acme AI";
    document.head.appendChild(meta);
    const said = [
      surfaceName("web"),
      surfaceName(undefined),
      generalAccessLabel("members"),
      generalAccessLabel("link"),
      generalAccessHint("members", "viewer"),
      questionTitle({ linearIdentifier: "ENG-1", linearTitle: "Slow", chatTitle: "" }),
      authErrorMessage("domain"),
    ];
    for (const text of said) {
      expect(text).toContain("Acme AI");
      expect(text).not.toContain("Podium");
    }
    expect(surfaceName("slack")).toBe("Slack");
  });

  it("says Podium until the deployment is renamed", () => {
    expect(surfaceName("web")).toBe("Podium");
    expect(generalAccessLabel("members")).toBe("Everyone in Podium");
  });

  it("names the deployment in components, from the signed-in viewer", () => {
    const people = [
      { name: "Dana", login: "", via: "slack" },
      { name: "Bob", login: "bob@acme.com", via: "web" },
    ] as unknown as ChatPerson[];
    render(
      <ViewerContext value={renamed}>
        <ChatPeople people={people} />
        <SystemBadge />
      </ViewerContext>,
    );
    expect(screen.getByLabelText("Dana (not in Acme AI) · Slack")).toBeInTheDocument();
    expect(screen.getByLabelText("Bob · Acme AI")).toBeInTheDocument();
    expect(screen.getByTestId("routine-system-badge")).toHaveAttribute(
      "title",
      "A system routine: admins set it up, and it runs as Acme AI",
    );
  });
});
