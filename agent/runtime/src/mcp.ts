// The MCP server a host turn delegates through.
//
// It is a second entrypoint of this same runtime (dist/mcp.js), spawned by the harness as a
// local MCP server — the same shape as the browser's chrome-devtools-mcp, and for the same
// reason: the thing speaking MCP runs beside the turn, and what it drives is somewhere else.
// Here "somewhere else" is the conductor, over loopback (delegate.ts).
//
// The protocol is implemented here rather than taken from a package. MCP's stdio transport
// is newline-delimited JSON-RPC 2.0 and the surface a tool server needs is four methods —
// initialize, tools/list, tools/call and ping — so a dependency would have cost this image
// ninety packages to save a hundred lines, in a runtime that deliberately carries one.
//
// Nothing here interprets a tool result. The conductor decides what a turn may delegate to
// and refuses anything else; this hands the model's words over and hands the answer back.

import { createInterface } from "node:readline";

import { Client, DelegateError, forPersonResult, type Delegation, type StartedChat } from "./delegate.js";
import { isEntrypoint } from "./entry.js";

/** ProtocolVersion is what this server speaks when a client asks for nothing else. MCP
 * negotiates by date; a client that names a version it can speak gets its own echoed back,
 * which is what the specification asks a server to do for a version it supports. */
export const ProtocolVersion = "2025-06-18";

/** SupportedProtocols are the versions this server will echo. Anything else gets
 * ProtocolVersion, and the client decides whether it can live with that — which is what
 * opencode does: 1.19.5 asked for 2025-11-25, is answered with an older one, and carries
 * on to tools/list. The list is what has been seen rather than what is imaginable. */
export const SupportedProtocols = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

/** ServerName prefixes every tool the harness sees, so it is also what a playbook's tool
 * list and the conductor's fence agree to call these. */
export const ServerName = "podium";

/** UrlFlag is how the conductor's address arrives. The TOKEN does not: it comes from the
 * environment, because an argument is visible in a process list. */
export const UrlFlag = "--url";

/** RoutineFlag says the turn is in a routine's chat, which adds routine_finish. */
export const RoutineFlag = "--routine";

/** CreateRoutineFlag says the turn may set up a routine for the person (create_routine). */
export const CreateRoutineFlag = "--create-routine";

/** RemindersFlag says the turn may set reminders for the person (create_reminder and the rest). */
export const RemindersFlag = "--reminders";

/** NoPlaybooksFlag says the turn has nothing to delegate to, which leaves the delegation tools
 * out: the token is there for routine_finish or create_routine alone. */
export const NoPlaybooksFlag = "--no-playbooks";

/** TokenEnv holds the turn's token. It matches conductor.TurnTokenEnv. */
export const TokenEnv = "PODIUM_TURN_TOKEN";

/** JSON-RPC error codes this server uses. -32602 and -32601 are the specification's; a tool
 * that fails answers with an ordinary result carrying isError, which is what MCP asks for so
 * a model can read the failure rather than the transport swallowing it. */
const InvalidParams = -32602;
const MethodNotFound = -32601;

/** ToolDefinition is one tool as tools/list reports it. */
interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** tools is the whole surface. The descriptions are written for the model that reads them:
 * each one says when to reach for the tool and what it costs, because a model choosing
 * between answering directly and starting a container needs to know the difference. */
