import { Alert } from "../ui/alert";
import { useViewer } from "../../lib/identity";
import { rolesEnforcedHere } from "../../lib/rbac";

/**
 * NotEnforced says, where roles and playbook access are set, that the server isn't applying
 * them yet, and what turns them on. podium-server checks a person's roles only once Google
 * sign-in is set up and an owner has claimed the instance (auth.RestrictRBAC); until then
 * everybody who reaches it can do everything, whatever these screens say.
 */
export function NotEnforced({ className }: { className?: string }) {
  const viewer = useViewer();
  if (!viewer || rolesEnforcedHere(viewer)) return null;
  return (
    <div className={className}>
      <Alert variant="warn" title="Not enforced yet">
        {viewer.googleAuthEnabled
          ? "Roles and playbook access apply once an owner claims this instance from the sign-in page. Until then, everybody signed in can do everything."
          : "Roles and playbook access apply once Google sign-in is set up on the server (docs/security.md) and an owner claims this instance. Until then, everybody who can reach it can do everything. You can set them up now, and they apply from that moment."}
      </Alert>
    </div>
  );
}
