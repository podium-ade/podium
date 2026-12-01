// Everything the turn leaves behind. Both files land in the directory the node collects
// automatically when the container exits (internal/node/docker/artifacts.go,
// AutoArtifactDir), so nothing here calls `podium-runner artifact add`.

import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** ArtifactsDir is AutoArtifactDir: every regular file under it becomes an artifact. It is
 * the TASK's; a host turn has no node collecting files and works out of a jail, so it passes
 * its own directory to each function below (artifactsUnder in repos.ts). */
export const ArtifactsDir = "/workspace/.podium/artifacts";

/** TranscriptName holds one JSON line per SDK message. */
export const TranscriptName = "transcript.jsonl";

/** TurnName holds the turn's summary. */
export const TurnName = "turn.json";

/** ChatTitleName is the model-written name of a web chat, first turn only. */
export const ChatTitleName = "chat-title.txt";

const runtimeOwned = new Set([TranscriptName, TurnName, ChatTitleName]);

/** TurnSummary is turn.json. */
export interface TurnSummary {
  session_id: string;
  turn_id: string;
  sdk_session_id: string;
  num_turns: number;
  total_cost_usd: number;
  /** The tokens the turn's steps used, summed. The conductor records them beside the cost. */
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  exit_code: number;
  started_at: string;
  finished_at: string;
}

/**
 * ensureArtifacts creates the directory and an empty transcript, so a turn that yields no
 * SDK message at all — a dry run — still leaves both files for the reader to find.
 */
export function ensureArtifacts(dir = ArtifactsDir): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, TranscriptName), "", "utf8");
}

/** appendTranscript records one SDK message verbatim, whatever member of the union it is. */
export function appendTranscript(message: unknown, dir = ArtifactsDir): void {
  let line: string;
  try {
    line = JSON.stringify(message);
  } catch (err) {
    line = JSON.stringify({ podium_unserialisable: String(err) });
  }
  appendFileSync(join(dir, TranscriptName), `${line}\n`, "utf8");
}

/**
 * turnSummaryJSON renders the summary. The same document leaves the container twice — as
 * turn.json here, and as the accounting message in report.ts — because artifacts are an
 * optional subsystem and a turn's accounting is not.
 */
export function turnSummaryJSON(summary: TurnSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}

/** writeTurn writes turn.json. */
export function writeTurn(summary: TurnSummary, dir = ArtifactsDir): void {
  writeFileSync(join(dir, TurnName), turnSummaryJSON(summary), "utf8");
}

/** Attachments is a final answer with its attach lines taken out, and what they asked for. */
export interface Attachments {
  /** text is the answer as it is posted: every attach line removed. */
  text: string;
  /** names are the files to attach, in the order asked, each once. */
  names: string[];
}

/**
 * AttachLine is how a turn asks for a file: a line of its own, `attach: <file name>`, the name
 * optionally in backticks. Mentioning a file in a sentence attaches nothing, so a reply that
 * says where it saved a trace does not upload the trace into the thread. A name with a space
 * in it counts only when it is a file the turn produced, so "attach: x.png to the ticket" in a
 * sentence stays a sentence.
 */
const AttachLine = /^\s*attach:\s*`?([^`]+?)`?\s*$/i;

/**
 * takeAttachments reads the attach lines out of a final answer. A line inside a fenced code
 * block is an example, not a request, and stays. A name that is not a file the turn left in
 * dir, or is one of the runtime's own, is not attached; the reader is told so in the answer
 * rather than left waiting for a file that will not come. An answer that was nothing but
 * attach lines is posted as the names, so the file never arrives with no message.
 */
export function takeAttachments(finalText: string, dir = ArtifactsDir): Attachments {
  let present: Set<string> | undefined;
  const exists = (name: string): boolean => (present ??= filesIn(dir)).has(name);
  const kept: string[] = [];
  const asked: string[] = [];
  let fenced = false;
  for (const line of finalText.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
    }
    const name = fenced ? undefined : AttachLine.exec(line)?.[1]?.trim();
    if (name && (!/\s/.test(name) || exists(name))) {
      if (!asked.includes(name)) {
        asked.push(name);
      }
      continue;
    }
    kept.push(line);
  }
  if (asked.length === 0) {
    return { text: finalText, names: [] };
  }
  const names = asked.filter(exists);
  const missing = asked.filter((n) => !exists(n));
  let text = kept.join("\n").replace(/\s+$/, "");
  if (missing.length > 0) {
    const list = missing.map((n) => `\`${n}\``).join(", ");
    text = `${text}${text === "" ? "" : "\n\n"}Not attached (no such file was produced): ${list}`;
  }
  if (text === "") {
    text = names.join("\n");
  }
  return { text, names };
}

/** filesIn is every regular file directly under dir that a turn may attach. */
function filesIn(dir: string): Set<string> {
  try {
    return new Set(
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && !runtimeOwned.has(e.name))
        .map((e) => e.name),
    );
  } catch {
    return new Set();
  }
}
