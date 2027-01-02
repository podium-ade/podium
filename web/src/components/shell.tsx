import { createContext, useCallback, useContext, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { Chat } from "../gen/podium/agent/v1/agent_pb";

const COLLAPSE_KEY = "podium-relay-sidebar-collapsed";

type ShellState = {
  navOpen: boolean;
  setNavOpen: (open: boolean) => void;
  collapsed: boolean;
  toggleCollapsed: () => void;
  /**
   * viewing is the chat open on screen, as the conversation itself describes it. The sidebar
   * lists the viewer's own chats, and this is how it can say where they are when the open one
   * is not among them: a chat shared with the workspace, or one an admin is reading.
   */
  viewing: Chat | undefined;
  setViewing: Dispatch<SetStateAction<Chat | undefined>>;
};

const ShellContext = createContext<ShellState | null>(null);

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "true";
  } catch {
    return false;
  }
}

export function ShellStateProvider({ children }: { children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [viewing, setViewing] = useState<Chat | undefined>(undefined);
  const toggleCollapsed = useCallback(() => {
    setCollapsed((value) => {
      const next = !value;
      try {
        localStorage.setItem(COLLAPSE_KEY, String(next));
      } catch {
        // The width still changes for this visit.
      }
      return next;
    });
  }, []);
  return (
    <ShellContext.Provider value={{ navOpen, setNavOpen, collapsed, toggleCollapsed, viewing, setViewing }}>
      {children}
    </ShellContext.Provider>
  );
}

// The sidebar and the top bar both read this. It lives with the provider so they share one state.
// oxlint-disable-next-line react/only-export-components
export function useShell(): ShellState {
  return (
    useContext(ShellContext) ?? {
      navOpen: false,
      setNavOpen: () => {},
      collapsed: false,
      toggleCollapsed: () => {},
      viewing: undefined,
      setViewing: () => {},
    }
  );
}

