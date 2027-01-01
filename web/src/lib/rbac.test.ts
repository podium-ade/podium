import { describe, expect, it } from "vitest";
import { IdentityKind } from "../gen/podium/v1/identity_pb";
import type { Viewer } from "./identity";
import { navGroupsFor } from "./navigation";
import {
  RoleAdmin,
  RoleMember,
  RoleOwner,
  can,
  canManageInfra,
  canManageUsers,
  canonicalRole,
  rbacEnforced,
} from "./rbac";

function viewer(partial: Partial<Viewer> = {}): Viewer {
  return {
    login: "bob@acme.com",
    displayName: "Bob",
    kind: IdentityKind.USER,
    agentEnabled: true,
    serverVersion: "dev",
    roles: [RoleMember],
    claimed: true,
    hostedDomain: "acme.com",
    canClaim: false,
    googleAuthEnabled: true,
    claimDomain: "acme.com",
    pictureUrl: "",
    ...partial,
  };
}

describe("rbac", () => {
  it("is on for a person on a claimed instance, with or without Google sign-in", () => {
    expect(rbacEnforced(undefined)).toBe(false);
    // A Tailscale login on a claimed instance is gated as a Google session is.
    expect(rbacEnforced(viewer({ googleAuthEnabled: false }))).toBe(true);
    expect(rbacEnforced(viewer({ claimed: false }))).toBe(false);
    expect(rbacEnforced(viewer({ kind: IdentityKind.LOCAL_TOKEN }))).toBe(false);
    expect(rbacEnforced(viewer())).toBe(true);
  });

  it("treats empty roles as member", () => {
    expect(canonicalRole([])).toBe(RoleMember);
    expect(canonicalRole(undefined)).toBe(RoleMember);
    expect(canonicalRole([RoleAdmin, RoleOwner])).toBe(RoleOwner);
  });

  it("lets members use the product but not infra or users", () => {
    const member = viewer({ roles: [RoleMember] });
    expect(canManageInfra(member)).toBe(false);
    expect(canManageUsers(member)).toBe(false);
  });

  it("lets admins manage infra but not users", () => {
    const admin = viewer({ roles: [RoleAdmin] });
    expect(canManageInfra(admin)).toBe(true);
    expect(canManageUsers(admin)).toBe(false);
  });

  it("lets owners do both", () => {
    const owner = viewer({ roles: [RoleOwner] });
    expect(canManageInfra(owner)).toBe(true);
    expect(canManageUsers(owner)).toBe(true);
  });

  it("opens every control when RBAC is not enforced", () => {
    expect(canManageInfra(undefined)).toBe(true);
    expect(canManageUsers(undefined)).toBe(true);
  });

  it("gates an area on what the viewer's roles give", () => {
    const ops = viewer({ permissions: { compute: "edit", chat: "view" } });
    expect(can(ops, "compute", "edit")).toBe(true);
    expect(can(ops, "chat", "view")).toBe(true);
    expect(can(ops, "chat", "edit")).toBe(false);
    expect(can(ops, "secrets", "view")).toBe(false);
    expect(can(viewer({ roles: [RoleAdmin], permissions: {} }), "secrets", "edit")).toBe(true);
    expect(can(viewer({ googleAuthEnabled: false }), "secrets", "edit")).toBe(false);
    expect(can(viewer({ claimed: false }), "secrets", "edit")).toBe(true);
  });

  it("falls back to Member's defaults for a server that sends no permissions", () => {
    const old = viewer({ permissions: undefined });
    expect(can(old, "tasks", "edit")).toBe(true);
    expect(can(old, "compute", "view")).toBe(true);
    expect(can(old, "compute", "edit")).toBe(false);
  });

  it("leaves pages a role cannot view out of the sidebar", () => {
    const pages = (v: Viewer) => navGroupsFor(v).flatMap((g) => g.pages.map((p) => p.id));
    const narrow = viewer({ permissions: { chat: "edit" } });
    // Chat is not a sidebar page: the chats themselves are listed under the work pages.
    expect(pages(narrow)).toEqual(["home", "secrets", "models", "org-settings"]);
    expect(pages(viewer({ roles: [RoleOwner] }))).toContain("nodes");
  });
});
