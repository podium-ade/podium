import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useUnsavedAnywhere } from "../lib/unsaved";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

/**
 * LeaveGuard asks before an in-app link drops unsaved edits. BrowserRouter can't block a
 * navigation, so it catches the click first: in the capture phase, ahead of the Link's own
 * handler, which then sees defaultPrevented and does nothing. A modified click (a new tab)
 * and a link to another site go through.
 */
export function LeaveGuard() {
  const unsaved = useUnsavedAnywhere();
  const navigate = useNavigate();
  const [to, setTo] = useState<string>();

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
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [unsaved]);

  return (
    <Dialog open={to !== undefined} onOpenChange={(o) => !o && setTo(undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Leave without saving?</DialogTitle>
          <DialogDescription>What you changed on this page isn&rsquo;t saved. Leaving drops it.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setTo(undefined)}>
            Stay
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              const next = to;
              setTo(undefined);
              if (next) navigate(next);
            }}
          >
            Leave
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
