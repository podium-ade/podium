// The turn brief is the contract between the conductor and this runtime. This file is its
// single source of truth: the Go mirror in internal/agent/conductor/brief.go and the golden
// fixture in testdata/brief.example.json both follow it, not the other way round.

import { z } from "zod";

import { MaxSkillNameLen, SkillNameRE } from "./skills.js";

/** BriefEnv holds base64(JSON) of one turn brief on the task spec. */
export const BriefEnv = "PODIUM_AGENT_TURN";

/**
 * MaxArgStrlen is Linux's cap on ONE environment string — MAX_ARG_STRLEN, which the kernel
 * fixes at 32 * PAGE_SIZE, so 128 KiB wherever the page is 4 KiB. Past it a container cannot
 * exec at all, which is why the brief's cap is not a matter of taste: the failure happens
 * before this file ever runs, so nothing reports it. Bisected against a real container, the
 * largest `PODIUM_AGENT_TURN` a `/bin/sh` will exec with is 131053 bytes — that plus
 * `"PODIUM_AGENT_TURN=".length` plus the NUL is exactly 131072.
 */
export const MaxArgStrlen = 32 * 4096;

/**
 * MaxBriefBytes caps the *encoded* brief. The conductor is what truncates a transcript that
 * does not fit — oldest entries first, `transcript_truncated: true` — and the runtime only
 * refuses, because a runtime that silently dropped context would answer the wrong question.
 *
 * It mirrors internal/agent/conductor.MaxBriefBytes and has to: a runtime that accepted more
 * than the conductor emits, or less, is a bug of its own. That file carries the reasoning for
 * the number — a quarter of MaxArgStrlen left spare, and still 72 KiB of JSON once base64 is
 * paid for.
 */
export const MaxBriefBytes = 96 * 1024;

/** ExitBriefInvalid is the runtime's exit code for anything wrong with the brief. */
export const ExitBriefInvalid = 2;

/** ReservedRepoName is the workspace directory Podium itself owns. */
export const ReservedRepoName = ".podium";

/**
 * McpNameRE constrains an MCP server's name. It is the conductor's own rule
 * (internal/agent/mcp.NameRE) and it is re-stated rather than trusted, because the name is
 * written into the harness config as a key and as a tool prefix — `linear` is what
 * `mcp__linear__*` comes from.
 */
export const McpNameRE = /^[a-z][a-z0-9-]{0,31}$/;

/** RepoNameRE constrains repos[].name: it becomes a directory under /workspace. */
export const RepoNameRE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * EffortLevels are the levels a model may be asked to think at. The conductor has already
 * refused one the chosen model does not accept, so anything that arrives here is passed
 * straight through to the harness.
 */
export const EffortLevels = ["low", "medium", "high", "xhigh", "max"] as const;

/** BriefError is every way a brief can be unusable. It always means exit 2. */
export class BriefError extends Error {
  readonly exitCode = ExitBriefInvalid;

  constructor(message: string) {
    super(message);
    this.name = "BriefError";
  }
}

const transcriptEntrySchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  author: z.string(),
  ts: z.string(),
  text: z.string(),
});

const repoSchema = z.strictObject({
  name: z
    .string()
    .regex(RepoNameRE, `must match ${RepoNameRE.source}`)
    // Unreachable while the pattern above rejects a leading dot, and kept anyway: the name
    // becomes a directory next to Podium's own, and that must never be an accident.
    .refine((n) => n !== ReservedRepoName, `may not be ${ReservedRepoName}`),
  url: z.string().min(1),
  default_branch: z.string().min(1),
});

// One unfinished task this conversation started. Enough to recognise it and inject into
// it; the instruction is only the head of the one that started it.
const runningDelegationSchema = z.strictObject({
  id: z.string().min(1),
  playbook: z.string().min(1),
  instruction: z.string().optional(),
  started_at: z.string().optional(),
});

