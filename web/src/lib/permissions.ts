/**
 * The areas a role can grant, as people read them. The catalog itself is the server's
 * (internal/access, served by UserService.ListRoles with the levels each area offers); this
 * file only names and explains each area, and groups them the way the sidebar does.
 */

export type Level = "none" | "view" | "edit";

export const LEVELS: Level[] = ["none", "view", "edit"];

export function levelRank(l: string | undefined): number {
  return l === "edit" ? 2 : l === "view" ? 1 : 0;
}

export function levelLabel(l: string): string {
  return l === "edit" ? "Edit" : l === "view" ? "View" : "None";
}

export type AreaInfo = { area: string; label: string; hint: string };

export type AreaGroup = { label: string; areas: AreaInfo[] };

/** AREA_GROUPS is every area the Roles screen shows, in the sidebar's order. */
export const AREA_GROUPS: AreaGroup[] = [
  {
    label: "Work",
    areas: [
      { area: "chat", label: "Chat", hint: "Talk to an assistant, and read the conversations they are in. Edit starts and continues them." },
      { area: "tasks", label: "Tasks", hint: "Tasks and what they produced. Edit submits, cancels and retries them." },
      { area: "routines", label: "Routines", hint: "Their own scheduled jobs and reminders. Edit creates and changes them." },
      { area: "issues", label: "Issues", hint: "Linear issues they're involved in, one conversation each." },
    ],
  },
  {
    label: "Agents",
    areas: [
      { area: "assistants", label: "Assistants", hint: "Each assistant and the playbook it answers with. Edit changes them." },
      { area: "playbooks", label: "Playbooks", hint: "Steps, tools and MCP servers a playbook uses. Edit adds and changes playbooks." },
      { area: "skills", label: "Skills", hint: "Instructions assistants load on demand. Edit uploads and turns them off." },
      { area: "memory", label: "Memory", hint: "What assistants keep between chats. Edit deletes memories and picks the memory model." },
      { area: "mcp", label: "MCP servers", hint: "The organization's MCP servers. Everybody keeps their own; Edit changes the organization's." },
    ],
  },
  {
    label: "Access and compute",
    areas: [
      { area: "channels", label: "Channels", hint: "Where assistants listen and reply in Slack." },
      { area: "secrets", label: "Secrets", hint: "The organization's secrets. A person's own are always theirs; Edit sets the organization's." },
      { area: "models", label: "Models", hint: "Model providers. Everybody saves their own key; Edit sets the organization's." },
      { area: "compute", label: "Nodes, sandboxes and registries", hint: "Where work runs and the images it pulls. Edit enrolls, drains and configures them." },
    ],
  },
  {
    label: "Organization",
    areas: [
      { area: "usage", label: "Usage", hint: "Spend and activity across the organization." },
      { area: "members", label: "Members and roles", hint: "Who is here and what each role allows. Changing them is the owner's." },
      { area: "connections", label: "Connections and identity", hint: "GitHub, Slack and Linear, and whose accounts work runs on." },
      { area: "organization", label: "General settings", hint: "The organization's and the deployment's names. Everybody reads them." },
    ],
  },
];

/** areaLabel names an area, or echoes it when this build does not know it. */
export function areaLabel(area: string): string {
  for (const g of AREA_GROUPS) {
    const a = g.areas.find((x) => x.area === area);
    if (a) return a.label;
  }
  return area;
}

/** union is what several roles give together: the higher level of each area. */
export function union(perms: Record<string, string>[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of perms) {
    for (const [area, level] of Object.entries(p)) {
      if (levelRank(level) > levelRank(out[area])) out[area] = level;
    }
  }
  return out;
}

/**
 * DEFAULT_MEMBER is access.DefaultMember: what Member gives until an organization changes it.
 * lib/rbac falls back to it for a viewer whose server sent no permissions.
 */
export const DEFAULT_MEMBER: Record<string, string> = {
  chat: "edit",
  tasks: "edit",
  routines: "edit",
  issues: "view",
  assistants: "view",
  playbooks: "view",
  skills: "view",
  memory: "view",
  mcp: "view",
  channels: "view",
  secrets: "view",
  models: "view",
  compute: "view",
  usage: "view",
  members: "view",
};

/** playbookAccessKey is the query key of UserService.ListPlaybookAccess. */
export const playbookAccessKey = ["playbook-access"];

/** LEVEL_COLUMN is the width of a column of LevelToggles, and of its heading, on every screen. */
export const LEVEL_COLUMN = "w-full shrink-0 sm:w-72";

/** PLAYBOOK_LEVELS are the levels a role may have on a restricted playbook. */
export const PLAYBOOK_LEVELS = [
  { value: "none", label: "None" },
  { value: "use", label: "Use" },
  { value: "edit", label: "Use and edit" },
];

/** identityPolicyKey is the query key of AgentService.GetIdentityPolicy. */
export const identityPolicyKey = ["agent", "identity-policy"];

/**
 * refusesOutsiders is an identity policy that answers nobody outside Podium, on Slack or on
 * Linear: a playbook's rule for outsiders then never comes into play.
 */
export function refusesOutsiders(p: { slackOutsiders?: string; linearOutsiders?: string } | undefined): boolean {
  return p !== undefined && p.slackOutsiders === "refuse" && p.linearOutsiders === "refuse";
}
