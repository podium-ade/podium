import { Suspense } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { MemoryPanel } from "./MemoryPanel";
import { ViewerContext, type Viewer } from "../../lib/identity";
import { IdentityKind } from "../../gen/podium/v1/identity_pb";
import { ToastHost } from "../Toast";
import { create } from "@bufbuild/protobuf";
import { AgentBackendSchema } from "../../gen/podium/agent/v1/agent_pb";

const listMemories = vi.fn();
const searchMemories = vi.fn();
const deleteMemory = vi.fn();
const getMemorySettings = vi.fn();
const setMemorySettings = vi.fn();
const setMemoryEnabled = vi.fn();
const listAgents = vi.fn();

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    agent: {
      listMemories: (...a: unknown[]) => listMemories(...a),
      searchMemories: (...a: unknown[]) => searchMemories(...a),
      deleteMemory: (...a: unknown[]) => deleteMemory(...a),
      getMemorySettings: (...a: unknown[]) => getMemorySettings(...a),
      setMemorySettings: (...a: unknown[]) => setMemorySettings(...a),
      setMemoryEnabled: (...a: unknown[]) => setMemoryEnabled(...a),
      listAgents: (...a: unknown[]) => listAgents(...a),
    },
  };
});

function admin(): Viewer {
  return {
    login: "local",
    displayName: "",
    kind: IdentityKind.LOCAL_TOKEN,
    agentEnabled: true,
    serverVersion: "test",
    roles: [],
    claimed: false,
    hostedDomain: "",
    canClaim: false,
    googleAuthEnabled: false,
    claimDomain: "",
    pictureUrl: "",
  };
}

function member(): Viewer {
  return {
    ...admin(),
    login: "ada@acme.com",
    kind: IdentityKind.USER,
    roles: ["member"],
    claimed: true,
    googleAuthEnabled: true,
  };
}

function mount(viewer?: Viewer) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ViewerContext.Provider value={viewer}>
      <QueryClientProvider client={qc}>
        <ToastHost>
          <MemoryRouter>
            <Suspense fallback={null}>
              <MemoryPanel />
            </Suspense>
          </MemoryRouter>
        </ToastHost>
      </QueryClientProvider>
    </ViewerContext.Provider>,
  );
}

const providers = [
  { provider: "anthropic", label: "Anthropic", available: true, reason: "" },
  { provider: "xai", label: "xAI", available: false, reason: "No xAI key is saved for everyone." },
  { provider: "openai", label: "OpenAI", available: true, reason: "" },
  { provider: "google", label: "Google", available: false, reason: "No Google key is saved for everyone." },
];

function settings(over: Record<string, unknown> = {}) {
  return {
    provider: "",
    model: "",
    setBy: "",
    proxyEnabled: true,
    providers,
    ...over,
  };
}

