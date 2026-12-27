import { useEffect, useSyncExternalStore } from "react";

// How many mounted forms hold unsaved edits. LeaveGuard reads it to ask before an in-app
// link drops them; the browser's own prompt covers a reload or a closed tab.
let open = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** useUnsavedAnywhere is whether any mounted form has unsaved edits. */
export function useUnsavedAnywhere(): boolean {
  return useSyncExternalStore(subscribe, () => open > 0);
}

/**
 * useLeaveWarning marks a form's edits as unsaved while `unsaved` holds. The browser asks
 * before a reload or a closed tab drops them, and LeaveGuard asks before an in-app link does.
 * The browser words its question itself; nothing here can change it.
 */
export function useLeaveWarning(unsaved: boolean) {
  useEffect(() => {
    if (!unsaved) return;
    open++;
    notify();
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Older browsers still need returnValue set to show the prompt.
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      open--;
      notify();
    };
  }, [unsaved]);
}