export const tools: ToolDefinition[] = [
  {
    name: "delegate",
    description:
      "Run work in a Podium task, on a machine with a repository checked out and, depending " +
      "on the playbook, a Docker daemon and a browser. Use it for anything you cannot do " +
      "from this conversation: reading or changing a repository, running a build or a test " +
      "suite, driving a browser, or any command at all. Returns immediately with a " +
      "delegation id — the task then runs for minutes or hours, and its progress and its " +
      "answer appear in this conversation as they happen, so do not repeat them. Poll " +
      "check_delegation for the outcome. The instruction is the ONLY thing the task is told " +
      "beyond this conversation's transcript, so write it as a complete brief.",
    inputSchema: {
      type: "object",
      properties: {
        playbook: {
          type: "string",
          description: "One of the playbooks your brief listed under delegation.playbooks.",
        },
        instruction: {
          type: "string",
          description: "The complete brief for the task: what to do, and how you will know it worked.",
        },
        read_only: {
          type: "boolean",
          description:
            "True when the task only reads — to answer a question about the code. It starts " +
            "from this conversation's workspace and keeps nothing it changes, so it never waits " +
            "for, or interrupts, a task that is changing that workspace.",
        },
      },
      required: ["playbook", "instruction"],
      additionalProperties: false,
    },
  },
  {
    name: "check_delegation",
    description:
      "Where a delegated task has got to, and its answer once it has one. status is " +
      "running, succeeded, failed, lost, cancelled or timeout. While it is running you also " +
      "get the last thing the task said, which is how you tell work from a hang. A task can " +
      "take a long time: poll rather than waiting, and tell the person what it is doing.",
    inputSchema: {
      type: "object",
      properties: { delegation_id: { type: "string" } },
      required: ["delegation_id"],
      additionalProperties: false,
    },
  },
  {
    name: "list_delegations",
    description:
      "Delegated tasks of this conversation: everything this turn started, plus any still " +
      "running from an earlier turn. Use it to find an in-flight task before injecting.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "inject_delegation",
    description:
      "Send more instruction into a running delegated task of this conversation, as a new " +
      "user message in the same container. Use it when the person is correcting or adding " +
      "to work already in flight — \"actually change xyz\", \"use main\" — instead of " +
      "starting a second task. The workspace is kept. The task must still be running.",
    inputSchema: {
      type: "object",
      properties: {
        delegation_id: { type: "string" },
        text: {
          type: "string",
          description: "What the person said, as the task should hear it.",
        },
      },
      required: ["delegation_id", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_delegation",
    description:
      "Stop a delegated task. Use it when the work is no longer wanted or is plainly stuck — " +
      "a task nobody is waiting for still holds a machine and still costs money. A task that has " +
      "already answered and is only waiting for a follow-up is told to stop waiting instead: it " +
      "ends as finished, and its answer stands.",
    inputSchema: {
      type: "object",
      properties: {
        delegation_id: { type: "string" },
        reason: { type: "string", description: "Why, for the operator's log. Optional." },
      },
      required: ["delegation_id"],
      additionalProperties: false,
    },
  },
  {
    // The conductor's chat host offers the same tool in the same words
    // (internal/agent/conductor/startchat.go, StartChatTool).
    name: "start_chat",
    description:
      "Open a NEW Podium chat for a piece of work that deserves its own conversation — a triage, " +
      "an incident, a design discussion — and invite people into it. The chat belongs to the person " +
      "who asked you, starts with your opening message, and links back to this conversation. Returns " +
      "the link: put it in your answer as a markdown link, e.g. \"Starting a triage — [click here to " +
      "join](<url>)\". Use it only when the person asks for a separate conversation or plainly wants " +
      "others brought in; otherwise answer here. share_with is Podium people by email; access " +
      "\"members\" lets every Podium member find it, \"link\" lets anyone with the link in.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The new chat's name. 3–6 words." },
        opening: {
          type: "string",
          description:
            "Your first message in the new chat: what it is for, what is known so far, and what happens next. " +
            "Markdown. It is all the new chat starts from.",
        },
        share_with: {
          type: "array",
          items: { type: "string" },
          description: "Podium people to invite, by email address. Optional.",
        },
        access: {
          type: "string",
          enum: ["restricted", "members", "link"],
          description:
            "Who else may open it. restricted (default): only the people named. members: every Podium member. " +
            "link: anyone with the link.",
        },
        role: {
          type: "string",
          enum: ["editor", "viewer"],
          description: "What the people invited may do. editor (default) may write and ask you; viewer may read.",
        },
      },
      required: ["title", "opening"],
      additionalProperties: false,
    },
  },
  {
    name: "release_preview",
    description:
      "Take down the preview a finished delegated task left up — its containers and its " +
      "URLs. Use it when the person says they are done with it.",
    inputSchema: {
      type: "object",
      properties: { delegation_id: { type: "string" } },
      required: ["delegation_id"],
      additionalProperties: false,
    },
  },
];

/** routineFinishTool ends a routine run. The conductor's chat host offers the same tool in
 * the same words (internal/agent/conductor/routine.go, RoutineFinishTool). */
