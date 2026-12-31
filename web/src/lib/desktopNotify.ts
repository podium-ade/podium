import { useSyncExternalStore } from "react";

/**
 * Desktop notifications are the browser's own: a reminder that comes due while Podium is in a
 * background tab, or behind another window, pops up on this computer. Whether it may is the
 * browser's permission for this site, which only a click can ask for; and, once given, this
 * browser's own choice to keep it, so a person can turn them off here without digging through
 * site settings. Both belong to this browser alone, as the permission does.
 */

const KEY = "podium.desktopNotifications";
const CHANGED = "podium:desktop-notifications";

/** DesktopState is what this browser allows: unsupported, not asked yet, blocked, or on/off. */
export type DesktopState = "unsupported" | "ask" | "blocked" | "on" | "off";

/** supported is whether this browser can show one at all: it needs the API and a secure page. */
export function supported(): boolean {
  return typeof window !== "undefined" && "Notification" in window && window.isSecureContext !== false;
}

/** desktopState is where this browser stands now. */
export function desktopState(): DesktopState {
  if (!supported()) return "unsupported";
  switch (Notification.permission) {
    case "granted":
      return readChoice() === "off" ? "off" : "on";
    case "denied":
      return "blocked";
    default:
      return "ask";
  }
}

function readChoice(): string {
  try {
    return window.localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

function writeChoice(v: "on" | "off") {
  try {
    window.localStorage.setItem(KEY, v);
  } catch {
    // A browser that keeps nothing keeps them on, as the permission says.
  }
  window.dispatchEvent(new Event(CHANGED));
}

/**
 * turnOn asks the browser, if it has not been asked, and keeps them on. It must run from a
 * click: a browser ignores, or quietly blocks, a request nobody asked for.
 */
export async function turnOn(): Promise<DesktopState> {
  if (!supported()) return "unsupported";
  if (Notification.permission === "default") {
    try {
      await Notification.requestPermission();
    } catch {
      // An old browser that only takes a callback; its answer is read below all the same.
    }
  }
  if (Notification.permission === "granted") writeChoice("on");
  else window.dispatchEvent(new Event(CHANGED));
  return desktopState();
}

/** turnOff stops them in this browser, keeping the permission for turning them back on. */
export function turnOff() {
  writeChoice("off");
}

function subscribe(onChange: () => void): () => void {
  // The permission can change in the browser's site settings, which says so through the
  // Permissions API where there is one, and on coming back to the page everywhere.
  let status: PermissionStatus | null = null;
  let gone = false;
  navigator.permissions
    ?.query({ name: "notifications" as PermissionName })
    .then((s) => {
      if (gone) return;
      status = s;
      s.addEventListener("change", onChange);
    })
    .catch(() => {});
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", onChange);
  window.addEventListener("focus", onChange);
  return () => {
    gone = true;
    status?.removeEventListener("change", onChange);
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("storage", onChange);
    window.removeEventListener("focus", onChange);
  };
}

/** useDesktopNotifications is where this browser stands, kept current. */
export function useDesktopNotifications(): DesktopState {
  return useSyncExternalStore(subscribe, desktopState, () => "unsupported" as const);
}

/** away is whether the person is not looking at Podium: another tab, another window. */
export function away(): boolean {
  return document.visibilityState === "hidden" || !document.hasFocus();
}

/**
 * showDesktop pops one up, if this browser has them on. Its tag is the inbox row's, so the
 * same reminder seen by two open tabs is one notification, not two. Clicking it brings
 * Podium forward at what it is about.
 */
export function showDesktop(
  n: { tag: string; title: string; body: string },
  onClick: () => void,
): Notification | null {
  if (desktopState() !== "on") return null;
  try {
    const shown = new Notification(n.title, { tag: n.tag, body: n.body, icon: "/icon-192.png" });
    shown.onclick = () => {
      window.focus();
      onClick();
      shown.close();
    };
    return shown;
  } catch {
    // Some mobile browsers have the API but take notifications only from a service worker;
    // the toast and the bell still have it.
    return null;
  }
}
