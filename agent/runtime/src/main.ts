// The entrypoint of the agent runtime image: decode one turn brief, run one agentic turn,
// report what the agent said through podium-runner, leave a transcript and a summary as
// artifacts, exit with a code that says how the turn ended.
//
// Exit codes are the whole external contract (00-index.md#agentic-host-track):
//   0  the turn finished (including a cancelled turn)
//   2  the brief was invalid
//   3  max turns reached
//   4  harness or API error, a missing key, a failed clone, a network failure

import { mkdtempSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { activityOf } from "./activity.js";
import { ArtifactsDir, appendTranscript, ensureArtifacts, takeAttachments } from "./artifacts.js";
import { BriefEnv, BriefError, ExitBriefInvalid, decodeBrief, onHost, type TurnBrief } from "./brief.js";
import {
  AskHub,
  AskWaitEnv,
  EndWait,
  InboxSockEnv,
  type InboxItem,
  askEntrypoint,
  inboxSock,
  readInbox,
} from "./ask.js";
import { runnerInvoke, type RunnerInvoke } from "./emit.js";
import { installHelper, mint, refreshGhToken, exportAppLogin } from "./gitcred.js";
import { startHeartbeat } from "./heartbeat.js";
import * as oc from "./opencode.js";
import { buildSystemPrompt } from "./prompt.js";
import { installRequestedBy } from "./requestedby.js";
import { addTokens, messageOf, noTokens, reportTurn, say, storeArtifacts, warn, type Summary } from "./report.js";
import { Timings } from "./timings.js";
import { TurnInput } from "./turninput.js";
import { nextInboxLine, warmMillis } from "./warm.js";
import {
  CloneError,
  TokenEnv,
  artifactsUnder,
  cloneRepos,
  redact,
  workspaceOf,
} from "./repos.js";
import { SkillError, resolveSkillsDir, verifySkills } from "./skills.js";
import { chatTitlePath, titleByTool, writeTitle } from "./title.js";

const ExitOK = 0;
const ExitMaxTurns = 3;
const ExitHarnessError = 4;

/**
 * mcpEntrypoint is this runtime's OTHER entrypoint, beside the one now running: the MCP
 * server a host turn delegates through (mcp.ts). It is resolved from this module's own
 * location rather than configured, because the two are built together and shipped together —
 * a path in the environment would be one more thing to get wrong on a host, and it would be
 * wrong in exactly the way that leaves a turn with no delegation tools and no explanation.
 */
export function mcpEntrypoint(here = import.meta.url): string {
  return fileURLToPath(new URL("./mcp.js", here));
}

/** DryRunEnv is the test seam every later step's e2e uses. */
const DryRunEnv = "PODIUM_AGENT_DRY_RUN";

/** DryRunSleepEnv and DryRunExitEnv are TEST-ONLY and honoured only in dry run. */
const DryRunSleepEnv = "PODIUM_AGENT_DRY_RUN_SLEEP_MS";
const DryRunExitEnv = "PODIUM_AGENT_DRY_RUN_EXIT";

/** ProgressWindowMs coalesces progress messages: never two inside this window. */
const ProgressWindowMs = 5_000;

const CancelledText = "cancelled before finishing";

/** timings is this turn's: main reports it on stderr when the turn ends. */
const timings = new Timings();

async function main(): Promise<number> {
  const startedAt = new Date().toISOString();

  // First, before anything that can block: the runner forwards SIGTERM
  // (docs/runner-events.md#signals-and-exit-codes) and it can arrive at any moment,
  // including while the brief is still being decoded. A cancelled turn says so, leaves its
  // artifacts, and exits 0 — the command exited by itself, and `podium task cancel` is what
  // marks the task cancelled.
  const controller = new AbortController();
  let cancelled = false;
  process.on("SIGTERM", () => {
    cancelled = true;
    controller.abort();
  });

  const invoke = runnerInvoke();

  // Where this turn's files go. It starts as the TASK's directory, because this happens
  // before the brief is decoded — deliberately, so that even an unusable brief leaves a
  // summary behind — and a host turn re-points it below once the brief says so. On a host
  // the attempt here fails and says so on stderr, which is accurate and harmless: nothing
  // collects a host turn's files, so there is nothing to leave behind.
  let artifacts = ArtifactsDir;
  try {
    ensureArtifacts(artifacts);
  } catch (err) {
    warn(`${artifacts} is not usable, so this turn will leave nothing behind: ${messageOf(err)}`);
  }

  let brief: TurnBrief;
  try {
    brief = decodeBrief(process.env);
  } catch (err) {
    const why = err instanceof BriefError ? err.message : messageOf(err);
    warn(why);
    await reportTurn(
      invoke,
      { sessionID: "", turnID: "", sdkSessionID: "", turns: 0, cost: 0, tokens: noTokens(), code: ExitBriefInvalid, startedAt },
      `turn brief is invalid: ${why}`,
    );
    return ExitBriefInvalid;
  }

  const summary = {
    sessionID: brief.session_id,
    turnID: brief.turn_id,
    sdkSessionID: "",
    turns: 0,
    cost: 0,
    tokens: noTokens(),
    code: ExitOK,
    startedAt,
  };

  // The workspace, and the artifacts directory inside it. A host turn has no /workspace:
  // the conductor forked this process in a jail and made that the working directory, and
  // handing the harness a directory that does not exist kills the turn before its first
  // request ("Failed to change directory to /workspace").
  const workspace = workspaceOf(brief);
  if (onHost(brief)) {
    artifacts = artifactsUnder(workspace);
    try {
      ensureArtifacts(artifacts);
    } catch (err) {
      warn(`${artifacts} is not usable: ${messageOf(err)}`);
    }
  }

  const dry = process.env[DryRunEnv] === "1";
  // One line on stderr, before anything slow: it is a task log chunk, so it is the only
  // evidence an operator has that the runtime started at all, and it names nothing from the
  // brief but the two IDs the conductor already knows.
  warn(`turn ${brief.turn_id} of session ${brief.session_id} starting${dry ? " (dry run)" : ""}`);

  timings.mark("boot");
  if (dry) {
    return dryRun(brief, invoke, controller, () => cancelled, summary);
  }

  if (brief.memory && !secretFromEnv(brief.memory.api_key_env)) {
    const why = `turn brief names memory env ${brief.memory.api_key_env} but it is not set`;
    warn(why);
    summary.code = ExitBriefInvalid;
    await reportTurn(invoke, summary, `turn brief is invalid: ${why}`);
    return ExitBriefInvalid;
  }

  // A server whose brief promised a token variable and did not deliver one would connect
  // unauthenticated and fail on its first tool call, several model requests into the turn.
  // Failing here says which server and which variable, at a cost of nothing.
  const mcpServers = brief.playbook.mcp_servers ?? [];
  for (const server of mcpServers) {
    if (server.token_env && !secretFromEnv(server.token_env)) {
      const why =
        `turn brief names mcp server ${server.name} with token env ${server.token_env} ` +
        `but it is not set`;
      warn(why);
      summary.code = ExitBriefInvalid;
      await reportTurn(invoke, summary, `turn brief is invalid: ${why}`);
      return ExitBriefInvalid;
    }
  }

  const keyEnv = brief.provider.api_key_env;
  if (!secretFromEnv(keyEnv)) {
    const why =
      `${keyEnv} is not set, and this turn runs on ${brief.provider.id}, which needs it. It ` +
      `reaches this container only as a secret with target: env, which the conductor ` +
      `attaches from the backend the playbook runs on.`;
    warn(why);
    summary.code = ExitHarnessError;
    await reportTurn(invoke, summary, `I could not start: ${why}`);
    return ExitHarnessError;
  }

  const token = secretFromEnv(TokenEnv);
  if (token !== undefined) {
    // gh reads GH_TOKEN; git reads GITHUB_TOKEN through the credential helper repos.ts
    // installs. Both end up in the harness's environment, so the agent's shell calls work.
    process.env.GH_TOKEN ??= token;
  }

  // The minting path, when the conductor has a GitHub App. git gets a helper that mints
  // per ask; `gh` gets a copy of one token, kept fresh by refreshGhToken, because it reads
  // a plain variable and cannot ask for itself.
  let helper: string | undefined;
  let persona = brief.git;
  let stopRefresh: (() => void) | undefined;
  if (brief.git_credentials) {
    const { url, token_env: capabilityEnv } = brief.git_credentials;
    try {
      helper = installHelper(mkdtempSync(join(tmpdir(), "podium-git-")), url, capabilityEnv);
      const capability = process.env[capabilityEnv] ?? "";
      const minted = await mint(url, capability);
      process.env.GH_TOKEN = minted.token;
      exportAppLogin(minted);
      // The App's own bot account. It is the identity GitHub links a commit to, and it is
      // a fact about the App rather than anything an operator configured, so it wins over
      // a persona the brief carried.
      if (minted.authorEmail !== "") {
        persona = { name: minted.authorName, email: minted.authorEmail };
      }
      stopRefresh = refreshGhToken(url, capabilityEnv, minted);
    } catch (err) {
      // Fail here rather than at the clone. Every repository in this brief is on the App's
      // installation, so a turn that cannot mint cannot do the work it was given, and the
      // git error it would hit instead says far less than this does.
      const why = messageOf(err);
      warn(why);
      summary.code = ExitHarnessError;
      await reportTurn(invoke, summary, `I could not get a GitHub credential for this work: ${why}`);
      return ExitHarnessError;
    }
  }

  // Before the first git runs, so the clones below and every git the agent starts later
  // are all covered. A directory of its own, never the workspace, so nothing it writes can
  // be committed.
  if (brief.requested_by) {
    installRequestedBy(mkdtempSync(join(tmpdir(), "podium-hooks-")), brief.requested_by);
  }

  if (brief.repos && brief.repos.length > 0) {
    try {
      cloneRepos(brief.repos, { token, git: persona, helper });
    } catch (err) {
      const why = err instanceof CloneError ? err.message : redact(messageOf(err), token);
      warn(why);
      summary.code = ExitHarnessError;
      await reportTurn(invoke, summary, `I could not check the repositories out: ${why}`);
      return ExitHarnessError;
    }
  }

  timings.mark("prepare");
  // The playbook's Agent Skills, already on disk, checked against the brief before the
  // harness is pointed at them. A skill that fails any check fails the turn: the
  // alternative is a turn that runs with fewer skills than the playbook describes and says
  // nothing about it.
  const skillRefs = brief.playbook.skills ?? [];
  const skillsDir =
    skillRefs.length > 0 && brief.playbook.skills_dir ? resolveSkillsDir(brief.playbook.skills_dir) : undefined;
  if (skillsDir) {
    try {
      const names = verifySkills(skillRefs, skillsDir);
      warn(`verified ${names.length} agent skill(s) in ${skillsDir}: ${names.join(", ")}`);
    } catch (err) {
      const why = err instanceof SkillError ? err.message : messageOf(err);
      warn(why);
      summary.code = ExitHarnessError;
      await reportTurn(invoke, summary, `I could not load this playbook's skills: ${why}`);
      return ExitHarnessError;
    }
  }

  let finalText = "";
  // reported is set once a warm turn has already sent its answer. The idle exit must
  // not send that answer a second time.
  let reported = false;
  // harnessError is the harness's own reason, from its error event, for a failure that
  // otherwise reads as nothing but an exit code.
  let harnessError: string | undefined;
  let held = "";
  let lastProgressAt = 0;

  const tryProgress = async (force = false): Promise<void> => {
    if (held.trim() === "") {
      return;
    }
    // Hold and replace: inside the window the newer text supersedes the older one rather
    // than adding a second message nobody asked for. Activity forces it out, because the
    // text came before the tool call and the chat draws them in order.
    if (!force && Date.now() - lastProgressAt < ProgressWindowMs) {
      return;
    }
    const text = held;
    held = "";
    lastProgressAt = Date.now();
    await say(invoke, "progress", text);
  };

  // The config for this turn: the operating contract, the tool allow-list, the provider and
  // every MCP server it may reach. It lives in a temporary directory rather than the workspace, because
  // the workspace is a repository the agent may commit and nobody wants a turn's config in
  // a pull request.
  const configDir = mkdtempSync(join(tmpdir(), "podium-turn-"));
  // Resolved before the config is written, because the config is what the harness reads and
  // the name only resolves from inside this container. See resolveBrowserURL.
  const browserCDP = brief.browser ? await oc.resolveBrowserURL(brief.browser.cdp_url) : undefined;
  try {
    oc.writeConfig({
      dir: configDir,
      systemPrompt: buildSystemPrompt(brief),
      tools: brief.playbook.allowed_tools,
      providerID: brief.provider.id,
      baseURL: brief.provider.base_url,
      apiKeyEnv: brief.provider.api_key_env,
      memory: brief.memory
        ? { url: brief.memory.mcp_url, apiKeyEnv: brief.memory.api_key_env }
        : undefined,
      browser: browserCDP ? { cdpURL: browserCDP } : undefined,
      skills: skillRefs.map((s) => s.name),
      skillsDir,
      delegation: brief.delegation
        ? {
            url: brief.delegation.url,
            entry: mcpEntrypoint(),
            routine: brief.routine !== undefined,
            createRoutine: brief.delegation.routines === true,
            reminders: brief.delegation.reminders === true,
            noPlaybooks: brief.delegation.playbooks.length === 0,
          }
        : undefined,
      interactive: brief.playbook.interactive ? { entry: askEntrypoint() } : undefined,
      title: titleByTool(brief) ? { model: `${brief.provider.id}/${brief.profile.model}` } : undefined,
      mcpServers,
    });
  } catch (err) {
    const why = messageOf(err);
    warn(why);
    summary.code = ExitHarnessError;
    await reportTurn(invoke, summary, `I could not start: ${why}`);
    return ExitHarnessError;
  }

  timings.mark("config");
  const env = { ...process.env };
  // The brief can be 96 KiB and the harness has no business with it: left in the
  // environment it is only a copy for the agent's own `env` to print.
  delete env[BriefEnv];

  const hub = new AskHub();
  const askPath = join(configDir, "ask.sock");
  try {
    unlinkSync(askPath);
  } catch {
    // none yet
  }
  const stopHub = hub.listen(askPath);
  env[AskWaitEnv] = askPath;

  // A task always has an inbox. A host turn has one only when the conductor kept it warm and
  // put the socket in its jail; without one there is nothing to read and nothing to wait for.
  const inboxIter =
    onHost(brief) && !process.env[InboxSockEnv]
      ? undefined
      : readInbox(process.env[InboxSockEnv] || inboxSock(), controller.signal)[Symbol.asyncIterator]();
  const input = new TurnInput<{ event: oc.Event; raw: string }, InboxItem>(inboxIter);

  let steps = 0;
  let resumes = 0;
  let networkResumes = 0;
  let instruction = brief.instruction;
  let sessionID: string | undefined;
  // titled is set once this turn has tried to name the chat: only its first run is named.
  let titled = !titleByTool(brief);
  let server: oc.Server | undefined;
  // From here until the turn ends the conductor hears from this process every minute, so a
  // turn that stops reaching its event loop is told apart from one in a long tool call.
  const stopHeartbeat = startHeartbeat(invoke);
  try {
    // One server for the whole turn: every run below, the resumes and a warm turn's
    // follow-ups, attaches to it. See oc.Server for why the runs do not start their own.
    server = await oc.serve({
      configDir,
      workdir: workspace,
      env,
      warn: (line) => warn(redact(line, token)),
      mark: (phase) => timings.mark(phase),
    });
    // The first run attaches to a session made here, which saves it its own start-up; a
    // resume or a follow-up names the session the earlier run reported, as it always has.
    let ahead = await oc.createSession(server, workspace, (line) => warn(redact(line, token)));
    timings.mark("session");
    let firstEvent = false;
    for (;;) {
      const runSession = sessionID ?? ahead;
      ahead = undefined;
      const run = oc.start({
        server,
        workdir: workspace,
        providerID: brief.provider.id,
        model: brief.profile.model,
        effort: brief.profile.effort,
        instruction,
        sessionID: runSession,
        env,
      });
      // A cancel forwards to the harness rather than killing this process, so the turn still
      // reports what it managed and leaves its artifacts.
      const stop = () => run.child.kill("SIGTERM");
      controller.signal.addEventListener("abort", stop, { once: true });

      // stderr is the harness's own diagnostics. It goes to the task log — which is where an
      // operator looks — and never into the answer.
      run.child.stderr?.on("data", (chunk: Buffer) => warn(redact(chunk.toString().trimEnd(), token)));

      const eventIter = oc.events(run.child)[Symbol.asyncIterator]();
      input.resetEvents();
      let steered: string | undefined;

      for (;;) {
        const winner = await input.next(eventIter);
        if (winner.kind === "inject") {
          const text = winner.value;
          // A turn still working has not answered, so there is no wait to end.
          if (text === EndWait || hub.tryDeliver(text)) {
            continue;
          }
          steered = text;
          run.child.kill("SIGTERM");
          break;
        }
        if (winner.r.done) {
          break;
        }
        const { event, raw } = winner.r.value;
        appendTranscriptSafely(raw, artifacts);
        if (!firstEvent) {
          firstEvent = true;
          timings.mark("run_start");
        }

        switch (event.type) {
          case "step_start":
            steps += 1;
            // The harness has no turn cap of its own, so this is the cap: stop it, and say
            // plainly that the answer is incomplete rather than relaying a half-finished one.
            // No cap in the brief means exactly that — see brief.ts.
            if (brief.playbook.max_turns !== undefined && steps > brief.playbook.max_turns) {
              summary.code = ExitMaxTurns;
              finalText =
                `I ran out of turns. I am allowed ${brief.playbook.max_turns} and the work was ` +
                `not finished, so nothing here is a complete answer.`;
              run.child.kill("SIGTERM");
            }
            break;

          case "text": {
            const text = (event.part?.text ?? "").trim();
            if (text !== "") {
              await tryProgress();
              // The last text of the turn is the answer; the ones before it are progress.
              // Which is which is only known when the stream ends, so every one is held.
              held = text;
              finalText = text;
            }
            break;
          }

          case "tool_use":
          case "reasoning": {
            const activity = activityOf(event, (s) => redact(redact(s, token), process.env.GH_TOKEN));
            if (activity) {
              await tryProgress(true);
              await say(invoke, "activity", JSON.stringify(activity));
            } else {
              await tryProgress();
            }
            break;
          }

          case "step_finish": {
            timings.mark(`step${steps}`);
            const part = event.part;
            summary.turns = steps;
            summary.cost += part?.cost ?? 0;
            addTokens(summary.tokens, part?.tokens);
            if (event.sessionID) {
              summary.sdkSessionID = event.sessionID;
              sessionID = event.sessionID;
            }
            break;
          }

          case "error":
            harnessError = redact(redact(oc.errorOf(event) ?? "", token), process.env.GH_TOKEN);
            warn(`the harness reported an error: ${harnessError}`);
            break;

          default:
            break;
        }
      }

      controller.signal.removeEventListener("abort", stop);
      const code = await exitOf(run.child);
      if (!titled && sessionID && !cancelled) {
        titled = true;
        await nameChat(server, sessionID, chatTitlePath(artifacts));
        timings.mark("title");
      }
      if (steered && !cancelled) {
        // Nothing is said about it: the person's own words are already in the conversation,
        // and saying them back as progress reads as a message of its own.
        instruction = steered;
        continue;
      }
      // Gemini refused a request that ended on the model's turn. The work so far is in the
      // session, so it goes on from there with a user turn rather than failing the turn.
      if (
        code !== 0 &&
        !cancelled &&
        summary.code === ExitOK &&
        sessionID &&
        oc.endedOnModelTurn(harnessError) &&
        resumes < oc.MaxModelTurnResumes
      ) {
        resumes += 1;
        warn(
          `the provider refused a request ending on the model's turn; ` +
            `resuming session ${sessionID} (${resumes}/${oc.MaxModelTurnResumes})`,
        );
        instruction = oc.ModelTurnResume;
        harnessError = undefined;
        continue;
      }
      // The connection to the model dropped mid-turn. The work so far is in the session, so
      // it goes on from there; with no session yet there is nothing to keep, and the same
      // instruction is simply sent again.
      if (
        code !== 0 &&
        !cancelled &&
        summary.code === ExitOK &&
        oc.lostToNetwork(harnessError) &&
        networkResumes < oc.MaxNetworkResumes
      ) {
        const delay = oc.NetworkResumeDelayMs[networkResumes] ?? 0;
        networkResumes += 1;
        warn(
          `the request to the model was lost to the network (${harnessError}); ` +
            (sessionID ? `resuming session ${sessionID}` : `starting again`) +
            ` in ${delay / 1000}s (${networkResumes}/${oc.MaxNetworkResumes})`,
        );
        await sleep(delay, undefined, { signal: controller.signal }).catch(() => undefined);
        if (!controller.signal.aborted) {
          if (sessionID) {
            instruction = oc.NetworkResume;
          }
          harnessError = undefined;
          continue;
        }
      }
      // A non-zero exit with an answer already in hand is a harness that failed after saying
      // something useful; the answer is still the thing to relay, and the code says it ended
      // badly. With no answer at all there is nothing to relay but the failure.
      if (code !== 0 && summary.code === ExitOK && !cancelled) {
        summary.code = ExitHarnessError;
        if (finalText.trim() === "") {
          finalText = run.notStarted
            ? run.notStarted
            : oc.credentialRefused(harnessError)
            ? oc.CredentialRefusedText
            : harnessError
              ? `The turn failed before I could answer: ${harnessError}`
              : `The turn failed before I could answer: the harness exited ${code}.`;
        }
      }
      // A clean answer can stay up for a follow-up. The answer is reported now, because
      // the conductor does not finish the task until this process exits, and the person
      // is waiting on the text. The next inject is the next instruction. Idle exits 0
      // so the node can tar the workspace.
      const warmMs = warmMillis(process.env);
      if (warmMs > 0 && !cancelled && summary.code === ExitOK && inboxIter) {
        const answer = takeAttachments(finalText, artifacts);
        // The node collects the artifacts directory only when the container exits, which a
        // warm turn puts off by the whole window: the answer would reach the chat with its
        // screenshots still in here. The files it asks to attach are stored now instead. A
        // host turn has no node to hand them to.
        if (!onHost(brief)) {
          await storeArtifacts(invoke, answer.names, artifacts);
        }
        await reportTurn(invoke, summary, answer.text, answer.names, artifacts);
        const waited = await nextInboxLine(
          () => inboxIter.next(),
          input.takePendingInject(),
          warmMs,
          controller.signal,
        );
        input.givePendingInject(waited.pending);
        // EndWait falls through to the idle exit: the answer is already reported, and
        // exiting 0 lets the node store the workspace for the task that asked for it.
        if (waited.text !== undefined && waited.text !== EndWait && !controller.signal.aborted) {
          // Not said back as progress, as a steer is not (above).
          instruction = waited.text;
          finalText = "";
          held = "";
          harnessError = undefined;
          reported = false;
          continue;
        }
        reported = true;
      }
      break;
    }
  } catch (err) {
    if (!cancelled) {
      summary.code = ExitHarnessError;
      const why = redact(messageOf(err), token);
      finalText = err instanceof oc.HarnessNotStarted
        ? err.text
        : oc.credentialRefused(why)
        ? oc.CredentialRefusedText
        : `The turn failed before I could answer: ${why}`;
    }
  } finally {
    server?.stop();
    stopHeartbeat();
    stopHub();
  }

  if (cancelled) {
    summary.code = ExitOK;
    finalText = CancelledText;
  }
  if (finalText.trim() === "") {
    finalText = "The turn ended without an answer.";
  }

  // Nothing else needs a GitHub token now, and the turn's capability stops working the
  // moment the conductor records this turn as finished anyway.
  stopRefresh?.();
  if (!reported) {
    const answer = takeAttachments(finalText, artifacts);
    await reportTurn(invoke, summary, answer.text, answer.names, artifacts);
  }
  timings.mark("report");
  warn(timings.line());
  return summary.code;
}

async function dryRun(
  brief: TurnBrief,
  invoke: RunnerInvoke,
  controller: AbortController,
  cancelled: () => boolean,
  summary: Summary,
): Promise<number> {
  summary.sdkSessionID = "dry-run";

  const sleepMs = positiveInt(process.env[DryRunSleepEnv]);
  if (sleepMs > 0) {
    try {
      await sleep(sleepMs, undefined, { signal: controller.signal });
    } catch {
      // Aborted. cancelled() below decides what that means.
    }
  }

  if (cancelled()) {
    await reportTurn(invoke, summary, CancelledText);
    return ExitOK;
  }

  summary.code = positiveInt(process.env[DryRunExitEnv]);
  await reportTurn(invoke, summary, `dry run: ${brief.instruction}`);
  return summary.code;
}

/**
 * nameChat writes the name opencode's title agent gave the session to file. It never fails
 * the turn: a chat that is not named keeps the name it already has.
 */
async function nameChat(server: oc.Server, sessionID: string, file: string): Promise<void> {
  const title = await oc.sessionTitle(server, sessionID);
  if (title === undefined) {
    warn("the conversation was not named: the harness gave its session no title in time");
    return;
  }
  try {
    writeTitle(file, title);
  } catch (err) {
    warn(`could not record the conversation's name: ${messageOf(err)}`);
  }
}

/**
 * appendTranscriptSafely writes one harness event to the transcript, raw. The line is kept
 * exactly as it arrived rather than re-serialised: the transcript is evidence of what the
 * harness said, and a re-serialisation is evidence of what this runtime understood of it.
 */
function appendTranscriptSafely(raw: string, dir: string): void {
  try {
    appendTranscript(raw, dir);
  } catch (err) {
    warn(`could not record a harness event: ${messageOf(err)}`);
  }
}

/** exitOf resolves with the process's exit code, treating a signalled death as an exit. */
function exitOf(child: { on: (e: string, cb: (code: number | null) => void) => void }): Promise<number> {
  return new Promise((resolve) => {
    child.on("close", (code) => resolve(code ?? 0));
  });
}

/** secretFromEnv treats an empty variable as absent: the node injects one or it does not. */
function secretFromEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function positiveInt(raw: string | undefined): number {
  if (raw === undefined) {
    return 0;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const code = await main();
process.exit(code);
