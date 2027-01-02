import type { QueryClient } from "@tanstack/react-query";
import type { Chat, ChatMessage, ChatPullRequest } from "../gen/podium/agent/v1/agent_pb";
import { agent } from "./client";

/**
 * CHAT_PAGE is how many rows a chat opens on, and how many more each scroll to the top
 * loads. A turn is several rows — its thoughts, tool calls and answer — so this is a few
 * screens of conversation, not a hundred questions.
 */
export const CHAT_PAGE = 100;

/**
 * Transcript is a conversation as this browser last had it: enough to draw it the moment it is
 * opened, while its stream connects and brings what is true now.
 */
export interface Transcript {
  messages: ChatMessage[];
  /** pullRequests and chat are missing when only the messages were fetched ahead. */
  pullRequests?: ChatPullRequest[];
  chat?: Chat;
}

const key = (chatId: string) => ["agent", "transcript", chatId] as const;

/** transcriptOf is what is in hand for a chat, if it was open or pointed at a moment ago. */
export function transcriptOf(qc: QueryClient, chatId: string): Transcript | undefined {
  const kept = qc.getQueryData<Transcript>(key(chatId));
  // An empty one is not worth drawing: a chat with nothing in it has a welcome of its own.
  return kept && kept.messages.length > 0 ? kept : undefined;
}

/** keepTranscript remembers the open chat's newest page for the next time it is opened. */
export function keepTranscript(qc: QueryClient, chatId: string, t: Transcript): void {
  qc.setQueryData<Transcript>(key(chatId), { ...t, messages: t.messages.slice(-CHAT_PAGE) });
}

/** dropTranscript forgets a chat that is gone, or that the viewer may no longer read. */
export function dropTranscript(qc: QueryClient, chatId: string): void {
  qc.removeQueries({ queryKey: key(chatId) });
}

/**
 * fetchTranscript reads a chat's newest page ahead of its being opened. One read or kept in the
 * last half minute is left alone, and a failure is nothing: the stream reads it again.
 */
export function fetchTranscript(qc: QueryClient, chatId: string): Promise<void> {
  return qc.prefetchQuery({
    queryKey: key(chatId),
    queryFn: async (): Promise<Transcript> => {
      const res = await agent.listChatMessages({ chatId, beforeSeq: 0n, limit: CHAT_PAGE });
      return { ...qc.getQueryData<Transcript>(key(chatId)), messages: res.messages };
    },
    staleTime: 30_000,
    retry: false,
  });
}
