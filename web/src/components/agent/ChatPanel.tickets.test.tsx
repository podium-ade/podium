import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { render, screen } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  AssistantSchema,
  ChatFrameSchema,
  ChatLinearIssueSchema,
  ChatMessageSchema,
  ChatSchema,
  type ChatFrame,
} from "../../gen/podium/agent/v1/agent_pb";
import { ToastHost } from "../Toast";
import { ChatPanel } from "./ChatPanel";

const listChats = vi.fn();
const streamChat = vi.fn();
const markChatRead = vi.fn(async () => ({}));

vi.mock("../../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../../lib/client")>("../../lib/client");
  return {
    ...actual,
    agent: {
      listChats: (...a: unknown[]) => listChats(...a),
      listPersonalities: async () => ({ personalities: [] }),
      listPlaybooks: async () => ({ playbooks: [], assistant: create(AssistantSchema, { displayName: "Podium" }) }),
      streamChat: (...a: unknown[]) => streamChat(...a),
      markChatRead: (...a: unknown[]) => markChatRead(...(a as [])),
      getChatSharing: async () => ({}),
      searchMembers: async () => ({ members: [] }),
      listRoutines: async () => ({ routines: [] }),
    },
  };
});

function frames(...fs: ChatFrame[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const f of fs) yield f;
      await new Promise(() => {});
    },
  };
}

const ticketChat = (over: Record<string, unknown> = {}) =>
  create(ChatSchema, {
    id: "c_eme6",
    title: "EME-6 Login is flaky",
    origin: "linear",
    myRole: "editor",
    createdAt: timestampFromDate(new Date(Date.now() - 3_600_000)),
    lastMessageAt: timestampFromDate(new Date(Date.now() - 60_000)),
    preview: "Can you check Safari?",
    linearIssue: create(ChatLinearIssueSchema, {
      identifier: "EME-6",
      title: "Login is flaky",
      stateName: "In Progress",
      stateType: "started",
      askedAt: timestampFromDate(new Date(Date.now() - 60_000)),
      waitingOnMe: true,
    }),
    ...over,
  });

const message = (seq: number, over: Record<string, unknown>) =>
  create(ChatFrameSchema, {
    frame: {
      case: "message",
      value: create(ChatMessageSchema, { chatId: "c_eme6", seq: BigInt(seq), ts: timestampFromDate(new Date()), ...over }),
    },
  });

function mount(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastHost>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/agent/chat/*" element={<ChatPanel />} />
          </Routes>
        </MemoryRouter>
      </ToastHost>
    </QueryClientProvider>,
  );
}

describe("ChatPanel ticket conversations", () => {
  beforeEach(() => {
    for (const f of [listChats, streamChat]) f.mockReset();
    window.localStorage.clear();
  });

  it("folds somebody else's turn into a count of its steps and says whose it was", async () => {
    listChats.mockResolvedValue({ chats: [] });
    streamChat.mockImplementation(() =>
      frames(
        create(ChatFrameSchema, { frame: { case: "chat", value: ticketChat() } }),
        message(1, { role: "user", text: "@Podium fix the login", author: "Alice", authorLogin: "alice@acme.com", via: "linear" }),
        message(2, { role: "activity", redacted: true, ranAs: "alice@acme.com", ranAsName: "Alice" }),
        message(3, { role: "activity", redacted: true, ranAs: "alice@acme.com", ranAsName: "Alice" }),
        message(4, { role: "progress", redacted: true, ranAs: "alice@acme.com", ranAsName: "Alice" }),
        message(5, { role: "activity", redacted: true, ranAs: "alice@acme.com", ranAsName: "Alice" }),
        message(6, { role: "assistant", text: "Fixed in #42.", ranAs: "alice@acme.com", ranAsName: "Alice" }),
        create(ChatFrameSchema, { frame: { case: "replayed", value: true } }),
      ),
    );
    mount("/agent/chat/c_eme6");
    const steps = await screen.findByTestId("chat-foreign-steps");
    expect(steps).toHaveTextContent("4 steps, ran as Alice");
    expect(screen.getByTestId("chat-ran-as")).toHaveTextContent("ran as Alice");
    expect(screen.getByText("Fixed in #42.")).toBeInTheDocument();
    expect(screen.queryByTestId("chat-trail")).toBeNull();
  });
});
