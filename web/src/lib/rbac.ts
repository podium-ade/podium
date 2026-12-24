import { IdentityKind } from "../gen/podium/v1/identity_pb";
import type { Viewer } from "./identity";
import { DEFAULT_MEMBER, levelRank, type Level } from "./permissions";

/** Roles stored on a user after a Google Workspace claim. */
export const RoleOwner = "owner";
export const RoleAdmin = "admin";
export const RoleMember = "member";

/**
 * rbacEnforced is when this viewer is actually gated: a person (a Tailscale login or a Google
 * session) on a claimed instance. The local token, a node and an unclaimed instance skip the
 * map, as the server does.
 */
export function rbacEnforced(v?: Viewer): boolean {
  return Boolean(v?.claimed && v.kind === IdentityKind.USER);
}

/**
 * rolesEnforcedHere is whether this deployment applies roles to people at all: once somebody
 * has claimed it. Unlike rbacEnforced it doesn't depend on who is asking, so the local token
 * sees the same answer a person would.
 */
export function rolesEnforcedHere(v?: Viewer): boolean {
  return Boolean(v?.claimed);
}

/** Highest role in the list. Empty is member: a person, not an operator. */
export function canonicalRole(roles: string[] | undefined): string {
  if (roles?.includes(RoleOwner)) return RoleOwner;
  if (roles?.includes(RoleAdmin)) return RoleAdmin;
  return RoleMember;
}

/**
 * A built-in admin or owner: somebody who sees everybody's routines and issues, and who does
 * what no custom role can grant. To gate a part of the product, ask `can` instead.
 */
export function canManageInfra(v?: Viewer): boolean {
  if (!rbacEnforced(v)) return true;
  const role = canonicalRole(v?.roles);
  return role === RoleOwner || role === RoleAdmin;
}

/**
 * can is whether the viewer's roles give `area` at least `need`, as the server decides it
 * (internal/server/auth/rbac.go). Everything is allowed where roles are not enforced, and to
 * a built-in admin or owner.
 */
export function can(v: Viewer | undefined, area: string, need: Exclude<Level, "none">): boolean {
  if (!rbacEnforced(v)) return true;
  if (canManageInfra(v)) return true;
  // A server that sends no permissions is one from before custom roles: a member there could
  // do what Member gives by default.
  const perms = v?.permissions && Object.keys(v.permissions).length > 0 ? v.permissions : DEFAULT_MEMBER;
  return levelRank(perms[area]) >= levelRank(need);
}

/** Changing someone else's role. Only an owner. */
export function canManageUsers(v?: Viewer): boolean {
  if (!rbacEnforced(v)) return true;
  return canonicalRole(v?.roles) === RoleOwner;
}

export function roleLabel(role: string): string {
  switch (role) {
    case RoleOwner:
      return "Owner";
    case RoleAdmin:
      return "Admin";
    default:
      return "Member";
  }
}