const backends = [
  create(AgentBackendSchema, {
    id: "claude",
    displayName: "Claude",
    provider: "anthropic",
    defaultModel: "claude-sonnet-5-5",
    ready: true,
    models: [
      { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", note: "Speed and intelligence." },
      { id: "claude-haiku-5-5", displayName: "Claude Haiku 5.5", note: "Fastest and cheapest.", contextTokens: 200_000 },
    ],
  }),
  create(AgentBackendSchema, {
    id: "openai",
    displayName: "OpenAI",
    provider: "openai",
    // Memory runs on the shared key, which the settings say is there, whatever this says.
    ready: false,
    models: [{ id: "gpt-5-mini", displayName: "GPT-5 mini" }],
  }),
  create(AgentBackendSchema, {
    id: "grok",
    displayName: "Grok",
    provider: "xai",
    ready: true,
    models: [{ id: "grok-4.6", displayName: "Grok 4.6" }],
  }),
];

const memory = {
  id: "ed1bd235-bd25-483c-beff-4d54ff776e52",
  text: "Bob owns the Podium scheduler.",
  factType: "world",
  tags: ["source:slack", "playbook:general"],
  metadata: {
    session_id: "sess_01abc",
    turn_id: "turn_01abc",
    task_id: "task_01xyz",
    source_ref: "C0123/1725000000.000100/1725000000.000100",
    source_url: "https://example.slack.com/archives/C0123/p1725000000000100",
  },
  createdAt: timestampFromDate(new Date(Date.now() - 60_000)),
  entities: ["Bob", "scheduler"],
  context: "podium agent, playbook general",
  documentId: "turn_01abc",
};

describe("MemoryPanel", () => {
  beforeEach(() => {
    vi.useRealTimers();
    listMemories.mockReset();
    searchMemories.mockReset();
    deleteMemory.mockReset();
    getMemorySettings.mockReset();
    setMemorySettings.mockReset();
    listAgents.mockReset();
    listMemories.mockResolvedValue({ items: [memory], nextCursor: "", total: 1 });
    searchMemories.mockResolvedValue({ items: [] });
    deleteMemory.mockResolvedValue({});
    getMemorySettings.mockResolvedValue({
      settings: settings({ provider: "anthropic", model: "claude-haiku-5-5", setBy: "ada" }),
    });
    listAgents.mockResolvedValue({ agents: backends });
  });

  it("shows a memory with the provenance a human needs to judge it", async () => {
    mount();
    const row = await screen.findByTestId("memory-row");

    expect(row).toHaveTextContent("Bob owns the Podium scheduler.");
    expect(row).toHaveTextContent("world");
    expect(row).toHaveTextContent("general");
    expect(row).toHaveTextContent("1m ago");
    expect(row).toHaveTextContent("about Bob, scheduler");

    // The source chip links back to the conversation that produced it.
    expect(screen.getByRole("link", { name: "slack" })).toHaveAttribute(
      "href",
      "https://example.slack.com/archives/C0123/p1725000000000100",
    );
    // And the task it came out of is one click away, so the logs are too.
    expect(screen.getByRole("link", { name: "task_01xyz" })).toHaveAttribute(
      "href",
      "/tasks/task_01xyz",
    );
  });

  it("does not link a source it has no url for", async () => {
    listMemories.mockResolvedValue({
      items: [{ ...memory, metadata: { turn_id: "turn_01abc" } }],
      nextCursor: "",
    });
    mount();
    const row = await screen.findByTestId("memory-row");
    expect(row).toHaveTextContent("slack");
    expect(screen.queryByRole("link", { name: "slack" })).toBeNull();
    expect(screen.queryByRole("link", { name: /task_/ })).toBeNull();
  });

  it("says so rather than showing 1970 when the memory has no timestamp", async () => {
    listMemories.mockResolvedValue({
      items: [{ ...memory, createdAt: undefined }],
      nextCursor: "",
    });
    mount();
    expect(await screen.findByRole("cell", { name: "Unknown" })).toBeInTheDocument();
  });

  it("searches instead of listing once something is typed", async () => {
    searchMemories.mockResolvedValue({ items: [{ ...memory, text: "a searched fact" }] });
    mount();
    await screen.findByTestId("memory-row");

    await userEvent.type(screen.getByTestId("memory-search"), "who owns the scheduler");

    await waitFor(() =>
      expect(searchMemories).toHaveBeenCalledWith({ query: "who owns the scheduler", limit: 25 }),
    );
    expect(await screen.findByText("a searched fact")).toBeInTheDocument();
  });

  it("says a search matched nothing without claiming the memory is empty", async () => {
    mount();
    await userEvent.type(await screen.findByTestId("memory-search"), "nothing like this");
    expect(await screen.findByText("Nothing remembered matches that.")).toBeInTheDocument();
  });

  it("asks before forgetting, and the row goes when it is confirmed", async () => {
    mount();
    await userEvent.click(await screen.findByTestId("memory-delete"));

    expect(
      screen.getByText("Forget this? Every future agent turn stops seeing it."),
    ).toBeInTheDocument();
    expect(deleteMemory).not.toHaveBeenCalled();

    listMemories.mockResolvedValue({ items: [], nextCursor: "" });
    await userEvent.click(screen.getByTestId("memory-delete-confirm"));

    await waitFor(() =>
      expect(deleteMemory).toHaveBeenCalledWith({ id: "ed1bd235-bd25-483c-beff-4d54ff776e52" }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Forgotten");
    await waitFor(() => expect(screen.queryByTestId("memory-row")).toBeNull());
  });

  it("does not offer to forget what the engine worked out from other memories", async () => {
    listMemories.mockResolvedValue({
      items: [memory, { ...memory, id: "obs", text: "Bob runs scheduling.", factType: "observation" }],
      nextCursor: "",
      total: 2,
    });
    mount();
    const [fact, derived] = await screen.findAllByTestId("memory-row");
    expect(within(fact).getByTestId("memory-delete")).toBeInTheDocument();
    expect(within(fact).queryByText(/Worked out from other memories/)).toBeNull();
    expect(within(derived).queryByTestId("memory-delete")).toBeNull();
    expect(within(derived).getByText(/Worked out from other memories/)).toBeInTheDocument();
  });

  it("keeps the memory when the confirm is declined", async () => {
    mount();
    await userEvent.click(await screen.findByTestId("memory-delete"));
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));

    expect(deleteMemory).not.toHaveBeenCalled();
    expect(screen.getByTestId("memory-row")).toBeInTheDocument();
  });

  it("says the memory is not configured rather than showing an error", async () => {
    let rejectList: (err: unknown) => void = () => {};
    listMemories.mockReturnValue(
      new Promise((_, reject) => {
        rejectList = reject;
      }),
    );
    mount(member());
    // The empty bank and the search are other screens. Neither paints before
    // this request says the service is missing.
    expect(screen.queryByTestId("memory-search")).toBeNull();
    expect(screen.queryByText("Nothing remembered yet.")).toBeNull();
    await waitFor(() => expect(listMemories).toHaveBeenCalled());
    rejectList(new ConnectError("memory is not configured on this host", Code.FailedPrecondition));
    expect(await screen.findByText("Memory isn't set up yet")).toBeInTheDocument();
    expect(screen.getByText(/Ask your administrator to turn it on/)).toBeInTheDocument();
    expect(screen.queryByText(/PODIUM_AGENT_MEMORY/)).toBeNull();
    expect(screen.queryByTestId("memory-search")).toBeNull();
    expect(screen.queryByText("Nothing remembered yet.")).toBeNull();
  });

  it("says an install has no memory service, without guessing at a table first", async () => {
    let reject: (err: unknown) => void = () => {};
    getMemorySettings.mockReturnValue(new Promise((_, r) => (reject = r)));
    const { container } = mount(member());
    await waitFor(() => expect(getMemorySettings).toHaveBeenCalled());
    expect(container.querySelector(".animate-pulse, [aria-busy=true], table")).toBeNull();

    reject(new ConnectError("memory is not configured on this host", Code.FailedPrecondition));
    expect(await screen.findByText("Memory isn't set up yet")).toBeInTheDocument();
    expect(screen.getByText(/Ask your administrator/)).toBeInTheDocument();
    expect(listMemories).not.toHaveBeenCalled();
  });

  it("does not send an administrator to their administrator", async () => {
    getMemorySettings.mockRejectedValue(
      new ConnectError("memory is not configured on this host", Code.FailedPrecondition),
    );
    mount(admin());
    expect(await screen.findByText(/This installation has no memory service/)).toBeInTheDocument();
    expect(screen.queryByText(/Ask your administrator/)).toBeNull();
  });

  it("keeps the rest of the page while the list is first read", async () => {
    listMemories.mockReturnValue(new Promise(() => {}));
    getMemorySettings.mockResolvedValue({
      settings: settings({ managed: true, enabled: true, engineState: "running" }),
    });
    const { container } = mount(admin());
    expect(await screen.findByTestId("memory-engine")).toBeInTheDocument();
    await waitFor(() => expect(listMemories).toHaveBeenCalled());
    expect(screen.getByTestId("memory-engine")).toBeVisible();
    expect(container.querySelector("table")).toBeNull();
  });

  it("points a human at the empty memory rather than at nothing", async () => {
    let resolveList: (value: { items: never[]; nextCursor: string }) => void = () => {};
    listMemories.mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );
    mount();
    expect(screen.queryByTestId("memory-search")).toBeNull();
    expect(screen.queryByText("Nothing remembered yet.")).toBeNull();

    resolveList({ items: [], nextCursor: "" });
    expect(await screen.findByText("Nothing remembered yet.")).toBeInTheDocument();
  });

  it("shows the first memory without a reload", async () => {
    listMemories.mockResolvedValueOnce({ items: [], nextCursor: "", total: 0 });
    listMemories.mockResolvedValue({ items: [memory], nextCursor: "", total: 1 });
    mount();
    expect(await screen.findByText("Nothing remembered yet.")).toBeInTheDocument();
    expect(await screen.findByTestId("memory-row", {}, { timeout: 8000 })).toBeInTheDocument();
  }, 12_000);

  it("keeps the list usable when the conductor is down", async () => {
    listMemories.mockRejectedValue(
      new ConnectError("podium-agent is not reachable", Code.Unavailable),
    );
    mount();
    expect(await screen.findByText(/podium-agent is not reachable/)).toBeInTheDocument();
    expect(screen.getByTestId("memory-search")).toBeInTheDocument();
  });

  it("says plainly when the memory service is not answering, and retries", async () => {
    listMemories.mockRejectedValueOnce(
      new ConnectError("the memory service is not answering", Code.Unavailable),
    );
    mount();
    expect(await screen.findByText("The memory service isn't answering")).toBeInTheDocument();
    // The card stops looking healthy, and no "0 memories" reads as an empty memory.
    expect(await screen.findByTestId("memory-model")).toHaveTextContent(
      "The memory service isn't answering, so nothing new is being remembered.",
    );
    expect(screen.queryByText(/memories?, newest first/)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Bob owns the Podium scheduler.")).toBeInTheDocument();
    expect(screen.queryByText("The memory service isn't answering")).toBeNull();
    expect(screen.getByTestId("memory-model")).toHaveTextContent("using your saved Anthropic key");
  });

  it("pages through the memory on the shared pager", async () => {
    const page = (n: number) =>
      Array.from({ length: n === 3 ? 10 : 25 }, (_, i) => ({
        ...memory,
        id: `p${n}-${i}`,
        text: `fact ${n}.${i}`,
      }));
    listMemories.mockImplementation(({ offset }: { offset?: number }) => {
      const n = Math.floor((offset ?? 0) / 25) + 1;
      return Promise.resolve({ items: page(n), nextCursor: n < 3 ? String(n * 25) : "", total: 60 });
    });
    mount();
    expect(await screen.findByText("fact 1.0")).toBeInTheDocument();
    expect(
      screen.getByText((_, el) => el?.tagName === "P" && el.textContent === "60 memories, newest first"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("pager-summary")).toHaveTextContent("1–25 of 60 memories");
    expect(screen.getByRole("button", { name: /previous/i })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText("fact 2.0")).toBeInTheDocument();
    expect(screen.queryByText("fact 1.0")).toBeNull();
    expect(listMemories).toHaveBeenLastCalledWith({ offset: 25, limit: 25 });
    expect(screen.getByTestId("pager-summary")).toHaveTextContent("26–50 of 60 memories");

    await userEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText("fact 3.0")).toBeInTheDocument();
    expect(screen.getByTestId("pager-summary")).toHaveTextContent("51–60 of 60 memories");
    expect(screen.getByRole("button", { name: /next/i })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: /previous/i }));
    expect(await screen.findByText("fact 2.0")).toBeInTheDocument();
  });

  it("steps back to a page that has something when the memory shrinks under the one being read", async () => {
    let total = 30;
    listMemories.mockImplementation(({ offset }: { offset?: number }) => {
      const from = offset ?? 0;
      const n = Math.max(0, Math.min(25, total - from));
      const items = Array.from({ length: n }, (_, i) => ({
        ...memory,
        id: `m${from + i}`,
        text: `fact ${from + i}`,
      }));
      return Promise.resolve({ items, nextCursor: "", total });
    });
    mount();
    expect(await screen.findByText("fact 0")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /next/i }));
    expect(await screen.findByText("fact 25")).toBeInTheDocument();

    // Forgotten elsewhere: 18 are left, all on page 1. Forgetting one here re-reads page 2.
    total = 18;
    deleteMemory.mockResolvedValue({});
    await userEvent.click(screen.getAllByRole("button", { name: "Forget this memory" })[0]);
    await userEvent.click(await screen.findByRole("button", { name: "Forget" }));

    expect(await screen.findByText("fact 0")).toBeInTheDocument();
    expect(screen.queryByText("Nothing remembered yet.")).toBeNull();
    expect(
      screen.getByText((_, el) => el?.tagName === "P" && el.textContent === "18 memories, newest first"),
    ).toBeInTheDocument();
  });

  it("keeps the pager with nowhere to page to when everything fits on one page", async () => {
    mount();
    await screen.findByTestId("memory-row");
    expect(screen.getByRole("button", { name: /previous/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /next/i })).toBeDisabled();
  });
});

