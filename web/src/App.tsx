import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Outlet, Route, Routes } from "react-router";
import { Header } from "./components/Header";
import { LeaveGuard } from "./components/LeaveGuard";
import { ShellStateProvider } from "./components/shell";
import { ToastHost } from "./components/Toast";
import { NotificationsProvider } from "./hooks/useNotifications";
import { TokenGate } from "./components/TokenGate";
import { TooltipProvider } from "./components/ui/tooltip";
import { cn } from "./lib/utils";
import { useViewer } from "./lib/identity";
import { can } from "./lib/rbac";
import { AgentPage } from "./pages/AgentPage";
import { HomePage } from "./pages/HomePage";
import { NodeEditPage } from "./pages/NodeEditPage";
import { NodesPage } from "./pages/NodesPage";
import { RegistriesPage } from "./pages/RegistriesPage";
import { SandboxesPage } from "./pages/SandboxesPage";
import { SecretsPage } from "./pages/SecretsPage";
import { OrgSettingsPage } from "./pages/OrgSettingsPage";
import { SubmitPage } from "./pages/SubmitPage";
import { TaskDetailPage } from "./pages/TaskDetailPage";
import { NotificationsPage } from "./pages/NotificationsPage";
import { TasksPage } from "./pages/TasksPage";
import { UsagePage } from "./pages/UsagePage";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

function Home() {
  const who = useViewer();
  // Home is the box that starts a conversation, so it is the first screen when there is an
  // assistant to talk to and this viewer's roles let them. A control plane without a
  // conductor still opens on the task list.
  if (!who) return null;
  if (who.agentEnabled && can(who, "chat", "view")) return <HomePage />;
  return <Navigate to={can(who, "tasks", "view") ? "/tasks" : "/org/settings"} replace />;
}

function Shell() {
  return (
    <ShellStateProvider>
      <div className="flex h-full min-h-0 flex-col bg-background md:flex-row">
        <Header />
        <main
        className={cn(
          // relative because a scrolling pane has to be a containing block. Radix renders a
          // hidden absolutely-positioned input beside every Switch and Checkbox inside a form;
          // with nothing positioned above it that input hangs off the initial containing block,
          // escapes the pane's overflow and stretches the document instead of the pane.
          // Each page draws its own top bar and scrolls beneath it, so the column itself does not.
          "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        )}
      >
          <Outlet />
        </main>
      </div>
    </ShellStateProvider>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ToastHost>
          <TokenGate>
            {/* Transitions stay on so a screen that suspends (Memory, until its read
                settles) does not commit a blank page in its place. */}
            <BrowserRouter>
              <LeaveGuard />
              <NotificationsProvider>
                <Routes>
                  <Route element={<Shell />}>
                    <Route path="/" element={<Home />} />
                    <Route path="/tasks" element={<TasksPage />} />
                    <Route path="/tasks/:id" element={<TaskDetailPage />} />
                    <Route path="/usage/*" element={<UsagePage />} />
                    <Route path="/submit" element={<SubmitPage />} />
                    <Route path="/nodes" element={<NodesPage />} />
                    <Route path="/nodes/:id" element={<NodeEditPage />} />
                    <Route path="/secrets" element={<SecretsPage />} />
                    <Route path="/registries" element={<RegistriesPage />} />
                    <Route path="/sandboxes/*" element={<SandboxesPage />} />
                    <Route path="/snapshots" element={<Navigate to="/sandboxes/snapshots" replace />} />
                    <Route path="/notifications" element={<NotificationsPage />} />
                    <Route path="/users" element={<Navigate to="/org/settings/members" replace />} />
                    <Route path="/org/*" element={<OrgSettingsPage />} />
                    {/* /* because the tabs are real routes; step 21 adds /agent/chat. */}
                    <Route path="/agent/*" element={<AgentPage />} />
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Route>
                </Routes>
              </NotificationsProvider>
            </BrowserRouter>
          </TokenGate>
        </ToastHost>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
