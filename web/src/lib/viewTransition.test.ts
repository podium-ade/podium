import { afterEach, describe, expect, it, vi } from "vitest";
import { morph } from "./viewTransition";

type Start = (cb: () => Promise<void>) => unknown;
type Doc = Omit<Document, "startViewTransition"> & { startViewTransition?: Start };
const doc = document as unknown as Doc;

afterEach(() => {
  delete doc.startViewTransition;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function motion(reduce: boolean) {
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: reduce && q.includes("reduce") }));
}

describe("morph", () => {
  it("just runs the update where there are no view transitions", () => {
    motion(false);
    const update = vi.fn();
    morph(update, () => true);
    expect(update).toHaveBeenCalledOnce();
  });

  it("does not animate for somebody who asked for less motion", () => {
    motion(true);
    const start = vi.fn();
    doc.startViewTransition = start;
    const update = vi.fn();
    morph(update, () => true);
    expect(update).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });

  it("holds the transition until the new screen is in the document", async () => {
    motion(false);
    let settled: Promise<void> | undefined;
    doc.startViewTransition = (cb: () => Promise<void>) => {
      settled = cb();
    };
    document.body.innerHTML = `<div data-home=""></div>`;
    const update = vi.fn();
    morph(update, () => document.querySelector("[data-home]") === null);
    expect(update).toHaveBeenCalledOnce();
    let done = false;
    void settled?.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    document.querySelector("[data-home]")?.remove();
    await vi.waitFor(() => expect(done).toBe(true));
  });

  it("gives up waiting rather than hold the screen", async () => {
    motion(false);
    let settled: Promise<void> | undefined;
    doc.startViewTransition = (cb: () => Promise<void>) => {
      settled = cb();
    };
    morph(() => {}, () => false, 20);
    await expect(settled).resolves.toBeUndefined();
  });
});