export const routineFinishTool: ToolDefinition = {
  name: "routine_finish",
  description:
    'End this routine run, once, as your last step. status "idle" means there was nothing to do: ' +
    "what you write stays in the routine's chat quietly, is not shown to later runs, and the person is not " +
    "notified, so use it whenever the run found nothing " +
    'worth telling them. status "done" means you did or found something: your answer is kept in the ' +
    "routine's chat. summary is one line for the run list. state, when given, REPLACES the routine's " +
    "state — the exact facts the next run needs (what you already handled, by id) — so pass the whole " +
    "object, not a change. propose_note suggests a standing instruction for the owner to accept.",
  inputSchema: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["idle", "done"],
        description: "idle: nothing to do, nothing is kept. done: you did or found something worth keeping.",
      },
      summary: { type: "string", description: 'One line about this run, e.g. "3 new PRs, 1 failing".' },
      state: {
        type: "object",
        description:
          "The routine's whole state after this run. Optional; leave it out to keep the state as it is. At most 16 KB.",
      },
      propose_note: {
        type: "string",
        description:
          "A standing instruction the person gave or that you think should hold for every run. Optional; the owner " +
          "accepts or dismisses it.",
      },
    },
    required: ["status", "summary"],
    additionalProperties: false,
  },
};

/** createRoutineTool sets up a routine for the person. The conductor's chat host offers the
 * same tool in the same words (internal/agent/conductor/routine.go, CreateRoutineTool). */
export const createRoutineTool: ToolDefinition = {
  name: "create_routine",
  description:
    "Set up a routine for the person you are talking to: a job an assistant does again on a " +
    "schedule, with nobody present, in a chat of its own where its answers land. Use it only when they " +
    'ask for recurring WORK ("every morning summarise…", "keep an eye on…"), never to be reminded of ' +
    "something, which is create_reminder however often it repeats, and when you have " +
    "agreed what it does and when; ask first if either is unclear. instruction is the complete brief for " +
    "ONE run, written to the assistant in the second person: what to look at, what to do, what to " +
    "report, and to report nothing when there is nothing new — it will not see this conversation. " +
    "schedule is a five-field cron expression in timezone, never more often than every 15 minutes. " +
    "The routine is theirs; they can pause, edit or delete it on the Routines page.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: '2-5 words, e.g. "Failing PR digest".' },
      instruction: {
        type: "string",
        description: "The complete brief for one run, self-contained: the run does not see this conversation.",
      },
      schedule: {
        type: "string",
        description: 'Five-field cron, e.g. "0 9 * * 1-5" for weekdays at 09:00. At most every 15 minutes.',
      },
      timezone: {
        type: "string",
        description:
          'IANA timezone the schedule is read in, e.g. "America/Toronto". Ask the person when the time of day ' +
          "matters and you do not know it. Empty is UTC.",
      },
      notes: {
        type: "string",
        description: 'Standing instructions the person gave, one per line starting "- ". Optional.',
      },
    },
    required: ["name", "instruction", "schedule"],
    additionalProperties: false,
  },
};

/** reminderTools set, list, cancel and move the person's reminders. The conductor's chat host
 * offers the same tools in the same words (internal/agent/conductor/reminder_tools.go). */
