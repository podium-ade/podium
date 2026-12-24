import { createContext, useContext } from "react";
import { IdentityKind, type WhoAmIResponse } from "../gen/podium/v1/identity_pb";

/** Viewer is the answer to WhoAmI, in the shape the shell actually renders. */
export type Viewer = {
  login: string;
  displayName: string;
  kind: IdentityKind;
  /** True when this control plane has a conductor and proxies its API. */
  agentEnabled: boolean;
  serverVersion: string;
  roles: string[];
  claimed: boolean;
  hostedDomain: string;
  canClaim: boolean;
  googleAuthEnabled: boolean;
  claimDomain: string;
  pictureUrl: string;
  /** What OrganizationService calls this deployment ("Acme AI"); empty when never set. See lib/brand. */
  deploymentName?: string;
  /** The organization this deployment serves ("Acme Corp"); empty when never set. */
  organizationName?: string;
  /**
   * What this person's roles allow, area to "none" | "view" | "edit" (lib/permissions). Empty
   * when roles are not enforced on them, and lib/rbac then gates nothing, as the server does.
   */
  permissions?: Record<string, string>;
};

export function viewerFrom(res: WhoAmIResponse): Viewer {
  return {
    login: res.login,
    displayName: res.displayName,
    kind: res.kind,
    // A server built before this field existed sends nothing, and proto3 reads that as
    // false — which is the right answer: it has no conductor to proxy.
    agentEnabled: res.agentEnabled,
    serverVersion: res.serverVersion,
    roles: res.roles ?? [],
    claimed: res.claimed,
    hostedDomain: res.hostedDomain,
    canClaim: res.canClaim,
    googleAuthEnabled: res.googleAuthEnabled,
    claimDomain: res.claimDomain,
    pictureUrl: res.pictureUrl,
    deploymentName: res.deploymentName,
    organizationName: res.organizationName,
    permissions: res.permissions ?? {},
  };
}

/**
 * How the viewer should be labelled in the header, and what to say about it on hover.
 *
 * A KindUser is a real person: Tailscale named them, or they signed in with Google Workspace.
 * Under the local transport there is no per-user identity at all — every caller is the shared
 * bearer token — and saying "local" is the honest rendering of that.
 */
export function viewerLabel(v: Viewer | undefined): { text: string; title: string } {
  if (!v) return { text: "-", title: "identity unknown" };
  switch (v.kind) {
    case IdentityKind.USER:
      return {
        text: v.displayName || v.login,
        title: v.hostedDomain
          ? `signed in as ${v.login} (${v.hostedDomain})`
          : `signed in as ${v.login}`,
      };
    case IdentityKind.NODE:
      return { text: v.login, title: "a node, identified by its Tailscale ACL tag" };
    case IdentityKind.LOCAL_TOKEN:
      return {
        text: "local",
        title: "local transport: the shared bearer token has no per-user identity",
      };
    default:
      return { text: v.login || "-", title: "identity unknown" };
  }
}

export const ViewerContext = createContext<Viewer | undefined>(undefined);

export function useViewer(): Viewer | undefined {
  return useContext(ViewerContext);
}
