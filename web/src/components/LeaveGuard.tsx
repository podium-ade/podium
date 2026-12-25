import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useUnsavedAnywhere } from "../lib/unsaved";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

/** Marks the extra history entry LeaveGuard adds while edits are unsaved. */
const GUARD = "podiumLeaveGuard";
/** What `to` holds when the person pressed Back rather than followed a link. */
const BACK = Symbol("back");

const guarded = () => Boolean((window.history.state as Record<string, unknown> | null)?.[GUARD]);

/**
 * LeaveGuard asks before leaving drops unsaved edits. BrowserRouter can't block a navigation,
 * so it works around the router on both ways out:
 *
 *  - A link: it catches the click in the capture phase, ahead of the Link's own handler, which
 *    then sees defaultPrevented and does nothing. A modified click (a new tab) and a link to
 *    another site go through.
 *  - Back (or a phone's back gesture): while edits are unsaved it adds one extra history entry
 *    for this same page. Back then lands on this page's own entry, not the one before, and it
 *    asks. Stay puts the extra entry back; Leave goes back for real. When the edits are saved
 *    or discarded the extra entry is taken away again.
 *
 * A reload or a closed tab is the browser's to ask about (useLeaveWarning).
 */
export function LeaveGuard() {
  const unsaved = useUnsavedAnywhere();
  const navigate = useNavigate();
  const [to, setTo] = useState<string | typeof BACK>();
  const armed = useRef(false);

  useEffect(() => {
    if (!unsaved) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!(a instanceof HTMLAnchorElement) || a.target === "_blank" || a.hasAttribute("download")) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const next = url.pathname + url.search + url.hash;
      if (next === window.location.pathname + window.location.search + window.location.hash) return;
      e.preventDefault();
      e.stopPropagation();
      setTo(next);
    };
    const onPop = () => {
      // Landing on the extra entry (Forward, or a stale Back) is staying, not leaving.
      if (!armed.current || guarded()) return;
      armed.current = false;
      setTo(BACK);
    };
    window.history.pushState({ ...(window.history.state ?? {}), [GUARD]: true }, "");
    armed.current = true;
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPop);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPop);
      armed.current = false;
      // Saved or discarded while still on the extra entry: take it away, so Back isn't spent
      // on a copy of this page.
      if (guarded()) window.history.back();
    };
  }, [unsaved]);

  const stay = () => {
    if (to === BACK) {
      window.history.pushState({ ...(window.history.state ?? {}), [GUARD]: true }, "");
      armed.current = true;
    }
    setTo(undefined);
  };
  const leave = () => {
    const next = to;
    setTo(undefined);
    if (next === BACK) window.history.back();
    else if (next) navigate(next);
  };

  return (
    <Dialog open={to !== undefined} onOpenChange={(o) => !o && stay()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Leave without saving?</DialogTitle>
          <DialogDescription>What you changed on this page isn&rsquo;t saved. Leaving drops it.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={stay}>
            Stay
          </Button>
          <Button variant="destructive" onClick={leave}>
            Leave
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