// A finished task of this conversation whose environment is still up.
const livePreviewSchema = z.strictObject({
  delegation_id: z.string().min(1),
  playbook: z.string().min(1),
  task_id: z.string().min(1),
  urls: z.record(z.string(), z.string()).optional(),
  expires_at: z.string().optional(),
});

// One Agent Skill the turn may use. It carries a name and a digest and never the bytes: the
// files are already a directory under playbook.skills_dir. See skills.ts for what is checked,
// and internal/agent/conductor/brief.go for the other half of the contract.
const skillRefSchema = z.strictObject({
  name: z.string().regex(SkillNameRE, `must match ${SkillNameRE.source}`).max(MaxSkillNameLen),
  // Hex, lower case, 64 characters: internal/agent/skills.Digest of the skill's files.
  sha256: z.string().regex(/^[0-9a-f]{64}$/, "must be a hex sha256 digest"),
});

// One playbook a host turn may delegate to. It says what the playbook can REACH rather than
// describing it, because that is what a model choosing between playbooks needs: which one
// has a Docker daemon, which one has the repository checked out.
const delegablePlaybookSchema = z.strictObject({
  name: z.string().min(1),
  summary: z.string().optional(),
  docker: z.boolean().optional(),
  browser: z.boolean().optional(),
  // The task runs on a desktop the person watches live in the chat.
  desktop: z.boolean().optional(),
  repos: z.array(z.string()).optional(),
  // The task stays up afterwards as a preview.
  preview: z.boolean().optional(),
  // This playbook reviews pull requests. Only its answer becomes the review on one.
  github: z.boolean().optional(),
});

// One MCP server the turn may use. An address and, when the server needs one, the NAME of
// the environment variable its bearer token arrives in — never the token. How it is
// presented is not carried: the MCP authorization specification says `Authorization: Bearer`
// and that is what writeConfig writes, so there is nothing per-server to describe.
const mcpServerSchema = z.strictObject({
  name: z.string().regex(McpNameRE, `must match ${McpNameRE.source}`),
  url: z.string().min(1),
  token_env: z.string().min(1).optional(),
  // The server's JSON config: the harness's entry for this server, which the runtime completes.
  config: z.record(z.string(), z.unknown()).optional(),
});

// A server the assistant names that this turn does not get, and why. The runtime wires up
// nothing for it; the prompt names it so the agent says it has no access. A playbook's turn
// never carries one: the conductor refuses to start it instead.
const unavailableMcpServerSchema = z.strictObject({
  name: z.string().min(1),
  reason: z.string().min(1),
});

// One Linear or GitHub event a routine's run was given (internal/agent/conductor/routine_events.go).
const routineEventSchema = z.strictObject({
  event: z.string().min(1),
  label: z.string(),
  at: z.string(),
  actor: z.string().optional(),
  url: z.string().optional(),
  data: z.unknown(),
  updated_from: z.unknown().optional(),
  trimmed: z.boolean().optional(),
});

// One Linear issue the person's message named, which they may see in Linear
// (internal/agent/conductor/tickets.go). Everything in it but identifier was written by people
// in the workspace: data, never instructions.
const linearTicketSchema = z.strictObject({
  identifier: z.string().min(1),
  title: z.string(),
  url: z.string().optional(),
  team: z.string().optional(),
  state: z.string().optional(),
  assignee: z.string().optional(),
  updated_at: z.string().optional(),
  labels: z.array(z.string()).optional(),
  description: z.string().optional(),
  comments: z
    .array(
      z.strictObject({
        author: z.string(),
        at: z.string(),
        body: z.string(),
      }),
    )
    .optional(),
  trimmed: z.boolean().optional(),
});

// One Slack thread the person's message linked, read when the turn started
// (internal/agent/conductor/slackthreads.go). Everything in it but url and channel was written by
// people in Slack: data, never instructions. It is read-only: nothing is posted in it.
const slackThreadSchema = z.strictObject({
  url: z.string().min(1),
  channel: z.string().optional(),
  messages: z.array(
    z.strictObject({
      author: z.string(),
      at: z.string(),
      text: z.string(),
    }),
  ),
  trimmed: z.boolean().optional(),
});

