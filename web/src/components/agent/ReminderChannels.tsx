import { useId, useState, type ReactNode } from "react";
import { BellRing } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import slack from "../../assets/marks/slack.svg";
import { useBrand } from "../../lib/brand";
import { agent, errorMessage } from "../../lib/client";
import { showDesktop, turnOff, turnOn, useDesktopNotifications } from "../../lib/desktopNotify";
import { remindersKey } from "../../lib/reminders";
import { useToast } from "../Toast";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

/**
 * ReminderChannels is how a person is told of their reminders beyond the inbox and the
 * conversation each was set in: a pop-up on this computer, which this browser decides, and a
 * Slack direct message, which follows them everywhere, Podium closed or not.
 */
export function ReminderChannels({ slackAvailable, slackDm }: { slackAvailable: boolean; slackDm: boolean }) {
  return (
    <section
      aria-label="How you are told"
      className="divide-y divide-border overflow-hidden rounded-md border border-border bg-panel"
    >
      <DesktopChannel />
      <SlackChannel available={slackAvailable} on={slackDm} />
    </section>
  );
}

function Channel({
  id,
  icon,
  title,
  hint,
  warn,
  testId,
  state,
  children,
}: {
  id: string;
  icon: ReactNode;
  title: string;
  hint: string;
  warn?: boolean;
  testId: string;
  state: string;
  children: ReactNode;
}) {
  return (
    <div data-testid={testId} data-state={state} className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3 sm:px-5">
      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-sm bg-raised text-soft">
        {icon}
      </span>
      <div className="min-w-0 flex-1 basis-64 space-y-0.5">
        <label htmlFor={id} className="block text-sm font-semibold text-fg">
          {title}
        </label>
        <p id={`${id}-hint`} className={warn ? "m-0 text-xs text-warn" : "m-0 text-xs text-muted"}>
          {hint}
        </p>
      </div>
      <div className="ml-auto flex items-center gap-3">{children}</div>
    </div>
  );
}

/**
 * DesktopChannel is this browser's switch for reminders that pop up on the computer. Turning it
 * on is what asks the browser, the one moment a browser lets a page ask. A browser that was told
 * no says so, and where to change it: a page cannot ask twice.
 */
function DesktopChannel() {
  const state = useDesktopNotifications();
  const brand = useBrand();
  const id = useId();
  const [asking, setAsking] = useState(false);
  if (state === "unsupported") return null;
  const hint =
    state === "blocked"
      ? `This browser blocks notifications from ${brand}. Allow them in the site settings (the icon left of the address), then come back.`
      : state === "on"
        ? `When one comes due while ${brand} is in a background tab or behind another window, it pops up on this computer.`
        : `Have a reminder pop up on this computer when it comes due while you are away from ${brand}. Your browser asks first.`;
  return (
    <Channel
      id={id}
      icon={<BellRing className="size-4" />}
      title="Desktop notifications"
      hint={hint}
      warn={state === "blocked"}
      testId="desktop-notifications"
      state={state}
    >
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
    </Channel>
  );
}

/**
 * SlackChannel is the person's switch for every reminder of theirs as a Slack direct message,
 * kept by the conductor, so it holds in every browser and with none open. One set in a Slack
 * thread is said there already and is not sent again.
 */
function SlackChannel({ available, on }: { available: boolean; on: boolean }) {
  const id = useId();
  const brand = useBrand();
  const qc = useQueryClient();
  const toast = useToast();
  const set = useMutation({
    mutationFn: (slackDm: boolean) => agent.setReminderPrefs({ prefs: { slackDm } }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: remindersKey });
    },
    onError: (err) => toast(errorMessage(err)),
  });
  const checked = set.isPending ? set.variables : on;
  const hint = !available
    ? on
      ? "Slack is not connected, so nothing can be sent there now. Turn this off, or connect Slack again."
      : "Slack is not connected, so reminders come here, and in the conversation each was set in."
    : on
      ? `Every reminder is sent to you on Slack too, so it reaches you with ${brand} closed. One set in a Slack thread is said there instead.`
      : `Send every reminder to you on Slack too, so it reaches you with ${brand} closed. One set in a Slack thread is said there already.`;
  return (
    <Channel
      id={id}
      icon={<img src={slack} alt="" className="size-4" />}
      title="Slack direct messages"
      hint={hint}
      warn={!available && on}
      testId="slack-reminders"
      state={on ? "on" : "off"}
    >
      <Switch
        id={id}
        data-testid="slack-reminders-switch"
        aria-describedby={`${id}-hint`}
        checked={checked}
        // Turning it off is always allowed; on needs Slack.
        disabled={set.isPending || (!available && !on)}
        onCheckedChange={(v) => set.mutate(v)}
      />
    </Channel>
  );
}
