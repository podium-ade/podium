import { describe, expect, it } from "vitest";

import { Timings } from "./timings.js";

describe("Timings", () => {
  it("gives each phase its own duration, in order, and the total since the start", () => {
    let now = 100;
    const t = new Timings(() => now, 0);
    now = 160;
    t.mark("boot");
    now = 1660.4;
    t.mark("serve");
    now = 2000;
    t.mark("step1");
    expect(t.line()).toBe("timings: boot=160ms serve=1500ms step1=340ms total=2000ms");
  });
});
