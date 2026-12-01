import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import {
  ChatTitleName,
  TranscriptName,
  TurnName,
  appendTranscript,
  ensureArtifacts,
  takeAttachments,
  writeTurn,
} from "./artifacts.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "podium-artifacts-"));
});

function touch(name: string, body = "x"): void {
  writeFileSync(join(dir, name), body, "utf8");
}

describe("takeAttachments", () => {
  it("attaches only what an attach line asks for, and takes the lines out", () => {
    touch("before.png");
    touch("after.png");
    touch("unmentioned.png");
    expect(takeAttachments("Here they are.\n\nattach: before.png\nattach: after.png", dir)).toEqual({
      text: "Here they are.",
      names: ["before.png", "after.png"],
    });
  });

  it("attaches nothing a sentence merely names", () => {
    touch("trace.json");
    touch("shot.png");
    const text = "I saved the trace as trace.json and a screenshot as shot.png.";
    expect(takeAttachments(text, dir)).toEqual({ text, names: [] });
  });

  it("reads the line however it is cased or quoted, and asks for a file once", () => {
    touch("report.pdf");
    expect(takeAttachments("Done.\n  Attach: `report.pdf`  \nATTACH: report.pdf", dir)).toEqual({
      text: "Done.",
      names: ["report.pdf"],
    });
  });

  it("says which asked-for files were not produced", () => {
    touch("real.png");
    expect(takeAttachments("Done.\nattach: real.png\nattach: missing.png", dir)).toEqual({
      text: "Done.\n\nNot attached (no such file was produced): `missing.png`",
      names: ["real.png"],
    });
  });

  it("leaves an attach line inside a code block alone", () => {
    touch("x.png");
    const text = "Write it like this:\n```\nattach: x.png\n```";
    expect(takeAttachments(text, dir)).toEqual({ text, names: [] });
  });

  it("does not take a line that only starts like one", () => {
    touch("x.png");
    const text = "attach: x.png to the ticket, please";
    expect(takeAttachments(text, dir).names).toEqual([]);
    expect(takeAttachments("attach: shots/x.png", dir)).toEqual({
      text: "Not attached (no such file was produced): `shots/x.png`",
      names: [],
    });
  });

  it("attaches a file whose name has a space only when it exists", () => {
    touch("Q3 report.pdf");
    expect(takeAttachments("Here.\nattach: Q3 report.pdf", dir)).toEqual({ text: "Here.", names: ["Q3 report.pdf"] });
  });

  it("posts the names when the answer was nothing but attach lines", () => {
    touch("a.csv");
    expect(takeAttachments("attach: a.csv", dir)).toEqual({ text: "a.csv", names: ["a.csv"] });
  });

  it("never attaches the runtime's own files", () => {
    ensureArtifacts(dir);
    writeTurn(
      {
        session_id: "sess_1",
        turn_id: "turn_1",
        sdk_session_id: "dry-run",
        num_turns: 0,
        total_cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        exit_code: 0,
        started_at: "2026-09-03T10:00:00.000Z",
        finished_at: "2026-09-03T10:00:01.000Z",
      },
      dir,
    );
    const got = takeAttachments(`ok\nattach: ${TranscriptName}\nattach: ${TurnName}\nattach: ${ChatTitleName}`, dir);
    expect(got.names).toEqual([]);
  });

  it("ignores subdirectories", () => {
    mkdirSync(join(dir, "shots"));
    touch("top.png");
    expect(takeAttachments("ok\nattach: shots\nattach: top.png", dir).names).toEqual(["top.png"]);
  });

  it("survives a directory that does not exist", () => {
    expect(takeAttachments("ok\nattach: a.png", join(dir, "nope")).names).toEqual([]);
  });
});

describe("ensureArtifacts", () => {
  it("leaves an empty transcript so a turn with no SDK message still has both files", () => {
    const nested = join(dir, "a", "b");
    ensureArtifacts(nested);
    expect(readFileSync(join(nested, TranscriptName), "utf8")).toBe("");
  });

  it("does not truncate an existing transcript", () => {
    ensureArtifacts(dir);
    appendTranscript({ type: "assistant" }, dir);
    ensureArtifacts(dir);
    expect(readFileSync(join(dir, TranscriptName), "utf8")).toBe('{"type":"assistant"}\n');
  });
});

describe("appendTranscript", () => {
  it("writes one JSON line per message, whatever shape it is", () => {
    ensureArtifacts(dir);
    appendTranscript({ type: "system", subtype: "init" }, dir);
    appendTranscript({ type: "some_kind_this_runtime_has_never_heard_of", nested: { a: [1, 2] } }, dir);
    const lines = readFileSync(join(dir, TranscriptName), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1] ?? "")).toEqual({
      type: "some_kind_this_runtime_has_never_heard_of",
      nested: { a: [1, 2] },
    });
  });
});