export const reminderTools: ToolDefinition[] = [
  {
    name: "create_reminder",
    description:
      "Set a reminder for the person you are talking to: something they asked to be TOLD, " +
      'once ("remind me tomorrow at 9 to…", "ping me in an hour about…") or again and again ("remind me every ' +
      'day at 9 to check PRs"). Each time it is said in this conversation and put in their Podium inbox. Give the ' +
      'time as `in` ("90m", "2h", "3d", "1w"), as `at` with `timezone`, or, for one that repeats, as ' +
      "`schedule` with `timezone`; ask their timezone when the time of day matters and you do not know it. Set " +
      'follow_up when they want you to DO something then ("check whether CI passed and tell me"): you are ' +
      "started again in this conversation with the note as your instruction. One that repeats is only " +
      "said: work for you to do again and again is a routine. The tool answers with the time it is set for; say it back to them.",
    inputSchema: {
      type: "object",
      properties: {
        note: {
          type: "string",
          description:
            "What to remind them of, in their words. For a follow-up, the whole instruction for what to do " +
            "then: you will not have this turn's context.",
        },
        in: {
          type: "string",
          description: 'How long from now, e.g. "45m", "2h", "1h30m", "3d", "1w". Give one of in, at and schedule.',
        },
        schedule: {
          type: "string",
          description:
            'What it repeats on: five-field cron in timezone, e.g. "0 9 * * *" every day at 9, ' +
            '"0 9 * * 1-5" weekdays, "30 16 * * 5" Fridays at 16:30. At most every 15 minutes.',
        },
        at: {
          type: "string",
          description:
            'When, as a local date and time in timezone, "2026-12-22T09:00", or with an offset, ' +
            '"2026-12-22T09:00:00-05:00".',
        },
        timezone: {
          type: "string",
          description: 'IANA timezone `at` and `schedule` are read in and the time is said back in, e.g. "America/Toronto". Empty is UTC.',
        },
        follow_up: {
          type: "boolean",
          description: "Start you again then, to act on the note, instead of only saying it. Not available in a Slack thread.",
        },
      },
      required: ["note"],
      additionalProperties: false,
    },
  },
  {
    name: "list_reminders",
    description:
      "The current time, and the reminders of the person you are talking to: those waiting, and " +
      "the last few that fired. Use it before cancelling or moving one, to find its id, and when you are not " +
      "sure what today's date is.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cancel_reminder",
    description: 
      "Cancel one of the person's reminders that has not fired yet, or one that repeats, every time to " +
      "come. Find its id with list_reminders.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The reminder's id, rmd_…" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "reschedule_reminder",
    description:
      "Move one of the person's reminders to a new time: one still waiting, or one that already " +
      'fired, which snoozes it ("remind me again in an hour"). Find its id with list_reminders. Give the ' +
      "time as in create_reminder. For one that repeats, in or at moves the next time alone and it goes on as " +
      "before; schedule changes what it repeats on.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The reminder's id, rmd_…" },
        in: { type: "string", description: 'How long from now, e.g. "1h".' },
        at: { type: "string", description: "When, as in create_reminder." },
        schedule: { type: "string", description: "What it repeats on from now on, as in create_reminder." },
        timezone: { type: "string", description: "IANA timezone for at and schedule. Empty keeps the reminder's." },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

/** HandlerOptions is which tools a turn gets beyond nothing: the delegation tools when it has
 * playbooks, routine_finish in a routine's chat, create_routine in a person's web chat, and the
 * reminder tools in a person's conversation. */
export interface HandlerOptions {
  /** delegate offers the delegation tools (and start_chat). Default true. */
  delegate?: boolean;
  routine?: boolean;
  createRoutine?: boolean;
  reminders?: boolean;
}

/** Handler answers one request. It is separated from the transport so the tools can be
 * tested without a pipe, and the transport without a conductor. */
export type Handler = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** rpcError is a JSON-RPC failure with a code, as opposed to a tool that ran and failed. */
export class RPCError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "RPCError";
    this.code = code;
  }
}

/** newHandler is the server's logic: the four methods, over one conductor client. */
export function newHandler(client: Client, opts: HandlerOptions = {}): Handler {
  const listed = [
    ...(opts.delegate === false ? [] : tools),
    ...(opts.routine ? [routineFinishTool] : []),
    ...(opts.createRoutine ? [createRoutineTool] : []),
    ...(opts.reminders ? reminderTools : []),
  ];
  return async (method, params) => {
    switch (method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return {
          protocolVersion: SupportedProtocols.has(asked) ? asked : ProtocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: ServerName, version: "1" },
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: listed };
      case "tools/call":
        return callTool(client, params);
      default:
        throw new RPCError(MethodNotFound, `unknown method ${method}`);
    }
  };
}

/** callTool runs one tool and shapes the answer MCP's way: text content, and isError for a
 * tool that failed rather than a transport error, so the model reads the reason and can
 * correct itself. */