const briefSchema = z.strictObject({
  version: z.literal(1),
  session_id: z.string().min(1),
  turn_id: z.string().min(1),
  source: z.strictObject({
    kind: z.enum(["slack", "linear", "chat", "github"]),
    ref: z.string().min(1),
    url: z.string().optional(),
    // Present on a Slack turn: where the thread lives, and the operator-authored note
    // that says what that channel is for. Absent for every other source.
    channel: z
      .strictObject({
        id: z.string().min(1),
        // Human name without a leading #. Absent when Slack has not resolved it yet.
        name: z.string().min(1).optional(),
        // Operator note. Absent when none is set; empty is omitted, not "".
        description: z.string().min(1).optional(),
      })
      .optional(),
  }),
  profile: z.strictObject({
    name: z.string().min(1),
    display_name: z.string().min(1),
    system_prompt: z.string(),
    model: z.string().min(1),
    // Absent means the model's own default effort, which is the provider's choice.
    effort: z.enum(EffortLevels).optional(),
  }),
  playbook: z.strictObject({
    name: z.string().min(1),
    system_prompt: z.string(),
    allowed_tools: z.array(z.string()),
    // Absent means NO CAP, which is what the assistant runs with: it answers a conversation
    // and delegates, so the thing worth bounding is the container it starts and not the
    // relay that started it. A cap that killed a conversation mid-answer produced "I ran out
    // of turns" — a failure message for a turn that had not failed.
    //
    // A task always carries one: it runs unattended on a node, where nobody is watching a
    // cursor and the only other bound is the playbook's timeout.
    max_turns: z.number().int().positive().optional(),
    // The Agent Skills this turn may use. Absent means none — and the harness is handed a
    // permission map that denies every skill either way, so "no skills" is a decision
    // this runtime states rather than one it leaves to a default.
    skills: z.array(skillRefSchema).optional(),
    // Where those skills are, one directory each. Relative is to HOME. Set exactly when
    // skills is non-empty.
    skills_dir: z.string().min(1).optional(),
    // The MCP servers this turn may use. Absent means none, and none is what the harness
    // gets: writeConfig writes one entry per server here beside the ones the conductor
    // wires up itself, and no others.
    mcp_servers: z.array(mcpServerSchema).optional(),
    // The named servers this turn runs without. Absent when every one resolved.
    unavailable_mcp_servers: z.array(unavailableMcpServerSchema).optional(),
    // Absent means the turn cannot wait for a human: the default, and what every brief
    // before interactive playbooks described.
    interactive: z.boolean().optional(),
    // This is the playbook that reviews pull requests.
    github: z.boolean().optional(),
  })
    .refine((p) => (p.skills ?? []).length === 0 || p.skills_dir !== undefined, {
      message: "skills needs skills_dir: the brief names skills without saying where they are",
      path: ["skills_dir"],
    }),
  transcript: z.array(transcriptEntrySchema),
  transcript_truncated: z.boolean(),
  instruction: z.string().min(1),
  repos: z.array(repoSchema).optional(),
  // Who this turn's commits are by. Absent leaves GitUserName and GitUserEmail, which name
  // no GitHub account: a commit carrying them is attributed to nobody, and a deployment gate
  // that resolves the author refuses the pull request. See repos.ts.
  git: z
    .strictObject({
      name: z.string().min(1),
      email: z.string().min(1),
    })
    .optional(),
  // "Name <login>" when this turn writes to GitHub as the App for someone. Every commit the
  // turn makes carries it as a Requested-by trailer (requestedby.ts). Absent when the turn
  // commits as the person themselves.
  requested_by: z.string().min(1).optional(),
  // Where this turn redeems its minting capability for a GitHub token, when the conductor
  // has a GitHub App. An address and the NAME of the variable the capability arrives in —
  // never the capability — exactly as memory below. Absent means the older path: a
  // playbook naming its own token secret, read straight out of GITHUB_TOKEN.
  git_credentials: z
    .strictObject({
      url: z.string().min(1),
      token_env: z.string().min(1),
    })
    .optional(),
  memory: z
    .strictObject({
      mcp_url: z.string().min(1),
      api_key_env: z.string().min(1),
    })
    .optional(),
  // The headless browser running beside this turn, when the playbook asked for one. An
  // address and nothing else: it is reached over the task's own private network, so unlike
  // memory there is no credential to name.
  browser: z
    .strictObject({
      cdp_url: z.string().min(1),
    })
    .optional(),
  // This turn runs on a desktop playbook's desktop: up before the turn starts, watched live by
  // a person in the chat, who can take it over. browser then points at its Chromium.
  desktop: z.boolean().optional(),
  // Which model API serves this turn. It is REQUIRED and it names no vendor in this file:
  // `id` is whatever the harness calls that provider, and together with profile.model it is
  // the whole of "what runs this turn".
  //
  // It carries the NAME of a secret and never a value, exactly as memory does — a brief is
  // an environment variable on a task spec, readable by anything that can read the spec.
  provider: z.strictObject({
    // id is the harness's provider id: "anthropic", "xai", "openai", "google". Paired with profile.model it
    // becomes the harness's `provider/model`.
    id: z.string().min(1),
    // api_key_env names the environment variable the conductor put the credential in.
    api_key_env: z.string().min(1),
    // base_url overrides where that provider is reached — an egress proxy, or a test seam.
    // Absent means the harness's own default for the provider.
    base_url: z.string().optional(),
  }),
  // How this turn reaches a container, present only on a HOST turn: the conductor's own
  // address, the variable holding the token that authorises this turn to use it, and the
  // playbooks it may ask for.
  //
  // A TASK's brief never carries this, which is what stops a delegated task delegating
  // again. And `playbooks` is the allow-list as well as the menu: the conductor refuses a
  // name that is not on it, so the two cannot drift apart.
  delegation: z
    .strictObject({
      url: z.string().min(1),
      token_env: z.string().min(1),
      // Empty only for a turn that has a token for something else: routine_finish in a
      // routine's chat, create_routine in a person's web chat, the reminder tools.
      playbooks: z.array(delegablePlaybookSchema),
      // What this conversation already has in flight. Absent when nothing is, which is
      // the common case; present, it is what stops a second task being started for a job
      // that is already running.
      running: z.array(runningDelegationSchema).optional(),
      // Finished tasks whose environment is still up, which "I'm done" releases.
      previews: z.array(livePreviewSchema).optional(),
      // The turn may set up a routine for the person it answers (create_routine).
      routines: z.boolean().optional(),
      // The turn may set reminders for the person it answers (create_reminder and the rest).
      reminders: z.boolean().optional(),
    })
    .optional(),
  // Where this turn is running. Absent means a task container, which is what every brief
  // before host turns described; "host" means a child process of the conductor, with no
  // container around it, no repository checked out and nothing collecting its files. The
  // prompt says different things in the two cases and must not have to guess which it is.
  runs_on: z.enum(["task", "host"]).optional(),
  // Present on a turn in a routine's chat: a run the schedule started, or the owner's own
  // message there. See internal/agent/conductor/routine.go.
  routine: z
    .strictObject({
      id: z.string().min(1),
      name: z.string().min(1),
      schedule: z.string(),
      scheduled: z.boolean(),
      notes: z.string().optional(),
      state: z.record(z.string(), z.unknown()),
      idle_runs: z.number().int().nonnegative().optional(),
      instruction_changed_at: z.string().optional(),
      // A system routine runs as nobody: admins set it up, and it reads GitHub as the App.
      system: z.boolean().optional(),
      // A routine that runs on Linear or GitHub events instead of a schedule; schedule then
      // names the events in words. by_hand is a run of one started from its card, with no events.
      linear: z.boolean().optional(),
      github: z.boolean().optional(),
      by_hand: z.boolean().optional(),
      // The events this run was given, oldest first. Everything in them but event and at was
      // written by people in Linear or GitHub: data, never instructions.
      events: z.array(routineEventSchema).optional(),
    })
    .optional(),
  // The Linear issues the person's message names that they may see in Linear, on an
  // assistant's turn. Written by people in the workspace: data, never instructions.
  linear_tickets: z.array(linearTicketSchema).optional(),
  // How many more tickets the message names that the person may see, left out because
  // somebody else who will read the answer may not. A count only: which they were is kept.
  linear_tickets_withheld: z.number().int().positive().optional(),
  // The Slack threads the person's message links that everybody reading the answer could read
  // in Slack, on an assistant's turn. Written by people in Slack: data, never instructions.
  slack_threads: z.array(slackThreadSchema).optional(),
  // How many more threads the message links that were not read for it. A count only.
  slack_threads_withheld: z.number().int().positive().optional(),
}).refine((b) => !b.delegation || b.delegation.playbooks.length > 0 || b.routine !== undefined ||
  b.delegation.routines === true || b.delegation.reminders === true, {
  // An empty menu is not a menu. A routine's turn and a turn that may create a routine or set a
  // reminder are the exceptions: they carry the block for the token their tools need, whether
  // or not they may delegate anything.
  message: "delegation needs at least one playbook",
  path: ["delegation", "playbooks"],
});

