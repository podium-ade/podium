import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  ChatFrameSchema,
  ChatMessageSchema,
  type ChatFrame,
  type ChatMessage,
} from "../gen/podium/agent/v1/agent_pb";
import { CHAT_PAGE } from "../lib/chatTranscript";
import { useChatStream } from "./useChatStream";

const streamChat = vi.fn();
const listChatMessages = vi.fn();

vi.mock("../lib/client", async () => {
  const actual = await vi.importActual<typeof import("../lib/client")>("../lib/client");
  return {
    ...actual,
    agent: {
      streamChat: (...a: unknown[]) => streamChat(...a),
      listChatMessages: (...a: unknown[]) => listChatMessages(...a),
    },
  };
});

/** feed is a stream a test pushes frames into; it ends only when told to. */
function feed(frames: ChatFrame[] = []) {
  const queued = frames.slice();
  let wake: (() => void) | undefined;
  let ended: Error | "clean" | undefined;
  return {
    push(f: ChatFrame) {
      queued.push(f);
      wake?.();
    },
    end(err?: Error) {
      ended = err ?? "clean";
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queued.length > 0) yield queued.shift() as ChatFrame;
        if (ended === "clean") return;
        if (ended instanceof Error) throw ended;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

function message(seq: number, role = "user", text = "hello") {
  return create(ChatFrameSchema, {
    frame: {
      case: "message",
      value: create(ChatMessageSchema, {
        chatId: "chat_01abc",
        seq: BigInt(seq),
        role,
        text,
        ts: timestampFromDate(new Date()),
      }),
    },
  });
}

const resync = create(ChatFrameSchema, { frame: { case: "resync", value: true } });

/** pullRequests is the whole-set frame the server sends at the start and on every change. */
function pullRequests(...numbers: number[]) {
  return create(ChatFrameSchema, {
    frame: {
      case: "pullRequests",
      value: {
        pullRequests: numbers.map((n) => ({
          url: `https://github.com/acme/api/pull/${n}`,
          owner: "acme",
          repo: "api",
          number: n,
          source: "turn",
          createdAt: timestampFromDate(new Date()),
        })),
      },
    },
  });
}

/** fromSeqs is the from_seq of every streamChat call so far. */
function fromSeqs(): bigint[] {
  return streamChat.mock.calls.map((c) => (c[0] as { fromSeq: bigint }).fromSeq);
}

describe("useChatStream", () => {
  beforeEach(() => {
    streamChat.mockReset();
    listChatMessages.mockReset();
  });

  it("does not connect without a chat", () => {
    renderHook(() => useChatStream(""));
    expect(streamChat).not.toHaveBeenCalled();
  });

  it("collects messages in seq order", async () => {
    const stream = feed();
    streamChat.mockImplementation(() => stream);
    const { result } = renderHook(() => useChatStream("chat_01abc"));

    stream.push(message(2, "assistant", "second"));
    stream.push(message(1, "user", "first"));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    expect(result.current.messages.map((m) => m.text)).toEqual(["first", "second"]);
    expect(result.current.phase).toBe("streaming");
  });

  it("takes the newest pull-request frame as the whole truth", async () => {
    const stream = feed();
    streamChat.mockImplementation(() => stream);
    const { result } = renderHook(() => useChatStream("chat_01abc"));
    expect(result.current.pullRequests).toEqual([]);

    stream.push(pullRequests(41));
    await waitFor(() => expect(result.current.pullRequests).toHaveLength(1));
    expect(result.current.pullRequests[0].url).toBe("https://github.com/acme/api/pull/41");

    // A turn found a second one: the frame carries the set, so there is nothing to merge.
    stream.push(pullRequests(41, 42));
    await waitFor(() => expect(result.current.pullRequests).toHaveLength(2));

    // And a detach empties it just as plainly.
    stream.push(pullRequests());
    await waitFor(() => expect(result.current.pullRequests).toHaveLength(0));
  });

  it("replaces a message that arrives twice on the same seq", async () => {
    const stream = feed();
    streamChat.mockImplementation(() => stream);
    const { result } = renderHook(() => useChatStream("chat_01abc"));

    stream.push(message(1, "assistant", "See report.csv."));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    stream.push(message(1, "assistant", "See report.csv. (attached)"));
    await waitFor(() =>
      expect(result.current.messages[0].text).toBe("See report.csv. (attached)"),
    );
    expect(result.current.messages).toHaveLength(1);
  });

  it("reconnects from the last seq it saw", async () => {
    const stream = feed();
    streamChat.mockImplementation(() => stream);
    const { result } = renderHook(() => useChatStream("chat_01abc"));

    stream.push(message(1));
    stream.push(message(7));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));

    // A dropped connection is not the end of the conversation.
    const next = feed();
    streamChat.mockImplementation(() => next);
    stream.end(new ConnectError("connection reset", Code.Unavailable));

    await waitFor(() => expect(result.current.phase).toBe("error"));
    expect(result.current.error).toContain("connection reset");
    // from_seq is exclusive, so resuming at the highest seq seen is no gap and no repeat.
    await waitFor(() => expect(fromSeqs()).toEqual([0n, 7n]), { timeout: 5000 });

    next.push(message(8));
    await waitFor(() => expect(result.current.messages).toHaveLength(3));
    expect(result.current.phase).toBe("streaming");
    expect(result.current.error).toBeUndefined();
  });

  it("reconnects immediately on a resync frame", async () => {
    const first = feed();
    const second = feed();
    let call = 0;
    streamChat.mockImplementation(() => (call++ === 0 ? first : second));
    const { result } = renderHook(() => useChatStream("chat_01abc"));

    first.push(message(3));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    // The server dropped something durable because this browser fell behind. The whole
    // remedy is to re-read from the last seq seen, which is what the replay delivers.
    first.push(resync);
    await waitFor(() => expect(fromSeqs()).toEqual([0n, 3n]));
    // A resync is not an error: nothing on screen should say the stream broke.
    expect(result.current.error).toBeUndefined();
  });

  it("tracks a turn's status and drops progress when it ends", async () => {
    const stream = feed();
    streamChat.mockImplementation(() => stream);
    const { result } = renderHook(() => useChatStream("chat_01abc"));

    stream.push(
      create(ChatFrameSchema, {
        frame: { case: "status", value: { state: "started", taskId: "task_01xyz" } },
      }),
    );
    await waitFor(() => expect(result.current.running).toBe(true));
    expect(result.current.taskId).toBe("task_01xyz");

    stream.push(create(ChatFrameSchema, { frame: { case: "progress", value: "reading" } }));
    await waitFor(() => expect(result.current.progress).toBe("reading"));

    stream.push(
      create(ChatFrameSchema, { frame: { case: "status", value: { state: "finished" } } }),
    );
    await waitFor(() => expect(result.current.running).toBe(false));
    expect(result.current.progress).toBeUndefined();
    expect(result.current.taskId).toBeUndefined();
    expect(result.current.awaiting).toBe(false);
  });

  it("keeps the composer enabled while an interactive turn is awaiting a reply", async () => {
    const stream = feed();
    streamChat.mockImplementation(() => stream);
    const { result } = renderHook(() => useChatStream("chat_01abc"));

    stream.push(
      create(ChatFrameSchema, {
        frame: { case: "status", value: { state: "awaiting", taskId: "task_01xyz" } },
      }),
    );
    await waitFor(() => expect(result.current.awaiting).toBe(true));
    expect(result.current.running).toBe(true);
  });

  it("drops progress as soon as the answer lands", async () => {
    const stream = feed();
    streamChat.mockImplementation(() => stream);
    const { result } = renderHook(() => useChatStream("chat_01abc"));

    stream.push(create(ChatFrameSchema, { frame: { case: "progress", value: "thinking" } }));
    await waitFor(() => expect(result.current.progress).toBe("thinking"));
    stream.push(message(1, "assistant", "the answer"));
    await waitFor(() => expect(result.current.progress).toBeUndefined());
  });

  it("shows nothing from the previous chat while the next one connects", async () => {
    const first = feed();
    const second = feed();
    let call = 0;
    streamChat.mockImplementation(() => (call++ === 0 ? first : second));
    const { result, rerender } = renderHook(({ id }) => useChatStream(id), {
      initialProps: { id: "chat_01abc" },
    });
    first.push(message(1, "user", "in the first chat"));
    await waitFor(() => expect(result.current.messages).toHaveLength(1));

    rerender({ id: "chat_02def" });
    expect(result.current.messages).toHaveLength(0);
    expect(result.current.phase).toBe("connecting");
    await waitFor(() => expect(fromSeqs()).toEqual([0n, 0n]));
  });

  it("does not reconnect when the chat is not there", async () => {
    streamChat.mockImplementation(() => {
      throw new ConnectError("agent store: not found: chat chat_01abc", Code.NotFound);
    });
    const { result } = renderHook(() => useChatStream("chat_01abc"));
    await waitFor(() => expect(result.current.gone).toBe(true));
    expect(result.current.error).toContain("not found");
    await new Promise((r) => setTimeout(r, 800));
    expect(streamChat).toHaveBeenCalledTimes(1);
  });

  it("cancels the stream on unmount and on a chat switch", async () => {
    const signals: AbortSignal[] = [];
    streamChat.mockImplementation((_req: unknown, opts: { signal: AbortSignal }) => {
      signals.push(opts.signal);
      return feed();
    });
    const { rerender, unmount } = renderHook(({ id }) => useChatStream(id), {
      initialProps: { id: "chat_01abc" },
    });
    await waitFor(() => expect(signals).toHaveLength(1));

    rerender({ id: "chat_02def" });
    await waitFor(() => expect(signals[0].aborted).toBe(true));
    await waitFor(() => expect(signals).toHaveLength(2));

    unmount();
    await waitFor(() => expect(signals[1].aborted).toBe(true));
  });

  describe("history", () => {
    const replayed = create(ChatFrameSchema, { frame: { case: "replayed", value: true } });
    const row = (seq: number) => (message(seq).frame.value as ChatFrame["frame"]["value"]);

    it("opens on the newest page, and a short one is the whole conversation", async () => {
      const stream = feed([message(1), message(2), replayed]);
      streamChat.mockImplementation(() => stream);
      const { result } = renderHook(() => useChatStream("chat_01abc"));
      await waitFor(() => expect(result.current.replayed).toBe(true));
      expect(streamChat.mock.calls[0][0]).toMatchObject({ fromSeq: 0n, tail: CHAT_PAGE });
      expect(result.current.hasOlder).toBe(false);
    });

    it("pages back from the first message when the tail came back full, and stops at the start", async () => {
      const first = 1000;
      const tail = Array.from({ length: CHAT_PAGE }, (_, i) => message(first + i));
      const stream = feed([...tail, replayed]);
      streamChat.mockImplementation(() => stream);
      listChatMessages.mockResolvedValueOnce({ messages: [row(998), row(999)], hasMore: false });
      const { result } = renderHook(() => useChatStream("chat_01abc"));
      await waitFor(() => expect(result.current.hasOlder).toBe(true));

      result.current.loadOlder();
      result.current.loadOlder(); // a second ask while the first is out is not a second page
      await waitFor(() => expect(result.current.messages).toHaveLength(CHAT_PAGE + 2));
      expect(listChatMessages).toHaveBeenCalledTimes(1);
      expect(listChatMessages.mock.calls[0][0]).toMatchObject({ beforeSeq: BigInt(first), limit: CHAT_PAGE });
      expect(result.current.messages[0].seq).toBe(998n);
      expect(result.current.hasOlder).toBe(false);
      expect(result.current.loadingOlder).toBe(false);

      result.current.loadOlder();
      expect(listChatMessages).toHaveBeenCalledTimes(1);
    });

    it("does not ask for a page it already has, even once that page has landed", async () => {
      const tail = Array.from({ length: CHAT_PAGE }, (_, i) => message(500 + i));
      streamChat.mockImplementation(() => feed([...tail, replayed]));
      // A page that brings nothing new leaves the first message where it was: asking again
      // would be asking for the same page.
      listChatMessages.mockResolvedValue({ messages: [], hasMore: true });
      const { result } = renderHook(() => useChatStream("chat_01abc"));
      await waitFor(() => expect(result.current.hasOlder).toBe(true));

      result.current.loadOlder();
      await waitFor(() => expect(result.current.loadingOlder).toBe(false));
      result.current.loadOlder();
      await new Promise((r) => setTimeout(r, 50));
      expect(listChatMessages).toHaveBeenCalledTimes(1);
    });

    it("asks for the page above again when a chat is opened afresh", async () => {
      const tail = Array.from({ length: CHAT_PAGE }, (_, i) => message(300 + i));
      streamChat.mockImplementation(() => feed([...tail, replayed]));
      listChatMessages.mockResolvedValue({ messages: [], hasMore: true });
      const { result, rerender } = renderHook(({ id }) => useChatStream(id), {
        initialProps: { id: "chat_01abc" },
      });
      await waitFor(() => expect(result.current.hasOlder).toBe(true));
      result.current.loadOlder();
      await waitFor(() => expect(listChatMessages).toHaveBeenCalledTimes(1));

      // Away to another chat and back: the tail is the same, and so is the page above it.
      rerender({ id: "chat_02def" });
      await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(2));
      rerender({ id: "chat_01abc" });
      await waitFor(() => expect(result.current.hasOlder).toBe(true));
      result.current.loadOlder();
      await waitFor(() => expect(listChatMessages).toHaveBeenCalledTimes(2));
    });

    it("says when a page failed, and tries again on request", async () => {
      const tail = Array.from({ length: CHAT_PAGE }, (_, i) => message(10 + i));
      streamChat.mockImplementation(() => feed([...tail, replayed]));
      listChatMessages.mockRejectedValueOnce(new ConnectError("down", Code.Unavailable));
      listChatMessages.mockResolvedValueOnce({ messages: [row(9)], hasMore: false });
      const { result } = renderHook(() => useChatStream("chat_01abc"));
      await waitFor(() => expect(result.current.hasOlder).toBe(true));

      result.current.loadOlder();
      await waitFor(() => expect(result.current.olderError).toBeDefined());
      result.current.loadOlder();
      await waitFor(() => expect(result.current.messages[0].seq).toBe(9n));
      expect(result.current.olderError).toBeUndefined();
    });
  });

  describe("with the conversation kept from last time", () => {
    const kept = (...seqs: number[]) => ({
      messages: seqs.map((n) => (message(n, "user", `kept ${n}`).frame as unknown as { value: ChatMessage }).value),
      pullRequests: [],
    });

    it("draws it at once, and lets the replay take its place whole", async () => {
      const source = feed([]);
      streamChat.mockReturnValue(source);
      const { result } = renderHook(() => useChatStream("chat_01abc", "", kept(1, 2)));
      expect(result.current.replayed).toBe(true);
      expect(result.current.messages.map((m) => m.text)).toEqual(["kept 1", "kept 2"]);
      // The server is still asked for the newest page, not for what came after the kept one.
      expect(streamChat.mock.calls[0][0]).toMatchObject({ fromSeq: 0n, tail: CHAT_PAGE });

      // Nothing moves while the replay comes in; then it is what the server said, and only that.
      act(() => {
        source.push(message(2, "user", "edited"));
        source.push(message(3, "assistant", "new"));
      });
      expect(result.current.messages.map((m) => m.text)).toEqual(["kept 1", "kept 2"]);
      act(() => source.push(create(ChatFrameSchema, { frame: { case: "replayed", value: true } })));
      await waitFor(() => expect(result.current.messages.map((m) => m.text)).toEqual(["edited", "new"]));

      // From there on it follows live, as any other chat does.
      act(() => source.push(message(4, "user", "live")));
      await waitFor(() => expect(result.current.messages.map((m) => m.text)).toEqual(["edited", "new", "live"]));
    });

    it("keeps what a dropped replay had already brought", async () => {
      const first = feed([]);
      const second = feed([]);
      streamChat.mockReturnValueOnce(first).mockReturnValueOnce(second);
      const { result } = renderHook(() => useChatStream("chat_01abc", "", kept(1)));
      first.push(message(1, "user", "one"));
      first.push(resync);
      await waitFor(() => expect(streamChat).toHaveBeenCalledTimes(2));
      second.push(message(2, "assistant", "two"));
      second.push(create(ChatFrameSchema, { frame: { case: "replayed", value: true } }));
      await waitFor(() => expect(result.current.messages.map((m) => m.text)).toEqual(["one", "two"]));
    });
  });
});