async function callTool(client: Client, params: Record<string, unknown>): Promise<unknown> {
  const name = typeof params.name === "string" ? params.name : "";
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  try {
    switch (name) {
      case "delegate": {
        const playbook = requireString(args, "playbook");
        const instruction = requireString(args, "instruction");
        const { delegation } = await client.delegate(playbook, instruction, args.read_only === true);
        return ok(
          `Delegated to \`${delegation.playbook}\`.\n` +
            `delegation_id: ${delegation.id}\ntask: ${delegation.task_id ?? "(starting)"}\n\n` +
            "Its progress and its answer go into this conversation on their own. Poll " +
            "check_delegation for the outcome, and tell the person what it is doing rather " +
            "than waiting in silence.",
        );
      }
      case "check_delegation": {
        const id = requireString(args, "delegation_id");
        const state = await client.get(id);
        return ok(describe(state.delegation, state.progress));
      }
      case "list_delegations": {
        const { delegations } = await client.list();
        if (!delegations || delegations.length === 0) {
          return ok("No delegated tasks in this conversation.");
        }
        return ok(delegations.map((d) => describe(d)).join("\n\n"));
      }
      case "inject_delegation": {
        const id = requireString(args, "delegation_id");
        const text = requireString(args, "text");
        const { delegation } = await client.inject(id, text);
        return ok(
          `Sent that to the running \`${delegation.playbook}\` task (${delegation.id}). ` +
            "It will pick it up in the same container. Do not start another task for this.",
        );
      }
      case "cancel_delegation": {
        const id = requireString(args, "delegation_id");
        const reason = typeof args.reason === "string" ? args.reason : "";
        const { delegation } = await client.cancel(id, reason);
        return ok(`Asked the node to stop ${delegation.id} (task ${delegation.task_id ?? "?"}).`);
      }
      case "release_preview": {
        const id = requireString(args, "delegation_id");
        const { delegation } = await client.releasePreview(id);
        return ok(`Released the preview of ${delegation.id} (task ${delegation.task_id ?? "?"}). Its URLs no longer answer.`);
      }
      case "routine_finish": {
        const status = requireString(args, "status");
        const summary = requireString(args, "summary");
        const state = args.state;
        if (state !== undefined && (state === null || typeof state !== "object" || Array.isArray(state))) {
          throw new RPCError(InvalidParams, "state must be a JSON object");
        }
        const { message } = await client.finishRoutine({
          status,
          summary,
          stateJson: state === undefined ? undefined : JSON.stringify(state),
          proposeNote: typeof args.propose_note === "string" ? args.propose_note : undefined,
        });
        return ok(message ?? "Recorded.");
      }
      case "create_routine": {
        const { message } = await client.createRoutine({
          name: requireString(args, "name"),
          instruction: requireString(args, "instruction"),
          schedule: requireString(args, "schedule"),
          timezone: typeof args.timezone === "string" ? args.timezone : undefined,
          notes: typeof args.notes === "string" ? args.notes : undefined,
        });
        return ok(message ?? "Created.");
      }
      case "create_reminder": {
        const { message } = await client.createReminder({
          note: requireString(args, "note"),
          at: optionalString(args, "at"),
          in: optionalString(args, "in"),
          timezone: optionalString(args, "timezone"),
          followUp: args.follow_up === true ? true : undefined,
          schedule: optionalString(args, "schedule"),
        });
        return ok(message ?? "Set.");
      }
      case "list_reminders": {
        const { message } = await client.listReminders();
        return ok(message ?? "No reminders.");
      }
      case "cancel_reminder": {
        const { message } = await client.cancelReminder(requireString(args, "id"));
        return ok(message ?? "Cancelled.");
      }
      case "reschedule_reminder": {
        const { message } = await client.rescheduleReminder(requireString(args, "id"), {
          at: optionalString(args, "at"),
          in: optionalString(args, "in"),
          timezone: optionalString(args, "timezone"),
          schedule: optionalString(args, "schedule"),
        });
        return ok(message ?? "Moved.");
      }
      case "start_chat": {
        const title = requireString(args, "title");
        const opening = requireString(args, "opening");
        const shareWith = args.share_with;
        if (shareWith !== undefined && (!Array.isArray(shareWith) || shareWith.some((s) => typeof s !== "string"))) {
          throw new RPCError(InvalidParams, "share_with is a list of email addresses");
        }
        const started = await client.startChat({
          title,
          opening,
          share_with: shareWith as string[] | undefined,
          access: typeof args.access === "string" ? args.access : undefined,
          role: typeof args.role === "string" ? args.role : undefined,
        });
        return ok(describeStartedChat(started));
      }
      default:
        throw new RPCError(InvalidParams, `unknown tool ${name}`);
    }
  } catch (err) {
    if (err instanceof RPCError) {
      throw err;
    }
    if (err instanceof DelegateError) {
      if (err.forPerson) {
        // Written for the person, in the deployment's name: the model posts it as it is.
        return failed(forPersonResult(err.message));
      }
      // The conductor's own sentence, handed to the model as a failed tool result: a
      // playbook that was not offered is a mistake the model can fix by picking another.
      return failed(`${err.message} (${err.code})`);
    }
    return failed(err instanceof Error ? err.message : String(err));
  }
}

