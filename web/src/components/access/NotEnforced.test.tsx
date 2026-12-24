import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { NotEnforced } from "./NotEnforced";

const base: Viewer = {
  login: "local",
  displayName: "",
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
};
const mount = (v: Viewer) =>
  render(
    <ViewerContext value={v}>
      <NotEnforced />
    </ViewerContext>,
  );

describe("NotEnforced", () => {
  it("says the shared token leaves roles nobody to apply to", () => {
    mount(base);
    expect(screen.getByText("Not enforced yet")).toBeInTheDocument();
    expect(screen.getByText(/nobody to apply to/)).toBeInTheDocument();
  });

  it("says the first claim turns roles on", () => {
    mount({ ...base, googleAuthEnabled: true });
    expect(screen.getByText(/The first person to sign in and claim it becomes its owner/)).toBeInTheDocument();
  });

  it("says nothing once the instance is claimed, with or without Google", () => {
    mount({ ...base, claimed: true });
    expect(screen.queryByText("Not enforced yet")).toBeNull();
  });
});
