import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { cn } from "@/lib/utils";
import { readTheme, syncTheme, toggleTheme, watchSystemTheme, type Theme } from "../lib/theme";

const iconButton =
  "grid size-11 shrink-0 place-items-center rounded-md text-muted hover:bg-raised hover:text-fg md:size-9";

/**
 * ThemeToggle switches between the light and dark theme. It sits at the foot of the sidebar,
 * beside the account, and so in the navigation drawer on a phone.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const [theme, setTheme] = useState<Theme>(() =>
    typeof document === "undefined" ? "light" : readTheme(),
  );
  useEffect(() => {
    syncTheme();
    return watchSystemTheme(setTheme);
  }, []);
  const dark = theme === "dark";
  return (
    <button
      type="button"
      aria-pressed={dark}
      aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
      onClick={() => setTheme(toggleTheme())}
      className={cn(iconButton, className)}
    >
      {dark ? <Sun className="size-[18px] stroke-[1.8]" /> : <Moon className="size-[18px] stroke-[1.8]" />}
    </button>
  );
}