describe("Memory model settings", () => {
  beforeEach(() => {
    listMemories.mockReset();
    getMemorySettings.mockReset();
    setMemorySettings.mockReset();
    listAgents.mockReset();
    listMemories.mockResolvedValue({ items: [memory], nextCursor: "", total: 1 });
    listAgents.mockResolvedValue({ agents: backends });
  });

  /** Opens the sheet from the card's pill, once the models are listed. */
  async function openSheet() {
    await userEvent.click(await screen.findByTestId("memory-model-change"));
    const sheet = await screen.findByTestId("memory-model-sheet");
    await within(sheet).findByText("gpt-5-mini");
    return sheet;
  }

  it("shows a member what is in use, with nothing to change", async () => {
    getMemorySettings.mockResolvedValue({
      settings: settings({ provider: "anthropic", model: "claude-haiku-5-5", setBy: "ada" }),
    });
    mount(member());
    const card = await screen.findByTestId("memory-model");
    expect(await within(card).findByText(/Haiku 5\.5/)).toBeInTheDocument();
    expect(within(card).getByText(/saved Anthropic key/)).toBeInTheDocument();
    expect(within(card).queryByTestId("memory-model-change")).toBeNull();
  });

  it("preselects nothing when nothing is chosen, and saves a deliberate pick once", async () => {
    getMemorySettings.mockResolvedValue({ settings: settings() });
    setMemorySettings.mockResolvedValue({
      settings: settings({ provider: "anthropic", model: "claude-haiku-5-5", setBy: "local" }),
    });
    mount(admin());
    const card = await screen.findByTestId("memory-model");
    expect(within(card).getByText("Not chosen")).toBeInTheDocument();
    expect(within(card).getByText(/Nothing new is being remembered/)).toBeInTheDocument();
    expect(within(card).getByTestId("memory-model-change")).toHaveTextContent("Choose a model");

    const sheet = await openSheet();
    expect(within(sheet).queryByRole("option", { selected: true })).toBeNull();
    expect(within(sheet).getByTestId("memory-model-save")).toBeDisabled();
    await userEvent.click(within(sheet).getByText("claude-haiku-5-5"));
    // A double click is one save, not two probes and two "saved" toasts.
    await userEvent.dblClick(within(sheet).getByTestId("memory-model-save"));

    await waitFor(() =>
      expect(setMemorySettings).toHaveBeenCalledWith({ provider: "anthropic", model: "claude-haiku-5-5" }),
    );
    expect(setMemorySettings).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("memory-model-sheet")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("memory-model-change")).toHaveFocus());
    expect(within(card).getByTestId("memory-model-change")).toHaveTextContent("Haiku 5.5");
  });

  it("opens on the saved model, and moves to another provider's in one pick", async () => {
    getMemorySettings.mockResolvedValue({
      settings: settings({ provider: "anthropic", model: "claude-haiku-5-5", setBy: "ada" }),
    });
    setMemorySettings.mockResolvedValue({
      settings: settings({ provider: "openai", model: "gpt-5-mini", setBy: "local" }),
    });
    mount(admin());
    const sheet = await openSheet();
    expect(within(sheet).getByRole("option", { selected: true })).toHaveTextContent("claude-haiku-5-5");
    await userEvent.click(within(sheet).getByText("gpt-5-mini"));
    await userEvent.click(within(sheet).getByTestId("memory-model-save"));
    await waitFor(() =>
      expect(setMemorySettings).toHaveBeenCalledWith({ provider: "openai", model: "gpt-5-mini" }),
    );
  });

  it("lists a provider with no shared key, and says what it needs instead of saving", async () => {
    getMemorySettings.mockResolvedValue({ settings: settings() });
    mount(admin());
    const sheet = await openSheet();
    // The backend says it is ready, from a personal sign-in; memory only spends the shared key.
    expect(within(sheet).getAllByText("no credential")).toHaveLength(1);
    await userEvent.click(within(sheet).getByText("grok-4.6"));
    const refusal = within(sheet).getByTestId("memory-model-refusal");
    expect(refusal).toHaveTextContent("No xAI key is saved for everyone.");
    expect(within(refusal).getByRole("link", { name: "Open Models" })).toHaveAttribute(
      "href",
      "/agent/settings/models",
    );
    expect(within(sheet).getByTestId("memory-model-save")).toBeDisabled();
  });

  it("keeps the sheet open with the provider's own words when the test message fails", async () => {
    getMemorySettings.mockResolvedValue({ settings: settings() });
    setMemorySettings.mockRejectedValue(
      new ConnectError("anthropic did not answer with nope: model nope does not exist", Code.FailedPrecondition),
    );
    mount(admin());
    const sheet = await openSheet();
    await userEvent.click(within(sheet).getByText("claude-haiku-5-5"));
    await userEvent.click(within(sheet).getByTestId("memory-model-save"));
    expect(await within(sheet).findByTestId("memory-model-error")).toHaveTextContent(
      "model nope does not exist",
    );
    expect(within(sheet).getByTestId("memory-model-save")).toBeEnabled();
  });

  it("says what is missing when the conductor does not serve extraction", async () => {
    getMemorySettings.mockResolvedValue({ settings: settings({ proxyEnabled: false }) });
    mount(admin());
    const card = await screen.findByTestId("memory-model");
    expect(within(card).getByText(/isn't connected on this host/)).toBeInTheDocument();
    expect(within(card).queryByTestId("memory-model-change")).toBeNull();
  });
});

