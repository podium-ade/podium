import { Code, ConnectError, createClient, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import { AgentService } from "../gen/podium/agent/v1/agent_pb";
import { NodeAdminService } from "../gen/podium/v1/admin_pb";
import { AuditService } from "../gen/podium/v1/audit_pb";
import { OrganizationService } from "../gen/podium/v1/organization_pb";
import { ArtifactService } from "../gen/podium/v1/artifact_pb";
import { IdentityService } from "../gen/podium/v1/identity_pb";
import { RegistryService } from "../gen/podium/v1/registry_pb";
import { SandboxProviderService } from "../gen/podium/v1/sandbox_pb";
import { SecretService } from "../gen/podium/v1/secret_pb";
import { SnapshotService } from "../gen/podium/v1/snapshot_pb";
import { TaskService } from "../gen/podium/v1/task_pb";
import { UserService } from "../gen/podium/v1/user_pb";
import { getToken, notifyRejected } from "./auth";

// The tailnet transport wants no header at all — identity comes from the connection — so the
// interceptor only adds one when a dev token has actually been entered.
const bearer: Interceptor = (next) => async (req) => {
  const token = getToken();
  if (token) req.header.set("Authorization", `Bearer ${token}`);
  try {
    return await next(req);
  } catch (err) {
    if (isUnauthenticated(err)) notifyRejected();
    throw err;
  }
};

export function isUnauthenticated(err: unknown): boolean {
  return err instanceof ConnectError && err.code === Code.Unauthenticated;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ConnectError) return err.rawMessage;
  if (err instanceof Error) return err.message;
  return String(err);
}

const transport = createConnectTransport({
  baseUrl: "/",
  interceptors: [bearer],
});

export const tasks = createClient(TaskService, transport);
export const admin = createClient(NodeAdminService, transport);
export const identity = createClient(IdentityService, transport);
export const secrets = createClient(SecretService, transport);
export const registries = createClient(RegistryService, transport);
export const sandboxProviders = createClient(SandboxProviderService, transport);
export const artifacts = createClient(ArtifactService, transport);
export const snapshots = createClient(SnapshotService, transport);
export const users = createClient(UserService, transport);
export const organization = createClient(OrganizationService, transport);
export const audit = createClient(AuditService, transport);
// The conductor's own service, on the SAME transport: podium-server reverse-proxies
// /podium.agent.v1.AgentService/ to it, so the bearer interceptor and the 401 re-gate above
// keep working and the page still only ever talks to its own origin.
export const agent = createClient(AgentService, transport);

/**
 * The exact message podium-server's proxy answers with when podium-agent cannot be dialled.
 * Both sides are Code.Unavailable — "the conductor is down" and "the conductor could not
 * reach Anthropic" are different sentences to an operator, and the message is the only thing
 * that tells them apart.
 */
export const AGENT_UNREACHABLE = "podium-agent is not reachable";

export function isAgentUnreachable(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.Unavailable &&
    err.rawMessage === AGENT_UNREACHABLE
  );
}

/**
 * The exact message the conductor answers a memory call with when the memory service
 * (Hindsight) does not answer. internal/agent/api/memory.go's memoryUnreachable is the other
 * half; change both together.
 */
export const MEMORY_UNREACHABLE = "the memory service is not answering";

export function isMemoryUnreachable(err: unknown): boolean {
  return (
    err instanceof ConnectError &&
    err.code === Code.Unavailable &&
    err.rawMessage === MEMORY_UNREACHABLE
  );
}

/** connectCode exposes the Connect status code so a screen can react to one by name. */
export function connectCode(err: unknown): Code | undefined {
  return err instanceof ConnectError ? err.code : undefined;
}

export { Code };
