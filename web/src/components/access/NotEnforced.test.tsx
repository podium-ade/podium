import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { NotEnforced } from "./NotEnforced";

const base: Viewer = {
  login: "local",
  displayName: "",
  kind: IdentityKind.USER,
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
  it("says roles wait for Google sign-in and a claim", () => {
    mount(base);
    expect(screen.getByText("Not enforced yet")).toBeInTheDocument();
    expect(screen.getByText(/once Google sign-in is set up/)).toBeInTheDocument();
  });

  it("says only the claim is left once Google sign-in is on", () => {
    mount({ ...base, googleAuthEnabled: true });
    expect(screen.getByText(/once an owner claims this instance/)).toBeInTheDocument();
  });

  it("says nothing where roles are enforced", () => {
    mount({ ...base, googleAuthEnabled: true, claimed: true });
    expect(screen.queryByText("Not enforced yet")).toBeNull();
  });
});
