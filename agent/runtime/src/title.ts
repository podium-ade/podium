// Naming a conversation on its first turn.
//
// A turn that has `write` writes chat-title.txt itself, as the prompt tells it to. A host
// turn has no `write` — giving it one would be a window onto the conductor's machine — so its
// name comes from opencode's own title agent instead (opencode.ts, Config.title): a model
// call of its own, made beside the turn's first step, so naming the chat costs the person no
// wait. The runtime reads that name back and writes the file (writeTitle). The path is the
// runtime's; the model chooses only the words. The conductor reads the file when the turn
// finishes and applies it only while the chat is still auto-titled.
//
// A chat-host turn runs no runtime, so it still names the chat with a tool: the conductor's
// own title server, which the prompt names as `title_set` (render.ts).

import { writeFileSync } from "node:fs";

import { ChatTitleName } from "./artifacts.js";
import type { TurnBrief } from "./brief.js";

/** TitleServer prefixes the chat host's title tool (`title_set`). */
export const TitleServer = "title";

/** TitleTool is the chat host's title tool, before the server's prefix. */
export const TitleTool = "set";

/** MaxTitleRunes matches chat.MaxTitleRunes. The conductor clamps again; this stops a
 * runaway name becoming the file. */
export const MaxTitleRunes = 48;

/**
 * titleByTool is a first turn of a listed conversation whose tool list cannot write a file:
 * one the harness names (or, on a chat host, the title tool does). A task that has `write`
 * still writes chat-title.txt itself. A host turn never has `write`.
 */
export function titleByTool(brief: TurnBrief): boolean {
  const kind = brief.source.kind;
  if (kind !== "chat" && kind !== "slack" && kind !== "github") {
    return false;
  }
  if (brief.transcript.some((entry) => entry.role === "assistant")) {
    return false;
  }
  return !brief.playbook.allowed_tools.includes("write");
}

/** sanitizeTitle is the line that is safe to store. Empty means the model sent nothing
 * usable. It follows chat.SanitizeTitle closely enough that the file and the row agree. */
export function sanitizeTitle(raw: string): string {
  let s = raw.trim();
  const nl = s.indexOf("\n");
  if (nl >= 0) {
    s = s.slice(0, nl).trim();
  }
  s = Array.from(s)
    .filter((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return c > 0x1f && c !== 0x7f;
    })
    .join("");
  s = s.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "");
  s = s.trim().replace(/[.,;:!?]+$/g, "");
  s = s.split(/\s+/).filter((part) => part !== "").join(" ");
  if (s === "" || s.toLowerCase() === "new chat") {
    return "";
  }
  const runes = Array.from(s);
  if (runes.length <= MaxTitleRunes) {
    return s;
  }
  let cut = runes.slice(0, MaxTitleRunes);
  const text = cut.join("");
  const space = text.lastIndexOf(" ");
  if (space >= MaxTitleRunes / 2) {
    cut = Array.from(text.slice(0, space));
  }
  return cut.join("").trim();
}

/**
 * writeTitle writes a name to file, sanitized, and says whether it did. A name that sanitizes
 * to nothing writes nothing: the chat keeps the name it has.
 */
export function writeTitle(file: string, raw: string): boolean {
  const title = sanitizeTitle(raw);
  if (title === "") {
    return false;
  }
  writeFileSync(file, `${title}\n`, { encoding: "utf8", mode: 0o644 });
  return true;
}

/** chatTitlePath is the file the conductor reads, under the turn's artifacts directory. */
export function chatTitlePath(artifactsDir: string): string {
  return `${artifactsDir}/${ChatTitleName}`;
}
