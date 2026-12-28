import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopState, showDesktop, turnOff, turnOn } from "./desktopNotify";

type Perm = "default" | "granted" | "denied";

/** FakeNotification is the browser's, as far as these use it: a permission, a request, and what was shown. */
function install(initial: Perm, answer: Perm = "granted") {
  const shown: { title: string; opts: NotificationOptions; close: () => void; onclick?: () => void }[] = [];
  class FakeNotification {
    static permission: Perm = initial;
    static requestPermission = vi.fn(async () => {
      FakeNotification.permission = answer;
      return answer;
    });
    onclick: (() => void) | null = null;
    close = vi.fn();
    constructor(title: string, opts: NotificationOptions) {
      const self = { title, opts, close: this.close } as (typeof shown)[number];
      Object.defineProperty(self, "onclick", { get: () => this.onclick ?? undefined });
      shown.push(self);
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  return { shown, Fake: FakeNotification };
}

describe("desktop notifications", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it("is unsupported where the browser has none", () => {
    vi.stubGlobal("Notification", undefined);
    // stubGlobal leaves the key; a browser without the API has none.
    delete (window as { Notification?: unknown }).Notification;
    expect(desktopState()).toBe("unsupported");
  });

  it("asks the browser once, from turning it on, and keeps it on", async () => {
    const { Fake } = install("default");
    expect(desktopState()).toBe("ask");
    expect(await turnOn()).toBe("on");
    expect(Fake.requestPermission).toHaveBeenCalledTimes(1);
    await turnOn();
    expect(Fake.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("says blocked when the browser was told no", async () => {
    install("default", "denied");
    expect(await turnOn()).toBe("blocked");
  });

  it("turns off in this browser, keeping the permission", async () => {
    const { shown } = install("granted");
    expect(desktopState()).toBe("on");
    turnOff();
    expect(desktopState()).toBe("off");
    expect(showDesktop({ tag: "t", title: "Reminder", body: "x" }, () => {})).toBeNull();
    expect(shown).toHaveLength(0);
    expect(await turnOn()).toBe("on");
  });

  it("shows one tagged, and a click opens what it is about", () => {
    const { shown } = install("granted");
    const open = vi.fn();
    showDesktop({ tag: "inbox:7", title: "Reminder · “Release”", body: "Check the canary" }, open);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Reminder · “Release”");
    expect(shown[0]!.opts).toMatchObject({ tag: "inbox:7", body: "Check the canary" });
    shown[0]!.onclick?.();
    expect(open).toHaveBeenCalledTimes(1);
    expect(shown[0]!.close).toHaveBeenCalled();
  });
});
