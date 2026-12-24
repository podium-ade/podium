import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { Alert } from "../ui/alert";
import { useViewer, type Viewer } from "../../lib/identity";
import { rolesEnforcedHere } from "../../lib/rbac";

/**
 * NotEnforced says, where roles and playbook access are set, that the server isn't applying
 * them yet, and what turns them on. podium-server applies a person's roles once somebody has
 * claimed the instance (auth.RestrictRBAC), whether they signed in with Tailscale or Google.
 * Before that a person is asked to claim it; whoever uses the shared token, as here, can do
 * everything, as the CLI and workers always can.
 */
export function NotEnforced({ className }: { className?: string }) {
  const viewer = useViewer();
  if (!viewer || rolesEnforcedHere(viewer)) return null;
  return (
    <div className={className}>
      <Alert variant="warn" title="Not enforced yet">
        {notEnforcedText(viewer)}
      </Alert>
    </div>
  );
}

function notEnforcedText(v: Viewer): string {
  const token = v.kind === IdentityKind.LOCAL_TOKEN;
  if (token && !v.googleAuthEnabled) {
    return "Everybody here uses the shared token, which always has full access, so roles have nobody to apply to. They apply to people who sign in with Tailscale or Google sign-in (docs/security.md), from the moment one of them claims this instance. You can set them up now.";
  }
  return "Nobody has claimed this instance yet. The first person to sign in and claim it becomes its owner, and from then on roles and playbook access apply to everybody who signs in. The shared token keeps full access.";
}
