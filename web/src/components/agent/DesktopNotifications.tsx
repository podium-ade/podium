import { useId, useState } from "react";
import { BellRing } from "lucide-react";
import { showDesktop, turnOff, turnOn, useDesktopNotifications } from "../../lib/desktopNotify";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

/**
 * DesktopNotifications is this browser's switch for reminders that pop up on the computer.
 * Turning it on is what asks the browser, the one moment a browser lets a page ask. A browser
 * that was told no says so, and where to change it: a page cannot ask twice.
 */
export function DesktopNotifications() {
  const state = useDesktopNotifications();
  const id = useId();
  const [asking, setAsking] = useState(false);
  if (state === "unsupported") return null;

  const hint =
    state === "blocked"
      ? "This browser blocks notifications from Podium. Allow them in the site settings (the icon left of the address), then come back."
      : state === "on"
        ? "When one comes due while Podium is in a background tab or behind another window, it pops up on this computer."
        : "Have a reminder pop up on this computer when it comes due while you are away from Podium. Your browser asks first.";

  return (
    <div
      data-testid="desktop-notifications"
      data-state={state}
      className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-md border border-border bg-panel px-4 py-3 sm:px-5"
    >
      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-sm bg-raised text-soft">
        <BellRing className="size-4" />
      </span>
      <div className="min-w-0 flex-1 basis-64 space-y-0.5">
        <label htmlFor={id} className="block text-sm font-semibold text-fg">
          Desktop notifications
        </label>
        <p id={`${id}-hint`} className={state === "blocked" ? "m-0 text-xs text-warn" : "m-0 text-xs text-muted"}>
          {hint}
        </p>
      </div>
      <div className="ml-auto flex items-center gap-3">
        {state === "on" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() =>
              showDesktop(
                { tag: "podium-test", title: "Reminder", body: "This is how a reminder shows up on this computer." },
                () => {},
              )
            }
          >
            Send a test
          </Button>
        ) : null}
        <Switch
          id={id}
          data-testid="desktop-notifications-switch"
          aria-describedby={`${id}-hint`}
          checked={state === "on"}
          disabled={state === "blocked" || asking}
          onCheckedChange={async (on) => {
            if (!on) return turnOff();
            setAsking(true);
            try {
              await turnOn();
            } finally {
              setAsking(false);
            }
          }}
        />
      </div>
    </div>
  );
}
