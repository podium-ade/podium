import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// main() runs when its module loads, so the turn loop cannot be driven from a test. Its
// source is read instead: a steer and a warm follow-up continue the turn with the person's
// words, and neither says them back to the conversation as a progress line, which every
// surface showed as a message of its own under the one the person had just sent.
const main = readFileSync(new URL("./main.ts", import.meta.url), "utf8");

describe("a follow-up", () => {
  it("is not echoed as progress", () => {
    expect(main).not.toMatch(/continuing with/i);
  });

  it("never puts the person's words into a progress line", () => {
    const progress = [...main.matchAll(/say\(\s*invoke,\s*"progress",([^;]*)\);/g)].map((m) => m[1]);
    for (const text of progress) {
      expect(text).not.toMatch(/\bsteered\b|\bwaited\.text\b/);
    }
  });
});