describe("The memory switch", () => {
  const engine = (over: Record<string, unknown>) => ({
    settings: settings({ managed: true, enabled: false, engineState: "off", engineError: "", ...over }),
  });

  beforeEach(() => {
    for (const f of [listMemories, getMemorySettings, setMemoryEnabled, listAgents]) f.mockReset();
    listMemories.mockResolvedValue({ items: [memory], nextCursor: "", total: 1 });
    listAgents.mockResolvedValue({ agents: backends });
  });

  it("turns memory on, says so while it starts, and lists what is remembered once it runs", async () => {
    getMemorySettings.mockResolvedValue(engine({}));
    setMemoryEnabled.mockResolvedValue(engine({ enabled: true, engineState: "starting" }));
    mount(admin());
    const card = await screen.findByTestId("memory-engine");
    expect(within(card).getByTestId("memory-engine-state")).toHaveTextContent("Off");
    // The model can be chosen before memory is on; the list has nothing to read from.
    expect(await screen.findByTestId("memory-model")).toBeInTheDocument();
    expect(listMemories).not.toHaveBeenCalled();

    getMemorySettings.mockResolvedValue(engine({ enabled: true, engineState: "starting" }));
    const toggle = within(card).getByRole("switch", { name: "Shared memory" });
    toggle.focus();
    await userEvent.keyboard(" ");
    expect(setMemoryEnabled).toHaveBeenCalledWith({ enabled: true });
    await waitFor(() => expect(within(card).getByTestId("memory-engine-state")).toHaveTextContent("Starting"));
    expect(toggle).toHaveFocus();

    getMemorySettings.mockResolvedValue(engine({ enabled: true, engineState: "running" }));
    expect(await screen.findByTestId("memory-row", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(within(card).getByTestId("memory-engine-state")).toHaveTextContent("Running");
  });

  it("shows why the engine could not start", async () => {
    getMemorySettings.mockResolvedValue(
      engine({ enabled: true, engineState: "failed", engineError: 'database "podium_memory" does not exist' }),
    );
    mount(admin());
    expect(await screen.findByTestId("memory-engine-error")).toHaveTextContent("does not exist");
    expect(screen.getByTestId("memory-engine-state")).toHaveTextContent("Failed");
  });

  it("does not promise a quick start while it retries after a failure", async () => {
    getMemorySettings.mockResolvedValue(
      engine({ enabled: true, engineState: "starting", engineError: 'database "podium_memory" does not exist' }),
    );
    mount(admin());
    expect(await screen.findByTestId("memory-engine-state")).toHaveTextContent("Retrying");
    expect(screen.getByTestId("memory-engine-error")).toHaveTextContent("does not exist");
    expect(screen.queryByText(/under a minute/)).toBeNull();
  });

  it("does not name the product when the container is silent", async () => {
    getMemorySettings.mockResolvedValue(engine({ enabled: true, engineState: "silent" }));
    mount({ ...admin(), deploymentName: "Acme AI" });
    const card = await screen.findByTestId("memory-engine");
    expect(card).toHaveTextContent("Not reporting");
    expect(card).not.toHaveTextContent(/podium/i);
  });

  it("leaves the product's name out of where an older memory came from", async () => {
    getMemorySettings.mockResolvedValue(engine({ enabled: true, engineState: "running" }));
    listMemories.mockResolvedValue({
      items: [{ ...memory, text: "Bob owns the scheduler." }],
      nextCursor: "",
      total: 1,
    });
    mount({ ...admin(), deploymentName: "Acme AI" });
    const row = await screen.findByTestId("memory-row");
    expect(row).toHaveTextContent("in playbook general");
    expect(row).not.toHaveTextContent(/podium/i);
  });

  it("shows a member the state without letting them change it", async () => {
    getMemorySettings.mockResolvedValue(engine({ enabled: true, engineState: "running" }));
    mount(member());
    expect(await screen.findByTestId("memory-engine-switch")).toBeDisabled();
  });

  it("has no switch where Podium does not run the engine", async () => {
    getMemorySettings.mockResolvedValue({ settings: settings() });
    mount(admin());
    await screen.findByTestId("memory-row");
    expect(screen.queryByTestId("memory-engine")).toBeNull();
  });
});