/** describeStartedChat is what start_chat answers, in conductor.DescribeStartedChat's words. */
function describeStartedChat(s: StartedChat): string {
  const shared =
    s.sharedWith && s.sharedWith.length > 0
      ? `shared with: ${s.sharedWith.join(", ")} (each was notified)`
      : "shared with: nobody by name";
  return (
    `Opened the chat ${JSON.stringify(s.title ?? "")}.\nchat_id: ${s.chatId ?? "?"}\nurl: ${s.url ?? ""}\n` +
    `${shared}\naccess: ${s.access ?? "restricted"}\n\n` +
    `Put the link in your answer, e.g. "[click here to join](${s.url ?? ""})". ` +
    "The new conversation continues there; do not repeat its opening here."
  );
}

/** describe is one delegation in the words a model should relay. */
function describe(d: Delegation, progress?: string): string {
  const lines = [`${d.id} — \`${d.playbook}\` — ${d.status}`];
  if (d.task_id) {
    lines.push(`task: ${d.task_id}`);
  }
  if (d.status === "running" && progress && progress.trim() !== "") {
    lines.push(`last said: ${progress.trim()}`);
  }
  if (d.final_text && d.final_text.trim() !== "") {
    lines.push("", d.final_text.trim());
  }
  return lines.join("\n");
}

function ok(text: string): unknown {
  return { content: [{ type: "text", text }] };
}

function failed(text: string): unknown {
  return { content: [{ type: "text", text }], isError: true };
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new RPCError(InvalidParams, `${key} is required`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new RPCError(InvalidParams, `${key} must be a string`);
  }
  return value.trim() === "" ? undefined : value;
}

/** serve reads newline-delimited JSON-RPC from `input` and writes answers to `write`.
 *
 * Two rules from the specification carry the weight here. A NOTIFICATION — a message with no
 * id, which is how a client says "initialized" — is answered with nothing at all, and a
 * server that replies to one breaks the client. And a line that is not JSON is not a reason
 * to exit: the transport is a pipe shared with whatever else the harness writes, so an
 * unreadable line is dropped and the next one is read. */
export async function serve(
  input: NodeJS.ReadableStream,
  write: (line: string) => void,
  handler: Handler,
  onWarn: (message: string) => void = () => {},
): Promise<void> {
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") {
      continue;
    }
    let msg: { id?: unknown; method?: unknown; params?: unknown };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch (err) {
      onWarn(`undecodable message: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = (msg.params ?? {}) as Record<string, unknown>;
    if (id === undefined || id === null) {
      // A notification. Answering it is a protocol error, so this is deliberate silence.
      continue;
    }
    try {
      const result = await handler(method, params);
      write(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (err) {
      const code = err instanceof RPCError ? err.code : InvalidParams;
      const message = err instanceof Error ? err.message : String(err);
      write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
    }
  }
}

/** urlFrom reads --url out of an argument list. */
export function urlFrom(argv: string[]): string {
  const i = argv.indexOf(UrlFlag);
  if (i >= 0 && i + 1 < argv.length) {
    return argv[i + 1] ?? "";
  }
  return "";
}

/** main is the entrypoint. It refuses to start without an address and a token: a tool server
 * that answers every call with "not configured" is worse than a harness that reports a
 * server it could not start. */
async function main(): Promise<number> {
  const url = urlFrom(process.argv.slice(2));
  const token = process.env[TokenEnv] ?? "";
  if (url === "" || token === "") {
    process.stderr.write(
      `podium-mcp: needs ${UrlFlag} and ${TokenEnv}; this server is started by the agent ` +
        "runtime and is not meant to be run by hand\n",
    );
    return 2;
  }
  await serve(
    process.stdin,
    (line) => process.stdout.write(line + "\n"),
    newHandler(new Client(url, token), {
      delegate: !process.argv.slice(2).includes(NoPlaybooksFlag),
      routine: process.argv.slice(2).includes(RoutineFlag),
      createRoutine: process.argv.slice(2).includes(CreateRoutineFlag),
      reminders: process.argv.slice(2).includes(RemindersFlag),
    }),
    (message) => process.stderr.write(`podium-mcp: ${message}\n`),
  );
  return 0;
}

// Only when run as a program. A test importing this module is not argv[1], so it gets the
// exports and no process of its own.
if (isEntrypoint(import.meta.url)) {
  process.exit(await main());
}