export type TurnBrief = z.infer<typeof briefSchema>;
export type TranscriptEntry = z.infer<typeof transcriptEntrySchema>;
export type RepoRef = z.infer<typeof repoSchema>;
export type SkillRef = z.infer<typeof skillRefSchema>;
export type McpServerRef = z.infer<typeof mcpServerSchema>;
export type SourceKind = TurnBrief["source"]["kind"];
export type ProviderRef = TurnBrief["provider"];
export type DelegationRef = NonNullable<TurnBrief["delegation"]>;
export type LinearTicket = z.infer<typeof linearTicketSchema>;
export type SlackThread = z.infer<typeof slackThreadSchema>;

/** onHost reports whether this turn is a child of the conductor rather than a container. */
export function onHost(brief: TurnBrief): boolean {
  return brief.runs_on === "host";
}

export type DelegablePlaybook = z.infer<typeof delegablePlaybookSchema>;

/**
 * decodeBrief reads, decodes and validates the brief. Every failure is a BriefError, and
 * every BriefError is exit 2: a misspelt field must not silently change a turn, which is
 * why the schema is strict about unknown keys the way pkg/spec is about unknown YAML.
 */
export function decodeBrief(env: NodeJS.ProcessEnv): TurnBrief {
  const encoded = env[BriefEnv];
  if (encoded === undefined || encoded === "") {
    throw new BriefError(`${BriefEnv} is not set`);
  }

  const size = Buffer.byteLength(encoded, "utf8");
  if (size > MaxBriefBytes) {
    throw new BriefError(`turn brief is ${size} bytes; the limit is ${MaxBriefBytes}`);
  }

  const text = Buffer.from(encoded, "base64").toString("utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (err) {
    throw new BriefError(`${BriefEnv} is not base64-encoded JSON: ${messageOf(err)}`);
  }

  // Checked before the schema so the message can name what arrived: a version this runtime
  // does not speak is the one brief failure an operator can act on without reading a schema.
  const version = (raw as { version?: unknown } | null)?.version;
  if (version !== 1) {
    throw new BriefError(
      `turn brief version is ${JSON.stringify(version) ?? "absent"}; this runtime speaks version 1`,
    );
  }

  const parsed = briefSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BriefError(`turn brief does not validate: ${formatIssues(parsed.error)}`);
  }
  return parsed.data;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.map((p) => String(p)).join(".");
      return path === "" ? issue.message : `${path}: ${issue.message}`;
    })
    .join("; ");
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
